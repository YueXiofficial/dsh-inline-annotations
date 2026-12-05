// Tests for the Host entry: the plugin's shape, and its whole HTTP surface.
//
// Run: node tests/host-entry.test.mjs
//
// The carrier change to an HTTP route made this file possible. Previously the
// endpoints sat on a Typert service that needed a Cordis fiber, a domain
// facility and a real storage backend, so only the class shape could be checked.
// A route is just a function of `(request, response)`, so these tests drive the
// real entry module end to end — fence, content type, body cap, envelope,
// dispatch, handler, response — with fakes no bigger than a header map.
//
// The load-bearing assertion remains the last one: every row the handlers write
// must pass the same schema the facility applies when it opens the domain,
// because `KvTable.put` does not validate and an unparseable row takes the whole
// domain down at the next boot.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createHostLoader } from '../lib/resolve-package.mjs'
import { createDomainSpec } from '../lib/domain-spec.mjs'
import { createGenerationManager } from '../lib/generation.mjs'
import { createHandlers } from '../lib/host-handlers.mjs'
import { createRpcMethods } from '../lib/rpc-methods.mjs'
import { RPC_PATH } from '../lib/local-rpc.mjs'
import { RPC_METHODS } from '../lib/rpc-methods.mjs'
import { foldForMatch } from '../lib/anchor-core.mjs'

// Redirect the smoke marker before the entry module computes its path, so this
// test can assert on it without writing the file the runtime gate reads.
const SMOKE_DIR = mkdtempSync(join(tmpdir(), 'inline-annotations-test-'))
process.env.DSH_INLINE_ANNOTATIONS_SMOKE_DIR = SMOKE_DIR

const loader = createHostLoader()
const z = loader.load('zod').value.z
const storageDomain = loader.load('@deepseek-ai/dsh-storage-domain').value
const domain = createDomainSpec({ z, defineDomain: storageDomain.defineDomain, domainTable: storageDomain.domainTable })

const entry = await import('../entry.js')

const RENDERED = '这个方案里，示例锚点依赖两个独立端点。'
const MARKDOWN = '这个方案里，**示例锚点**依赖两个独立端点。'

/** A fake Host context: a domain facility, a session registry, a route table, an LLM. */
function createHost({ withSession = true, reply = '锚点是源文本空间的坐标。', finishKind = 'stop', hold = false, deferPut = false } = {}) {
  const rows = new Map()
  const table = {
    get: (key) => rows.get(key),
    put: async (key, value) => {
      // The real backend "reaches durability on the routed backend first, then
      // updates memory", so a read can still see the pre-write value while a put
      // is in flight. `deferPut` models that; without it a fake `put` updates
      // memory synchronously and every read-modify-write race disappears from the
      // tests while remaining real in production.
      if (deferPut) await new Promise((resolve) => setImmediate(resolve))
      rows.set(key, value)
    },
    get size() {
      return rows.size
    },
    // `KvTable` also exposes these; the tombstone sweep uses them.
    keys: () => rows.keys(),
    entries: () => rows.entries(),
    delete: async (key) => rows.delete(key),
  }
  const sessions = new Map()
  if (withSession) {
    sessions.set('session-1', {
      id: 'session-1',
      header: { createdAt: 1_700_000_000_000, cwd: 'D:\\work' },
      requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } }),
      deriveMessages: () => [
        { id: 'm0', role: 'user', content: [{ type: 'text', text: '问题' }], source: { kind: 'user' } },
        { id: 'm1', role: 'assistant', content: [{ type: 'text', text: MARKDOWN }], source: { kind: 'model', provider: 'p', model: 'm' } },
      ],
    })
  }
  const routes = []
  const effects = []
  /** Every request the plugin handed to the LLM service. */
  const llmCalls = []

  // A holdable stream: with `hold`, nothing arrives until the test releases it.
  // Without this, a fake that yields everything in microtasks finishes before a
  // test can stop it, and an abort test would prove nothing.
  let release = () => {}
  const held = new Promise((resolve) => { release = resolve })

  const llm = {
    stream: (options) => {
      llmCalls.push(options)
      return {
        async *[Symbol.asyncIterator]() {
          if (hold) await held
          // Delivered in pieces on purpose: the browser path is a poll, so the
          // buffer has to accumulate rather than be replaced. After a release the
          // stream still completes normally, so an abort that failed to prevent a
          // commit would leave a visible round behind.
          yield { type: 'text-delta', index: 0, text: reply.slice(0, 3) }
          yield { type: 'text-delta', index: 0, text: reply.slice(3) }
          yield { type: 'finish', reason: { kind: finishKind } }
        },
      }
    },
  }
  const ctx = {
    storageDomain: {
      open: async () => ({
        table: () => table,
        close: async () => {},
      }),
    },
    // `sessions` and `llm` are NOT injected. The plugin reads them through
    // `ctx.get` only while answering a question, because an `inject` naming a
    // service that never arrives stops `dsh` from starting at all. Both are still
    // reachable here, which is what keeps the handler tests meaningful.
    get: (name) => {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fallback-p', model: 'fallback-m' }) }
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'llm') return llm
      return undefined
    },
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
    },
    // `ctx.effect(factory)` runs the factory IMMEDIATELY to obtain its disposer —
    // the harness's own route registrations rely on that, e.g.
    // `ctx.effect(() => ctx.webServer.register(...), label)`. A fake that only
    // records the factory would silently register nothing.
    effect: (factory) => {
      const dispose = factory()
      effects.push(dispose)
      return dispose
    },
  }
  return { ctx, routes, effects, sessions, table, rows, llmCalls, release, disposeAll: () => effects.forEach((dispose) => dispose?.()) }
}

/**
 * Drive the registered route with one request.
 *
 * @param handler - the route handler.
 * @param options - `{ headers, method, body, raw }`.
 * @returns `{ status, headers, json }`.
 */
async function request(handler, options = {}) {
  const written = []
  const response = {
    writeHead: (status, headers) => written.push({ status, headers }),
    end: (body) => written.push({ body }),
  }
  const body = options.raw !== undefined ? options.raw : options.body === undefined ? undefined : JSON.stringify(options.body)
  const nodeRequest = {
    method: options.method ?? 'POST',
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json', ...options.headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  await handler(nodeRequest, response)

  const head = written.find((entryWritten) => entryWritten.status !== undefined) ?? {}
  const payload = written
    .filter((entryWritten) => entryWritten.body !== undefined)
    .map((entryWritten) => entryWritten.body.toString('utf8'))
    .join('')
  return { status: head.status, headers: head.headers ?? {}, json: payload === '' ? null : JSON.parse(payload) }
}

/** Read the route the plugin registered, after applying it to a fake Host. */
async function mounted(options = {}, config = undefined) {
  const host = createHost(options)
  await entry.apply(host.ctx, config)
  assert.equal(host.routes.length, 1, 'the plugin must register exactly one route')
  const route = host.routes[0]
  return { ...host, route, call: (requestOptions) => request(route.handler, requestOptions) }
}

const rpc = (call, method, payload) => call({ body: { method, payload } })

const fingerprint = (quote = '示例锚点') => {
  const start = RENDERED.indexOf(quote)
  return {
    quote,
    prefix: RENDERED.slice(Math.max(0, start - 24), start),
    suffix: RENDERED.slice(start + quote.length, start + quote.length + 24),
    blockHash: 'deadbeef',
    occurrenceFromEnd: 0,
  }
}

// ── the plugin's shape ──────────────────────────────────────────────────────

test('the entry module loads and exposes a Cordis function plugin', () => {
  assert.equal(typeof entry.apply, 'function', 'a function plugin must export apply')
  // Only the two services `apply` itself needs. `sessions` and `llm` are read at
  // call time instead, because an `inject` that never satisfies is a BOOT failure
  // — `dsh: 1 entry did not activate / pending (waiting for service: …)` — and a
  // feature plugin must never be able to do that to the harness.
  assert.deepEqual(entry.inject, ['storageDomain', 'webServer'])
})

test('the config surface defaults to the values that used to be hardcoded', () => {
  // This is the plugin's public settings entry point: the harness validates a loader row's
  // `config` against this schema before `apply` runs. A default that differed from the old
  // constant would mean that merely gaining a settings surface changed what every existing
  // user pays per round — so the two numbers are pinned together here.
  assert.equal(typeof entry.Config, 'function', 'a Schemastery schema is exported for the harness to validate rows')
  assert.deepEqual(
    entry.Config({}),
    { maxAnswerTokens: 2000, contextChars: 2000, stateDir: '' },
    'defaults must equal MAX_ANSWER_TOKENS, CONTEXT_LIMIT and "marker beside this file"',
  )
})

test('configured limits reach the request that is actually billed', async () => {
  const host = await mounted({}, { maxAnswerTokens: 1200, contextChars: 12 })
  const anchor = await resolvedAnchor(host)
  const asked = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: '这是什么', at: 1 })
  await waitForJob(host, asked.json.value.jobId)

  assert.equal(host.llmCalls.length, 1)
  const [call] = host.llmCalls
  assert.equal(call.maxTokens, 1200, 'the configured ceiling replaces the 2000 default')

  const text = call.messages[0].content[0].text
  const start = text.indexOf('【上下文】\n') + '【上下文】\n'.length
  const attached = text.slice(start, text.indexOf('\n\n【要询问的内容】'))
  assert.ok(attached.startsWith(PARAGRAPH.slice(0, 12)), 'and the attached paragraph is clamped to contextChars')
  // The clamp is disclosed rather than silent: a model handed a paragraph cut mid-sentence
  // otherwise reasons past the edge of what it was given.
  assert.match(attached, /已被截断/, 'and the model is told the material was cut')
  assert.doesNotMatch(attached, /依赖两个独立端点/, 'the tail is genuinely absent')
})

test('material the reader pasted is passed through at the size they chose', async () => {
  // The cap exists for text captured from the page. A document the reader pasted is their own
  // choice, made with the size visible in the composer — clipping it silently would be worse
  // than spending the tokens.
  const host = await mounted({}, { contextChars: 12 })
  const anchor = await resolvedAnchor(host)
  const pasted = '文档内容'.repeat(40)
  const asked = await rpc(host.call, 'ask', {
    sessionId: 'session-1',
    anchor,
    context: pasted,
    contextIsCustom: true,
    question: '这是什么',
    at: 1,
  })
  await waitForJob(host, asked.json.value.jobId)

  const text = host.llmCalls[0].messages[0].content[0].text
  const start = text.indexOf('【上下文】\n') + '【上下文】\n'.length
  const attached = text.slice(start, text.indexOf('\n\n【要询问的内容】'))
  assert.equal(attached, pasted, 'no truncation, so no notice either')
  assert.doesNotMatch(attached, /已被截断/)
})

test('stateDir moves the diagnostics marker out of the package directory', async () => {
  // The marker is the only file this plugin writes outside DSH's storage. Writing it into
  // the installed package is fine for a checkout and wrong for a read-only install, so the
  // path has to be configurable — and it must go back to the default afterwards, hence the
  // reset inside `apply` rather than a one-way assignment.
  const stateDir = mkdtempSync(join(tmpdir(), 'inline-annotations-state-'))
  await mounted({}, { stateDir })
  assert.ok(existsSync(join(stateDir, 'host-loaded.json')), 'the marker lands where the config points')

  await mounted()
  assert.ok(existsSync(join(SMOKE_DIR, 'host-loaded.json')), 'and a later mount without stateDir returns to the default')
})

test('the ping reply reports where the data lives, because nothing configures it', async () => {
  // A per-plugin storage path is not expressible with DSH's storage facility (one root per
  // backend), so the least the plugin can do is tell the reader where the data ended up.
  const host = await mounted()
  const reply = await rpc(host.call, 'ping', { sessionId: 'session-1', at: 1 })
  assert.match(reply.json.value.storage, /storages/, 'the conventional DSH storage root')
  assert.match(reply.json.value.storage, /inline_annotations\.json$/, 'the unit file this domain owns')
})

test('apply opens the domain and registers one exact route', async () => {
  const host = await mounted()
  assert.equal(host.route.kind, 'exact')
  assert.equal(host.route.path, RPC_PATH)
  assert.equal(typeof host.route.handler, 'function')
  assert.equal(host.effects.length, 3, 'the domain close, the route, and the answer teardown are all owned effects')

  const marker = JSON.parse(readFileSync(join(SMOKE_DIR, 'host-loaded.json'), 'utf8'))
  assert.equal(marker.stage, 'ready')
  assert.equal(marker.domainOpened, true)
  assert.equal(marker.route, RPC_PATH)
})

// ── the fence ───────────────────────────────────────────────────────────────

test('an untrusted request is refused before any dispatch', async () => {
  const host = await mounted()
  const refused = await host.call({ headers: { host: '192.168.1.10:3080' }, body: { method: 'list', payload: { sessionId: 's' } } })
  assert.equal(refused.status, 403)
  assert.equal(refused.json.error.code, 'forbidden')
  assert.equal(refused.json.error.message, 'not-loopback')
})

test('a write without a JSON content type is refused with 415', async () => {
  const host = await mounted()
  const refused = await host.call({ headers: { 'content-type': 'text/plain' }, body: { method: 'list', payload: {} } })
  assert.equal(refused.status, 415)
  assert.equal(refused.json.error.code, 'unsupported-media-type')
})

test('a non-POST method is refused with 405 and an Allow header', async () => {
  const host = await mounted()
  const refused = await host.call({ method: 'GET' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'POST')
})

test('malformed bodies and envelopes are refused with their reason', async () => {
  const host = await mounted()
  assert.equal((await host.call({ raw: '' })).json.error.code, 'empty')
  assert.equal((await host.call({ raw: '{not json' })).json.error.code, 'malformed-json')
  assert.equal((await host.call({ body: [] })).json.error.code, 'malformed-envelope')
  assert.equal((await host.call({ body: { method: '' } })).json.error.code, 'malformed-envelope')
  assert.equal((await host.call({ body: { method: 'list', payload: [] } })).json.error.code, 'malformed-payload')

  const oversize = await host.call({ raw: `{"method":"list","payload":{"x":"${'y'.repeat(300000)}"}}` })
  assert.equal(oversize.status, 413)
})

test('an unknown method is refused, and prototype names never reach a handler', async () => {
  const host = await mounted()
  for (const method of ['nope', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const refused = await rpc(host.call, method, {})
    assert.equal(refused.status, 404, `${method} must not be dispatchable`)
    assert.equal(refused.json.error.code, 'unknown-method')
  }
})

// ── the endpoints, over HTTP ────────────────────────────────────────────────

test('ping answers and records the receipt', async () => {
  const host = await mounted()
  const before = Object.keys(JSON.parse(readFileSync(join(SMOKE_DIR, 'host-loaded.json'), 'utf8')))
  assert.equal(before.includes('clientSeenAt'), false, 'a fresh boot starts without a client receipt')

  const answered = await rpc(host.call, 'ping', { sessionId: 'session-1', at: 1_700_000_000_003 })
  assert.equal(answered.status, 200)
  assert.equal(answered.json.value.ok, true)

  const marker = JSON.parse(readFileSync(join(SMOKE_DIR, 'host-loaded.json'), 'utf8'))
  assert.equal(marker.clientSessionId, 'session-1')
  assert.equal(marker.clientReportedAt, 1_700_000_000_003)
  assert.match(marker.clientSeenAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(marker.stage, 'ready', 'the receipt must not overwrite the startup stage')
})

test('resolve answers where a selection would anchor, and writes nothing', async () => {
  const host = await mounted()
  const answered = await rpc(host.call, 'resolve', { sessionId: 'session-1', fingerprint: fingerprint() })

  assert.equal(answered.status, 200)
  const result = answered.json.value
  assert.equal(result.status, 'resolved')
  assert.equal(result.anchor.msgId, 'm1')
  assert.equal(foldForMatch(MARKDOWN.slice(result.anchor.start, result.anchor.end)), foldForMatch('示例锚点'))
  assert.equal(host.table.size, 0, 'resolve must never create a record')
})

test('resolve reports a missing session and an unlocatable quote without failing the request', async () => {
  const withoutSession = await mounted({ withSession: false })
  const missing = await rpc(withoutSession.call, 'resolve', { sessionId: 'session-1', fingerprint: fingerprint() })
  assert.equal(missing.status, 200)
  assert.equal(missing.json.value.status, 'notfound')

  const host = await mounted()
  const absent = await rpc(host.call, 'resolve', { sessionId: 'session-1', fingerprint: fingerprint('完全不存在的内容') })
  assert.equal(absent.json.value.status, 'notfound')
})

test('create stores one annotation and list returns it', async () => {
  const host = await mounted()
  const resolved = (await rpc(host.call, 'resolve', { sessionId: 'session-1', fingerprint: fingerprint() })).json.value

  const created = await rpc(host.call, 'create', {
    sessionId: 'session-1',
    anchor: {
      quote: '示例锚点',
      prefix: '这个方案里，',
      suffix: '依赖两个独立端点。',
      blockHash: 'deadbeef',
      msgId: resolved.anchor.msgId,
      start: resolved.anchor.start,
      end: resolved.anchor.end,
      occurrenceFromEnd: 0,
      resolution: resolved.status,
    },
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
    createdAt: 1_700_000_000_001,
  })

  assert.equal(created.status, 200)
  assert.equal(created.json.value.annotation.rounds.length, 0)
  assert.equal(created.json.value.annotation.revokedAt, null)
  assert.equal(host.rows.get('session-1').session.createdAt, 1_700_000_000_000, 'the row is fenced to the session header')

  const listed = await rpc(host.call, 'list', { sessionId: 'session-1' })
  assert.equal(listed.json.value.annotations.length, 1)
})

test('create refuses an anchor the degrade ladder would not have drawn', async () => {
  const host = await mounted()
  for (const resolution of ['ambiguous', 'notfound']) {
    const refused = await rpc(host.call, 'create', {
      sessionId: 'session-1',
      anchor: { quote: 'x', prefix: '', suffix: '', blockHash: 'h', msgId: null, start: null, end: null, occurrenceFromEnd: null, resolution },
      provider: null,
      model: null,
      createdAt: 1,
    })
    assert.equal(refused.status, 400)
    assert.match(refused.json.error.message, /refusing to store an annotation resolved as/)
  }
  assert.equal(host.table.size, 0)
})

test('creating the same span twice returns the first record instead of stacking', async () => {
  // The reported failure: thirteen identical annotations on one word, drawn as a
  // green bar. Every one of them came from pressing the create button again.
  const host = await mounted()
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 10, end: 20, occurrenceFromEnd: 0, resolution: 'resolved' }
  const payload = { sessionId: 'session-1', anchor: { ...anchor }, provider: null, model: null, createdAt: 1 }

  const first = await rpc(host.call, 'create', payload)
  const second = await rpc(host.call, 'create', { ...payload, createdAt: 2 })
  const third = await rpc(host.call, 'create', { ...payload, createdAt: 3 })

  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(third.status, 200)
  assert.equal(second.json.value.existing, true, 'the repeat is reported as an existing record')
  assert.equal(second.json.value.annotation.id, first.json.value.annotation.id)
  assert.equal(third.json.value.annotation.id, first.json.value.annotation.id)
  assert.equal(host.rows.get('session-1').annotations.length, 1, 'exactly one record exists')

  // A different span in the same message is a genuinely different annotation.
  const elsewhere = await rpc(host.call, 'create', { ...payload, anchor: { ...anchor, start: 30, end: 40 } })
  assert.equal(elsewhere.json.value.existing, undefined)
  assert.equal(host.rows.get('session-1').annotations.length, 2)

  // Revoking frees the span: re-annotating it later is a new record, which is
  // what makes the tombstone a tombstone rather than a permanent block.
  //
  // The revocation instant is `Date.now()`, as it is in production. An artificially
  // ancient value (this fixture used `99`) is a tombstone from 1970, which the
  // retention sweep correctly expires on the next write — so the old fixture was
  // asserting tombstone behaviour with a record that had already outlived it.
  await rpc(host.call, 'revoke', { sessionId: 'session-1', id: first.json.value.annotation.id, revokedAt: Date.now() })
  const again = await rpc(host.call, 'create', { ...payload, createdAt: 4 })
  assert.equal(again.json.value.existing, undefined)
  assert.equal(host.rows.get('session-1').annotations.length, 3)
})

test('a degraded anchor is deduplicated by block and quote, since it has no message id', async () => {
  const host = await mounted()
  const anchor = { quote: '存储', prefix: '', suffix: '', blockHash: 'abc12345', msgId: null, start: null, end: null, occurrenceFromEnd: 2, resolution: 'degraded' }
  const payload = { sessionId: 'session-1', anchor: { ...anchor }, provider: null, model: null, createdAt: 1 }

  const first = await rpc(host.call, 'create', payload)
  const repeat = await rpc(host.call, 'create', { ...payload, createdAt: 2 })
  assert.equal(repeat.json.value.existing, true)
  assert.equal(repeat.json.value.annotation.id, first.json.value.annotation.id)

  // Same block and quote but a different occurrence is a different span.
  const other = await rpc(host.call, 'create', { ...payload, anchor: { ...anchor, occurrenceFromEnd: 1 }, createdAt: 3 })
  assert.equal(other.json.value.existing, undefined)
  assert.equal(host.rows.get('session-1').annotations.length, 2)
})

test('markSeen clamps, revoke tombstones, and an unknown id is rejected', async () => {
  const host = await mounted()
  const created = (await rpc(host.call, 'create', {
    sessionId: 'session-1',
    anchor: { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 0, end: 1, occurrenceFromEnd: 0, resolution: 'resolved' },
    provider: null,
    model: null,
    createdAt: 1,
  })).json.value.annotation

  const seen = await rpc(host.call, 'markSeen', { sessionId: 'session-1', id: created.id, seenRounds: 99 })
  assert.equal(seen.json.value.annotation.seenRounds, 0, 'there are no rounds to have seen yet')

  // Within the retention window a revocation is a tombstone rather than a delete.
  // The instant is `Date.now()` for the same reason as above: a 1970 stamp would be
  // swept by the next write and this assertion would be measuring the sweep, not the
  // tombstone.
  const revokedAt = Date.now()
  const revoked = await rpc(host.call, 'revoke', { sessionId: 'session-1', id: created.id, revokedAt })
  assert.equal(revoked.json.value.annotation.revokedAt, revokedAt)
  assert.equal(host.rows.get('session-1').annotations.length, 1, 'revocation is a tombstone, not a delete')

  for (const method of ['revoke', 'markSeen']) {
    const refused = await rpc(host.call, method, { sessionId: 'session-1', id: 'nope', [method === 'revoke' ? 'revokedAt' : 'seenRounds']: 1 })
    assert.equal(refused.status, 400)
    assert.match(refused.json.error.message, /no annotation "nope"/)
  }
})

test('payload validation rejects at the boundary with a readable reason', async () => {
  const host = await mounted()
  const cases = [
    ['list', {}],
    ['list', { sessionId: '' }],
    ['markSeen', { sessionId: 'session-1', id: 'x', seenRounds: -1 }],
    ['resolve', { sessionId: 'session-1', fingerprint: { quote: '' } }],
    ['create', { sessionId: 'session-1', anchor: { quote: 'q' }, provider: null, model: null, createdAt: 1 }],
  ]
  for (const [method, payload] of cases) {
    const refused = await rpc(host.call, method, payload)
    assert.equal(refused.status, 400, `${method} must reject ${JSON.stringify(payload)}`)
    assert.equal(refused.json.error.code, 'rejected')
    assert.ok(refused.json.error.message.length > 0)
  }
})

test('a session that is not loaded on the host can still be annotated', async () => {
  const host = await mounted({ withSession: false })
  const created = await rpc(host.call, 'create', {
    sessionId: 'session-unknown',
    anchor: { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: null, start: null, end: null, occurrenceFromEnd: null, resolution: 'degraded' },
    provider: null,
    model: null,
    createdAt: 5,
  })
  assert.equal(created.status, 200)
  assert.ok(host.rows.get('session-unknown').session.createdAt > 0, 'falls back to the current clock')
})

// ── standing down instead of taking the harness with it ─────────────────────
//
// `dsh` exits 1 before the app runs when an entry fails to import, throws while
// applying, or stays pending on a service that never arrives. All three were
// measured against the running harness. These tests hold the rule that follows:
// whatever a seam does to this plugin, `apply` returns normally.
//
// The failure each one simulates is a HARNESS CHANGE, not a plugin bug: a
// storage-domain helper renamed, a table handle reshaped, a route shape moved.

const markerOf = () => JSON.parse(readFileSync(join(SMOKE_DIR, 'host-loaded.json'), 'utf8'))

test('a storage domain that refuses to open leaves the plugin inert, not the harness down', async () => {
  const host = createHost()
  host.ctx.storageDomain.open = async () => {
    throw new Error('probe: defineDomain/domainTable no longer agree')
  }

  await assert.doesNotReject(() => entry.apply(host.ctx), 'apply must never throw')
  assert.equal(host.routes.length, 0, 'nothing is registered when the domain cannot open')

  const marker = markerOf()
  assert.equal(marker.stage, 'inert', 'the stage the gate reads must survive the extra fields')
  assert.equal(marker.seam, 'domainOpen', 'and the failing seam must be named separately')
  assert.match(marker.error, /defineDomain/, 'the reason is recorded verbatim')
})

test('a table handle that moves leaves the plugin inert', async () => {
  const host = createHost()
  host.ctx.storageDomain.open = async () => ({
    table: () => { throw new Error('probe: the table handle changed shape') },
    close: async () => {},
  })

  await assert.doesNotReject(() => entry.apply(host.ctx))
  assert.equal(host.routes.length, 0)
  assert.equal(markerOf().stage, 'inert')
  assert.equal(markerOf().seam, 'handlers')
  assert.match(markerOf().error, /table handle changed shape/)
})

test('a route registration that moves leaves the plugin inert', async () => {
  const host = createHost()
  host.ctx.webServer.register = () => {
    throw new Error('probe: webServer.register takes a different shape now')
  }

  await assert.doesNotReject(() => entry.apply(host.ctx), 'apply must never throw')
  const marker = markerOf()
  assert.equal(marker.stage, 'inert')
  assert.equal(marker.seam, 'route', 'the seam is distinguishable from the stage')
  assert.match(marker.error, /register takes a different shape/)

  // The domain was already opened by then, so its disposer must exist: a
  // stand-down that leaks an open domain would make the next boot read a file
  // nobody closed.
  assert.equal(host.effects.length, 1, 'the domain close is still owned')
  host.disposeAll()
})

test('a renamed session registry degrades per request instead of at boot', async () => {
  const host = createHost()
  const realGet = host.ctx.get
  host.ctx.get = (name) => (name === 'sessions' ? undefined : realGet(name))

  await assert.doesNotReject(() => entry.apply(host.ctx), 'a missing call-time service must not stop apply')
  assert.equal(host.routes.length, 1, 'the plugin is up: the underline half is unaffected')
  assert.equal(markerOf().stage, 'ready')

  const call = (options) => request(host.routes[0].handler, options)
  const resolved = await rpc(call, 'resolve', { sessionId: 'session-1', fingerprint: fingerprint() })
  assert.equal(resolved.status, 200)
  assert.equal(resolved.json.value.status, 'notfound', 'reported, not thrown')

  // A question still needs the session, for its model route. Failing at the
  // request with a sentence beats failing inside a round the reader is watching.
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 0, end: 1, occurrenceFromEnd: 0, resolution: 'resolved' }
  const asked = await rpc(call, 'ask', { sessionId: 'session-1', id: null, anchor, context: '段落', question: '问', at: 1 })
  assert.equal(asked.status, 400)
  assert.match(asked.json.error.message, /not loaded on the host/)
})

test('a renamed LLM service fails the round, not the plugin or the request', async () => {
  const host = createHost()
  const realGet = host.ctx.get
  host.ctx.get = (name) => (name === 'llm' ? undefined : realGet(name))

  await assert.doesNotReject(() => entry.apply(host.ctx))
  assert.equal(host.routes.length, 1)
  assert.equal(markerOf().stage, 'ready')

  const call = (options) => request(host.routes[0].handler, options)
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 0, end: 1, occurrenceFromEnd: 0, resolution: 'resolved' }
  const asked = await rpc(call, 'ask', { sessionId: 'session-1', id: null, anchor, context: '段落', question: '问', at: 1 })
  assert.equal(asked.status, 200, 'the job starts; the failure belongs to the round')

  const settled = await waitForJob({ call }, asked.json.value.jobId)
  assert.equal(settled.status, 'failed')
  assert.match(settled.error, /LLM service is unavailable/)
  // And the reader loses nothing else: the thread simply has no round in it.
  assert.equal(host.table.size, 0)
})

test('a tombstone is swept by the next write to that session, and not before', async () => {
  // The purge runs on the write path only — no timer, no background sweep — so the
  // thing to prove is that a write is what triggers it and that it happens at the
  // right age. `createHandlers` takes its clock, so the age is controlled here.
  const clock = { value: 1_700_000_000_000 }
  const host = createHost()
  const routes = []
  const effects = []
  const originalRegister = host.ctx.webServer.register
  host.ctx.webServer.register = (route) => { routes.push(route); return originalRegister(route) }
  host.ctx.effect = (factory) => { const dispose = factory(); effects.push(dispose); return dispose }

  const table = host.table
  const handlers = createHandlersFor(host, table, clock)
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 1, end: 2, occurrenceFromEnd: 0, resolution: 'resolved' }

  const first = await handlers.create({ sessionId: 'session-1', anchor, context: null, provider: null, model: null, createdAt: clock.value })
  await handlers.revoke({ sessionId: 'session-1', id: first.annotation.id, revokedAt: clock.value })
  assert.equal(table.get('session-1').annotations.length, 1, 'the tombstone is there')

  // Six hours later another annotation is created in the same session: the old
  // tombstone is inside its window and must survive.
  clock.value += 6 * 60 * 60 * 1000
  const second = await handlers.create({ sessionId: 'session-1', anchor: { ...anchor, start: 9, end: 10 }, context: null, provider: null, model: null, createdAt: clock.value })
  const insideWindow = table.get('session-1').annotations
  assert.equal(insideWindow.length, 2, 'an unexpired tombstone is kept')
  assert.ok(insideWindow.some((entry) => entry.id === first.annotation.id))

  // Past the window, the next write sweeps it.
  clock.value += 25 * 60 * 60 * 1000
  await handlers.create({ sessionId: 'session-1', anchor: { ...anchor, start: 20, end: 21 }, context: null, provider: null, model: null, createdAt: clock.value })
  const swept = table.get('session-1').annotations
  assert.equal(swept.some((entry) => entry.id === first.annotation.id), false, 'the expired tombstone is gone')
  assert.equal(swept.length, 2, 'and only it went')
  assert.equal(swept.some((entry) => entry.id === second.annotation.id), true, 'a live annotation is untouched')
  assert.doesNotThrow(() => domain.validateRow(table.get('session-1')), 'the purged row still validates')
})

test('the sweep reaches a session nobody ever writes to again', async () => {
  // This is the case the per-write purge cannot cover, and the reason the sweep
  // exists: a dormant session would otherwise keep its tombstones forever, which is
  // not what "don't retain" means.
  const clock = { value: 1_700_000_000_000 }
  const host = createHost()
  const handlers = createHandlersFor(host, host.table, clock)
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 1, end: 2, occurrenceFromEnd: 0, resolution: 'resolved' }

  // A finished conversation: annotated, deleted, never touched again.
  const dormant = await handlers.create({ sessionId: 'session-dormant', anchor, context: null, provider: null, model: null, createdAt: clock.value })
  await handlers.revoke({ sessionId: 'session-dormant', id: dormant.annotation.id, revokedAt: clock.value })

  clock.value += 25 * 60 * 60 * 1000
  // Any write anywhere triggers the pass, so the reader does not have to revisit it.
  const fresh = await handlers.create({ sessionId: 'session-live', anchor, context: null, provider: null, model: null, createdAt: clock.value })

  // The sweep runs in the background, after the triggering write settles.
  for (let attempt = 0; attempt < 50 && host.rows.has('session-dormant'); attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.equal(host.rows.has('session-dormant'), false,
    'a row whose only annotation expired is dropped outright, not left as an empty shell')
  assert.equal(host.rows.get('session-live').annotations.length, 1, 'the live row is untouched')
  assert.equal(host.rows.get('session-live').annotations[0].id, fresh.annotation.id)
})

test('the sweep leaves an unexpired tombstone in another session alone', async () => {
  const clock = { value: 1_700_000_000_000 }
  const host = createHost()
  const handlers = createHandlersFor(host, host.table, clock)
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 1, end: 2, occurrenceFromEnd: 0, resolution: 'resolved' }

  const recent = await handlers.create({ sessionId: 'session-other', anchor, context: null, provider: null, model: null, createdAt: clock.value })
  await handlers.revoke({ sessionId: 'session-other', id: recent.annotation.id, revokedAt: clock.value })

  // Six hours later, well past the first sweep but inside the retention window.
  clock.value += 6 * 60 * 60 * 1000
  await handlers.create({ sessionId: 'session-live', anchor, context: null, provider: null, model: null, createdAt: clock.value })
  for (let attempt = 0; attempt < 20; attempt += 1) await new Promise((resolve) => setImmediate(resolve))

  assert.equal(host.rows.get('session-other').annotations.length, 1, 'the tombstone is still inside its window')
  assert.notEqual(host.rows.get('session-other').annotations[0].revokedAt, null, 'and is still a tombstone')
})

test('the sweep runs at most once per interval, not on every write', async () => {
  // Each swept row costs a whole-file rewrite by this backend, so the interval is a
  // cost ceiling. Driving the clock forward inside one interval must not re-sweep.
  const clock = { value: 1_700_000_000_000 }
  const host = createHost()
  const puts = []
  const realPut = host.table.put
  host.table.put = async (key, value) => { puts.push(key); return realPut(key, value) }

  const handlers = createHandlersFor(host, host.table, clock)
  const anchor = { quote: 'q', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 1, end: 2, occurrenceFromEnd: 0, resolution: 'resolved' }

  // A dormant row with an expired tombstone, so a sweep would have work to do.
  const old = await handlers.create({ sessionId: 'session-dormant', anchor, context: null, provider: null, model: null, createdAt: clock.value })
  await handlers.revoke({ sessionId: 'session-dormant', id: old.annotation.id, revokedAt: clock.value })
  clock.value += 25 * 60 * 60 * 1000

  await handlers.create({ sessionId: 'session-live', anchor, context: null, provider: null, model: null, createdAt: clock.value })
  for (let attempt = 0; attempt < 50; attempt += 1) await new Promise((resolve) => setImmediate(resolve))
  const afterFirst = puts.length

  // Three more writes, still inside the interval: no extra sweep traffic.
  for (let index = 0; index < 3; index += 1) {
    await handlers.create({ sessionId: 'session-live', anchor: { ...anchor, start: 10 + index, end: 11 + index }, context: null, provider: null, model: null, createdAt: clock.value })
  }
  for (let attempt = 0; attempt < 20; attempt += 1) await new Promise((resolve) => setImmediate(resolve))

  assert.equal(puts.length - afterFirst, 3, 'exactly the three writes, no sweep passes between them')
})

/** Build the handler table directly, so the clock can be driven. */function createHandlersFor(host, table, clock) {
  return createHandlers({
    sessions: { get: (id) => host.sessions.get(id) },
    table,
    domain,
    // `entry.js` builds these itself; a test driving the handlers has to supply them.
    methods: createRpcMethods({ z }),
    generation: createGenerationManager({ now: () => clock.value }),
    routeFor: () => ({ provider: 'p', model: 'm' }),
    llm: {
      stream: () => ({ async *[Symbol.asyncIterator]() { yield { type: 'finish', reason: { kind: 'stop' } } } }),
      buildOptions: (input) => input,
    },
    now: () => clock.value,
  })
}

test('two writes to one session in the same moment do not lose one', async () => {
  // The read-modify-write window is real: every handler reads the row, transforms it
  // in memory, and writes the whole row back, while the backend updates memory only
  // AFTER durability. Two commits landing together in one session — which the
  // three-answer concurrency cap allows — would each transform the same base and the
  // later write would erase the earlier one, losing a round the reader paid for.
  //
  // `deferPut` makes the fake behave like the real backend; without it this test
  // passes whether or not the bug is there, which is how such a bug survives.
  const host = await mounted({ deferPut: true })
  const anchor = (start) => ({ quote: 'q', prefix: '', suffix: '', blockHash: `h${start}`, msgId: 'm1', start, end: start + 1, occurrenceFromEnd: 0, resolution: 'resolved' })
  const create = (start) => rpc(host.call, 'create', {
    sessionId: 'session-1',
    anchor: anchor(start),
    provider: null,
    model: null,
    createdAt: 1,
  })

  const [first, second] = await Promise.all([create(10), create(20)])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)

  const stored = host.rows.get('session-1').annotations
  assert.equal(stored.length, 2, `both annotations must survive; got ${stored.length}`)
  assert.notEqual(first.json.value.annotation.id, second.json.value.annotation.id)
})

test('everything the handlers write is loadable on the next boot', async () => {
  const host = await mounted()
  const created = (await rpc(host.call, 'create', {
    sessionId: 'session-1',
    anchor: { quote: '示例锚点', prefix: '这个方案里，', suffix: '依赖两个独立端点。', blockHash: 'deadbeef', msgId: 'm1', start: 5, end: 10, occurrenceFromEnd: 0, resolution: 'resolved' },
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
    createdAt: 1_700_000_000_001,
  })).json.value.annotation
  await rpc(host.call, 'markSeen', { sessionId: 'session-1', id: created.id, seenRounds: 0 })
  await rpc(host.call, 'revoke', { sessionId: 'session-1', id: created.id, revokedAt: 1_700_000_000_002 })

  for (const [key, row] of host.rows) {
    assert.doesNotThrow(() => domain.validateRow(row), `row ${key} must validate`)
    assert.deepEqual(JSON.parse(JSON.stringify(row)), row, `row ${key} must survive the JSON medium`)
  }
})

test('the contract lists exactly the methods the handlers provide', async () => {
  const host = await mounted()
  // A business rejection ("no such annotation") is a legitimate answer; what must
  // never happen is a contract method the dispatch table does not know, because
  // that would mean the two drifted.
  const answered = []
  for (const method of RPC_METHODS) {
    const result = await rpc(host.call, method, { sessionId: 'session-1', at: 1, id: 'x', seenRounds: 0, revokedAt: 0, fingerprint: fingerprint() })
    answered.push([method, result.status, result.json.error?.code])
  }
  assert.deepEqual(answered.map(([method]) => method), [...RPC_METHODS])
  for (const [method, status, code] of answered) {
    assert.notEqual(status, 404, `${method} must be reachable`)
    assert.notEqual(code, 'unknown-method', `${method} must be known to the dispatch table`)
  }
})

// ── the popup's conversation ────────────────────────────────────────────────

const PARAGRAPH = '这个方案里，示例锚点依赖两个独立端点。'

/** Wait for a job to settle, driving the poll the browser would drive. */
async function waitForJob(host, jobId, sessionId = 'session-1') {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const polled = await rpc(host.call, 'poll', { sessionId, jobId })
    if (polled.status !== 200) return { failed: polled.json.error }
    if (polled.json.value.status !== 'running') return polled.json.value
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('the answer never settled')
}

/** The anchor a real selection on `quote` resolves to, as the browser would send it. */
async function resolvedAnchor(host, quote = '示例锚点') {
  const value = (await rpc(host.call, 'resolve', { sessionId: 'session-1', fingerprint: fingerprint(quote) })).json.value
  assert.equal(value.status, 'resolved', `${quote} must be locatable for this test to mean anything`)
  const start = RENDERED.indexOf(quote)
  return {
    quote,
    prefix: RENDERED.slice(Math.max(0, start - 24), start),
    suffix: RENDERED.slice(start + quote.length, start + quote.length + 24),
    blockHash: 'deadbeef',
    msgId: value.anchor.msgId,
    start: value.anchor.start,
    end: value.anchor.end,
    occurrenceFromEnd: 0,
    resolution: 'resolved',
  }
}

test('a first question commits its round together with the anchor it belongs to', async () => {
  const host = await mounted({ reply: '锚点是源文本空间的坐标，共 12 个字符。' })
  const anchor = await resolvedAnchor(host)

  const asked = await rpc(host.call, 'ask', {
    sessionId: 'session-1',
    id: null,
    anchor,
    context: PARAGRAPH,
    question: '这里说的示例锚点是什么意思',
    at: 1_700_000_000_001,
  })
  assert.equal(asked.status, 200, JSON.stringify(asked.json))
  assert.equal(asked.json.value.joined, false)
  assert.equal(host.table.size, 0, 'nothing may be stored while the answer is still streaming')

  const settled = await waitForJob(host, asked.json.value.jobId)
  assert.equal(settled.status, 'done')
  assert.equal(settled.text, '锚点是源文本空间的坐标，共 12 个字符。', 'deltas must accumulate, not replace')
  assert.equal(settled.error, null)
  assert.equal(settled.roundSeq, 0)

  const row = host.rows.get('session-1')
  assert.doesNotThrow(() => domain.validateRow(row), 'the committed row must survive the next boot')
  const annotation = row.annotations[0]
  assert.equal(annotation.id, settled.annotationId)
  assert.equal(annotation.context, PARAGRAPH, 'the attached paragraph is stored with the anchor')
  assert.equal(annotation.rounds.length, 1)
  assert.equal(annotation.rounds[0].userText, '这里说的示例锚点是什么意思')
  assert.equal(annotation.rounds[0].assistantText, settled.text)
  assert.equal(annotation.rounds[0].provider, 'deepseek-official', 'the round records the route that produced it')
  assert.equal(annotation.rounds[0].model, 'deepseek-v4-flash')
  assert.equal(annotation.seenRounds, 1, 'whoever asked is looking at the answer, so it is not unread')
})

test('the request is assembled as the design fixed it', async () => {
  const host = await mounted()
  const anchor = await resolvedAnchor(host)
  const asked = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: '这是什么', at: 1 })
  await waitForJob(host, asked.json.value.jobId)

  assert.equal(host.llmCalls.length, 1)
  const [call] = host.llmCalls
  assert.equal(call.provider, 'deepseek-official', 'the route follows the session')
  assert.equal(call.model, 'deepseek-v4-flash')
  assert.equal(call.sessionId, 'session-1')
  assert.equal(call.maxTokens, 2000, 'the per-round cost ceiling is this plugin output cap')
  assert.equal('purpose' in call, false, 'the closed purpose union is left unset')
  // The plugin's own small prompt, not the session's coding-agent prompt.
  assert.match(call.system, /不要无原则附和/)
  assert.equal(call.messages.length, 1)
  assert.match(call.messages[0].content[0].text, /【上下文】\n这个方案里，示例锚点依赖两个独立端点。/)
  assert.match(call.messages[0].content[0].text, /【要询问的内容】\n这是什么$/)
})

test('a follow-up reuses the previous request as a strict prefix', async () => {
  // This is the property that makes the rounds cheap: the provider's cached
  // prefix still matches, so only the new question is billed at full price.
  const host = await mounted({ reply: '第一轮回答。' })
  const anchor = await resolvedAnchor(host)

  const first = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: '第一问', at: 1_700_000_000_001 })
  const committed = await waitForJob(host, first.json.value.jobId)

  const second = await rpc(host.call, 'ask', {
    sessionId: 'session-1',
    id: committed.annotationId,
    anchor: null,
    context: null,
    question: '第二问',
    at: 1_700_000_000_002,
  })
  assert.equal(second.json.value.joined, false)
  await waitForJob(host, second.json.value.jobId)

  assert.equal(host.llmCalls.length, 2)
  const [firstCall, secondCall] = host.llmCalls
  const firstTexts = firstCall.messages.map((message) => message.content[0].text)
  const secondTexts = secondCall.messages.map((message) => message.content[0].text)

  assert.equal(secondCall.messages.length, 3, 'user / assistant / user')
  assert.deepEqual(secondTexts.slice(0, firstTexts.length), firstTexts, 'every earlier turn is byte-identical')
  assert.equal(secondCall.system, firstCall.system)
  assert.equal(secondTexts[2], '第二问', 'only the new question is appended')
  // The paragraph is not resent, and a client that sends a different one cannot
  // rewrite the conversation the prefix depends on.
  assert.equal(secondTexts.filter((text) => text.includes('【上下文】')).length, 1)

  const row = host.rows.get('session-1')
  assert.equal(row.annotations.length, 1, 'a follow-up continues the same annotation')
  assert.equal(row.annotations[0].context, PARAGRAPH, 'the stored paragraph survives a client that sent none')
  assert.deepEqual(row.annotations[0].rounds.map((round) => round.seq), [0, 1])
  assert.equal(row.annotations[0].seenRounds, 2)
})

test('a popup closed before any answer leaves no trace at all', async () => {
  // Held open so the abort really lands mid-stream. A stream that finished first
  // would make this test pass whether or not abort does anything.
  const host = await mounted({ hold: true })
  const anchor = await resolvedAnchor(host)
  const asked = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: '不想问了', at: 1 })
  assert.equal(host.llmCalls.length, 1, 'the call really is open')

  const aborted = await rpc(host.call, 'abort', { sessionId: 'session-1', jobId: asked.json.value.jobId })
  assert.equal(aborted.status, 200)
  assert.equal(aborted.json.value.status, 'aborted')

  const polled = await rpc(host.call, 'poll', { sessionId: 'session-1', jobId: asked.json.value.jobId })
  assert.equal(polled.json.value.status, 'aborted')

  // Let the stream finish normally: if the abort had failed to prevent the
  // commit, a round would appear here.
  host.release()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.table.size, 0, 'a round exists only once it completed')
  const listed = await rpc(host.call, 'list', { sessionId: 'session-1' })
  assert.deepEqual(listed.json.value.annotations, [])
})

test('disposing the plugin aborts an answer still in flight', async () => {
  const host = await mounted({ hold: true })
  const anchor = await resolvedAnchor(host)
  const asked = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: 'q', at: 1 })

  // The teardown effect is what keeps an open provider fetch from outliving the
  // plugin and holding the process open at exit.
  host.disposeAll()
  host.release()
  await new Promise((resolve) => setImmediate(resolve))

  const polled = await rpc(host.call, 'poll', { sessionId: 'session-1', jobId: asked.json.value.jobId })
  assert.equal(polled.status, 400, 'the registry is gone with the plugin')
  assert.equal(host.table.size, 0)
})

test('sending twice for one span joins the running answer instead of paying twice', async () => {
  const host = await mounted()
  const anchor = await resolvedAnchor(host)
  const payload = { sessionId: 'session-1', id: null, anchor, context: PARAGRAPH, question: '同一个问题', at: 1 }

  const first = await rpc(host.call, 'ask', payload)
  const second = await rpc(host.call, 'ask', { ...payload, at: 2 })
  assert.equal(second.json.value.joined, true)
  assert.equal(second.json.value.jobId, first.json.value.jobId)

  await waitForJob(host, first.json.value.jobId)
  assert.equal(host.llmCalls.length, 1, 'one span, one provider call')
  assert.equal(host.rows.get('session-1').annotations.length, 1)
})

test('a failed answer is reported as failed and stores nothing', async () => {
  const host = await mounted({ finishKind: 'error' })
  const anchor = await resolvedAnchor(host)
  const asked = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: '会失败的问题', at: 1 })

  const settled = await waitForJob(host, asked.json.value.jobId)
  assert.equal(settled.status, 'failed')
  assert.ok(settled.error.length > 0)
  assert.equal(host.table.size, 0, 'a failed round must not be written')
})

test('ask refuses a question it cannot attach to anything', async () => {
  const host = await mounted()
  const nowhere = await rpc(host.call, 'ask', { sessionId: 'session-1', context: PARAGRAPH, question: '问哪里', at: 1 })
  assert.equal(nowhere.status, 400)
  assert.match(nowhere.json.error.message, /annotation id or a resolved anchor/)

  const unknown = await rpc(host.call, 'ask', { sessionId: 'session-1', id: 'nope', context: null, question: 'q', at: 1 })
  assert.equal(unknown.status, 400)
  assert.match(unknown.json.error.message, /no annotation "nope"/)

  const empty = await rpc(host.call, 'ask', { sessionId: 'session-1', id: 'nope', question: '   ', at: 1 })
  assert.equal(empty.status, 400)

  const noSession = await mounted({ withSession: false })
  const unloaded = await rpc(noSession.call, 'ask', { sessionId: 'session-1', id: 'x', question: 'q', at: 1 })
  assert.equal(unloaded.status, 400)
  assert.match(unloaded.json.error.message, /not loaded on the host/)
})

test('poll and abort report an answer that is no longer tracked', async () => {
  const host = await mounted()
  const polled = await rpc(host.call, 'poll', { sessionId: 'session-1', jobId: 'g-nope' })
  assert.equal(polled.status, 400)
  assert.match(polled.json.error.message, /不在跟踪中/)

  const aborted = await rpc(host.call, 'abort', { sessionId: 'session-1', jobId: 'g-nope' })
  assert.equal(aborted.status, 400)
  assert.match(aborted.json.error.message, /不在跟踪中/)
})

test('an answer cannot be polled or stopped from another session', async () => {
  const host = await mounted()
  const anchor = await resolvedAnchor(host)
  const asked = await rpc(host.call, 'ask', { sessionId: 'session-1', anchor, context: PARAGRAPH, question: 'q', at: 1 })
  const jobId = asked.json.value.jobId

  const polled = await rpc(host.call, 'poll', { sessionId: 'session-other', jobId })
  assert.equal(polled.status, 400)
  assert.match(polled.json.error.message, /another session/)

  const aborted = await rpc(host.call, 'abort', { sessionId: 'session-other', jobId })
  assert.equal(aborted.status, 400)
  assert.match(aborted.json.error.message, /another session/)

  // The refusal must not have stopped the real session's answer.
  const settled = await waitForJob(host, jobId)
  assert.equal(settled.status, 'done')
})
