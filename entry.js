// dsh-inline-annotations — Host half.
//
// A plain Cordis plugin: `inject` names the two services `apply` itself needs,
// `apply` opens the storage domain and registers one HTTP route, and both
// registrations are effects that dispose with the plugin.
//
// The rule that shapes this file: **it must never stop `dsh` from starting.** An
// out-of-tree plugin that fails to import, throws while applying, or waits on a
// service that never arrives makes the launcher exit 1 before the app runs —
// measured, not assumed, and quoted on `inject` below. So every harness seam is
// resolved inside `apply`, everything is caught, and a seam that moved leaves this
// plugin inert (recorded in the smoke marker) instead of taking the harness with
// it.
//
// The carrier is an HTTP route rather than a Typert Remote service because a
// Remote cannot reach a browser from an out-of-tree plugin — `dsh-api-gateway`
// mounts only strict *generated* client contributions, and generating one means
// rebuilding inside the harness repository. `ctx.webServer.register` is the same
// seam the harness uses for `/api`, `/plugins` and the HMR stream, so this is a
// supported extension point rather than a workaround.
//
// The logic worth testing lives in `lib/` and is covered by `npm test`. What
// remains here is wiring: resolve shared packages, open the domain, fence and
// dispatch one JSON request.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDomainSpec } from './lib/domain-spec.mjs'
import { createGenerationManager } from './lib/generation.mjs'
import { createHandlers } from './lib/host-handlers.mjs'
import { createLlmCall, MAX_ANSWER_TOKENS, resolveRoute } from './lib/llm-call.mjs'
import {
  declaresJson,
  isTrustedLocalRequest,
  readEnvelope,
  readJsonBody,
  sendJson,
  statusForRefusal,
  RPC_PATH,
} from './lib/local-rpc.mjs'
import { CONTEXT_LIMIT } from './lib/prompt.mjs'
import { createRpcMethods, isDispatchableMethod } from './lib/rpc-methods.mjs'
import { createHostLoader } from './lib/resolve-package.mjs'

/** This package's directory, used for the temporary batch-0 smoke marker. */
const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * Where the smoke marker goes.
 *
 * Overridable so a test process cannot write the marker the runtime gate reads:
 * a test that pings would otherwise make `npm run runtime` report a false pass.
 * Mutable because `config.stateDir` may move it: writing into the installed package
 * directory is fine for a checkout and wrong for a read-only install (pnpm's store,
 * Nix), and the marker is the one file this plugin writes outside DSH's own storage.
 */
let smokeDir = process.env.DSH_INLINE_ANNOTATIONS_SMOKE_DIR ?? join(HERE, '.smoke')
const MARKER_FILE = 'host-loaded.json'

/**
 * Services `apply` itself needs; Cordis waits for them before running it.
 *
 * Only two, and deliberately so. `sessions` and `llm` are needed only while
 * ANSWERING a question, so they are read through `ctx.get` at call time instead —
 * because an `inject` naming a service that never arrives is not a degraded
 * plugin, it is a boot failure. `dsh` refuses to start when an entry stays
 * pending, throws while applying, or fails to import at all, and all three were
 * measured against the running harness rather than assumed:
 *
 *   dsh: plugin tree failed to load: failed to import loader entry … ⟨renamed package⟩
 *   dsh: plugin tree failed to load: failed to apply loader entry …  ⟨throw in apply⟩
 *   dsh: plugin tree failed to load: dsh: 1 entry did not activate
 *     dsh-…: pending (waiting for service: …)                        ⟨renamed service⟩
 *
 * Every one of those exits 1 before the app runs, so anything a plugin can fail to
 * resolve at import time is a way for an out-of-tree feature to take the whole
 * harness down. This half therefore resolves its seams INSIDE `apply`, catches
 * everything, and returns normally when it cannot work — see `standDown`.
 */
export const inject = ['storageDomain', 'webServer']

/** Cordis plugin name, for diagnostics. */
export const name = 'dsh-inline-annotations'

const loader = createHostLoader()

/**
 * User-facing configuration, validated by the harness before `apply` runs.
 *
 * This is the plugin's whole public settings surface. The harness reads this schema with
 * `configOf(plugin)`, validates the loader row's `config` against it, and hands the result
 * to `apply(ctx, config)`. A user fills it in the profile's `cordis.yml` row, or in a
 * `--patch` overlay that only sets `config:`:
 *
 *     - id: inline-annotations
 *       config:
 *         maxAnswerTokens: 1200
 *         contextChars: 1200
 *
 * Every default equals the value that used to be hardcoded, so an untouched install behaves
 * exactly as before — a settings surface must not change behaviour merely by existing.
 *
 * Deliberately NOT a field here: a storage path. DSH's storage facility routes a domain to a
 * backend by name, and the JSON backend owns ONE root for the whole process, so a
 * per-plugin data directory is not expressible from inside a plugin. The resolved location
 * is reported in the diagnostics card instead, and moved by configuring that backend.
 *
 * Built defensively: where Schemastery cannot be resolved, `Config` stays undefined, which
 * the loader reads as "this plugin takes no configuration". That is worse than having
 * settings, and far better than failing to import and taking `dsh` down with it.
 */
export const Config = (() => {
  try {
    const schemastery = loader.load('@deepseek-ai/schemastery').value
    const Schema = schemastery === undefined ? undefined : (schemastery.Schema ?? schemastery)
    if (Schema === undefined || typeof Schema.object !== 'function') return undefined
    return Schema.object({
      /** Upper bound on one answer, in tokens. */
      maxAnswerTokens: Schema.number().default(MAX_ANSWER_TOKENS),
      /** Upper bound on the paragraph attached to a question, in characters. */
      contextChars: Schema.number().default(CONTEXT_LIMIT),
      /** Where the diagnostics marker goes; empty means `.smoke/` beside this file. */
      stateDir: Schema.string().default(''),
    })
  } catch (error) {
    return undefined
  }
})()

/** Render a thrown value without discarding a non-Error's text. */
const messageOf = (error) => String(error?.message ?? error)

/**
 * Resolve one shared package or fail with the anchors that were tried.
 *
 * @param specifier - the bare specifier to resolve.
 * @returns the resolved module namespace.
 */
function requireModule(specifier) {
  const record = loader.load(specifier)
  if (record.value === undefined) {
    throw new Error(
      `dsh-inline-annotations: cannot resolve "${specifier}". `
      + `Anchors tried: ${record.failures?.join(' | ') ?? 'none'}`,
    )
  }
  return record.value
}

/**
 * Resolve every shared package and build the wire contract from it.
 *
 * Deliberately a function called from `apply`, not module-level constants. At
 * module scope a renamed harness package or a reshaped helper makes this file fail
 * to import, and an entry that fails to import stops `dsh` from starting; inside
 * `apply` the same failure leaves the plugin inert and the harness untouched.
 *
 * @returns `{ domain, methods, llmCall }`.
 */
function buildRuntime() {
  const zodNamespace = requireModule('zod')
  const storageDomain = requireModule('@deepseek-ai/dsh-storage-domain')
  const llmPackage = requireModule('@deepseek-ai/dsh-llm')

  /** zod's namespace under either its flat or its `z` export shape. */
  const z = zodNamespace.z ?? zodNamespace

  return {
    domain: createDomainSpec({
      z,
      defineDomain: storageDomain.defineDomain,
      domainTable: storageDomain.domainTable,
    }),
    methods: createRpcMethods({ z }),
    // The harness's own message constructors: a `Message` carries a minted
    // identity and a typed source, so one built by hand is not a message.
    llmCall: createLlmCall({
      createUserMessage: llmPackage.createUserMessage,
      createAssistantMessage: llmPackage.createAssistantMessage,
    }),
  }
}

/**
 * TEMPORARY (batch 0/1 verification): a durable marker the agent can read back
 * to see how far startup actually got, without inspecting the GUI. It reports
 * the stage reached rather than a single success flag, so a failure is
 * distinguishable from a plugin that never loaded at all, and it is reset on
 * every boot so a field left by a previous process cannot be mistaken for this
 * one. Removed in batch 2.
 *
 * @param extra - facts to merge into the marker.
 */
function mergeSmokeMarker(extra) {
  const file = join(smokeDir, MARKER_FILE)
  let existing = {}
  try {
    existing = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // No marker yet, or an unreadable one: start fresh rather than fail.
  }
  try {
    mkdirSync(smokeDir, { recursive: true })
    writeFileSync(file, `${JSON.stringify({ ...existing, ...extra }, null, 2)}\n`, 'utf8')
  } catch {
    // A diagnostic that cannot be written must never take the plugin down.
  }
}

/**
 * Write a fresh marker for this boot.
 *
 * @param stage - `constructed` | `ready` | `failed`.
 * @param extra - additional facts to record.
 */
function writeSmokeMarker(stage, extra = {}) {
  const file = join(smokeDir, MARKER_FILE)
  try {
    mkdirSync(smokeDir, { recursive: true })
    // Overwrite, not merge: a marker without this boot's fields is the honest
    // state, and the client check must not be satisfied by a previous run.
    writeFileSync(
      file,
      `${JSON.stringify({ stage, at: new Date().toISOString(), pid: process.pid, node: process.version, ...extra }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    // Same reasoning as above.
  }
}

/**
 * Fence, decode, dispatch and answer one request.
 *
 * @param handlers - the endpoint table.
 * @param request - a node:http request.
 * @param response - a node:http response.
 */
async function serveRpc(handlers, request, response) {
  const trust = isTrustedLocalRequest(request.headers)
  if (!trust.ok) {
    // No detail beyond the reason: an untrusted caller learns nothing about the
    // host from a refusal.
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: trust.reason } })
    return
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' })
    response.end()
    return
  }
  if (!declaresJson(request.headers)) {
    // Mirrors `/api`: requiring a JSON media type is what forces a cross-site
    // caller into a CORS preflight this server never approves.
    sendJson(response, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'expected application/json' } })
    return
  }

  const body = await readJsonBody(request)
  if (!body.ok) {
    sendJson(response, statusForRefusal(body.reason), { ok: false, error: { code: body.reason, message: body.reason } })
    return
  }
  const envelope = readEnvelope(body.value)
  if (!envelope.ok) {
    sendJson(response, 400, { ok: false, error: { code: envelope.reason, message: envelope.reason } })
    return
  }
  if (!isDispatchableMethod(handlers, envelope.method)) {
    sendJson(response, 404, { ok: false, error: { code: 'unknown-method', message: envelope.method } })
    return
  }

  try {
    const value = await handlers[envelope.method](envelope.payload)
    sendJson(response, 200, { ok: true, value })
  } catch (error) {
    // A rejected request is the caller's problem, and the message is shaped for
    // the reader of a diagnostic card, not for a log.
    sendJson(response, 400, { ok: false, error: { code: 'rejected', message: String(error?.message ?? error) } })
  }
}

/**
 * Record that this plugin loaded but stood down, and why.
 *
 * The counterpart of `inject`: a feature plugin must not be a boot dependency.
 * `dsh` exits 1 before the app runs when an entry fails to import, throws while
 * applying, or stays pending on a service that never arrives — so a missing seam
 * has to end in a normal return, not a throw, or the reader loses the whole
 * harness because one feature could not find its footing.
 *
 * The marker is what makes the stand-down visible: the runtime gate reports
 * `stage: 'inert'` as a failure with the reason attached, so "annotations stopped
 * working" never has to be diagnosed from the GUI.
 *
 * The failing seam goes in `seam`, not `stage`: `writeSmokeMarker` spreads its
 * extra fields over the fixed ones, so an `extra.stage` would overwrite the stage
 * it was passed — which is exactly how this diagnostic was silently broken before
 * it was ever exercised.
 *
 * @param stage - which seam failed: `resolve`, `domainOpen`, `handlers`, `route`.
 * @param error - the failure.
 */
function standDown(stage, error) {
  writeSmokeMarker('inert', { seam: stage, error: messageOf(error) })
}

/**
 * Cordis plugin entry.
 *
 * Never throws. See `inject` above for the measurements that rule comes from.
 *
 * @param ctx - the Host cordis context.
 * @param config - validated by `Config` above; absent when the row sets none.
 */
export async function apply(ctx, config) {
  // An untouched row arrives as `{}` or `undefined`, and every field is optional, so the
  // reader below must not assume an object.
  const settings = config !== null && typeof config === 'object' ? config : {}
  // Reset on every apply, not only when set: a later mount without `stateDir` must return
  // to the environment default rather than inherit whatever a previous apply chose, and a
  // test that points it elsewhere must not leak into the next one.
  smokeDir = typeof settings.stateDir === 'string' && settings.stateDir !== ''
    ? settings.stateDir
    : (process.env.DSH_INLINE_ANNOTATIONS_SMOKE_DIR ?? join(HERE, '.smoke'))

  writeSmokeMarker('constructed', { route: RPC_PATH })

  let runtime
  try {
    runtime = buildRuntime()
  } catch (error) {
    standDown('resolve', error)
    return
  }
  const { domain, methods, llmCall } = runtime

  let opened
  try {
    opened = await ctx.storageDomain.open(domain.spec)
  } catch (error) {
    standDown('domainOpen', error)
    return
  }

  // Registered before anything else can fail, so a later stand-down still closes
  // the domain it opened.
  ctx.effect(() => async () => {
    await opened.close()
  }, 'inline-annotations: domain close')

  const generation = createGenerationManager()
  let table
  let handlers
  try {
    table = opened.table('sessions')

    /**
     * The route the popup's call should use.
     *
     * The session's own `request/header` fold is the authority, so a popup costs
     * what the conversation costs and follows a model change immediately.
     * `agentDefaultModel` is read through `ctx.get` rather than declared in
     * `inject`: it is a fallback for a session that has no header yet, and a
     * required service a profile does not mount is a boot failure, not a
     * degradation.
     *
     * @param session - the session to route.
     * @returns the route, or null when there is nothing to route with.
     */
    const routeFor = (session) => resolveRoute({
      header: typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined,
      fallback: ctx.get('agentDefaultModel')?.currentSelection(),
    })

    handlers = createHandlers({
      // Both of these are read at CALL time. See `inject` for why they are not
      // declared: a service needed only while answering a question must not be
      // able to stop the harness from booting.
      sessions: { get: (id) => ctx.get('sessions')?.get(id) },
      table,
      domain,
      methods,
      generation,
      routeFor,
      // Undefined entries fall back to the module defaults inside the handlers, so an
      // unconfigured install keeps the behaviour it had when these were constants.
      limits: {
        maxAnswerTokens: settings.maxAnswerTokens,
        contextChars: settings.contextChars,
      },
      // Where the data actually is, for the diagnostics card. The JSON backend writes
      // `<root>/<unit>.json` and the root belongs to DSH, so this is the conventional path
      // rather than a choice this plugin makes — the card reports it, nothing configures it.
      storage: {
        file: join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', `${domain.spec.name}.json`),
      },
      llm: {
        stream: (options) => {
          const llm = ctx.get('llm')
          if (llm === undefined || typeof llm.stream !== 'function') {
            throw new Error('the harness LLM service is unavailable, so nothing can be asked')
          }
          return llm.stream(options)
        },
        buildOptions: llmCall.buildOptions,
      },
      onPing: ({ sessionId, at }) => {
        mergeSmokeMarker({ clientSeenAt: new Date().toISOString(), clientSessionId: sessionId, clientReportedAt: at })
      },
    })
  } catch (error) {
    standDown('handlers', error)
    return
  }

  try {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: (request, response) => serveRpc(handlers, request, response),
    }), 'inline-annotations: rpc route')
  } catch (error) {
    standDown('route', error)
    return
  }

  // An in-flight provider fetch holds a libuv handle. Letting the process exit
  // with one open is exactly how the earlier `!(handle->flags &
  // UV_HANDLE_CLOSING)` assertion happened, so the jobs are torn down with the
  // plugin rather than left to the garbage collector.
  ctx.effect(() => () => generation.dispose(), 'inline-annotations: answer teardown')

  writeSmokeMarker('ready', {
    domainOpened: true,
    rows: table.size,
    route: RPC_PATH,
    methods: Object.keys(handlers).length,
    deferred: ['sessions', 'llm'],
  })
}
