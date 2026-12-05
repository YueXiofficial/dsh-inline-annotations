// The Host's endpoint logic, independent of its carrier.
//
// These were methods on a Typert Remote service; the transport is now an HTTP
// route, and the logic did not change — which is the point of keeping it here.
// Nothing in this module touches HTTP, cordis, or a domain facility: it takes a
// session registry, a table handle and the domain spec, so tests can drive every
// endpoint without a server.

import { resolveAnchor } from './anchor-core.mjs'
import { STORABLE_RESOLUTIONS } from './domain-spec.mjs'
import { buildTurns, clampContext } from './prompt.mjs'
import { resolvableMessages } from './session-read.mjs'

/**
 * How often a full tombstone sweep may run, in one process.
 *
 * Each swept row costs a whole-file rewrite by the JSON backend, so this is a
 * ceiling on that cost rather than a freshness target: the per-write purge already
 * handles the session being worked in, and this pass exists only for rows nobody
 * writes to any more.
 */
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000

/**
 * A stable identity for one popup's conversation, independent of storage.
 *
 * A fresh span has no annotation id yet — the record is created by its first
 * completed round — so the key is derived from the span itself. This is what
 * stops a second send from opening a second provider call for one popup.
 *
 * @param anchor - the stored or resolved anchor.
 * @returns the key.
 */
export function generationKeyFor(anchor) {
  return anchor.msgId !== null && anchor.msgId !== undefined
    ? `span:${anchor.msgId}:${anchor.start}:${anchor.end}`
    : `degraded:${anchor.blockHash}:${anchor.quote}:${anchor.occurrenceFromEnd}`
}

/**
 * Whether two anchors point at the same span.
 *
 * Identity first, text second: when both anchors resolved to a message, the
 * message id plus the source range is exact. A degraded anchor carries no message
 * id, so it falls back to the block fingerprint with the quote and its occurrence.
 *
 * @param left - a stored anchor.
 * @param right - a candidate anchor.
 * @returns true when they denote the same span.
 */
export function sameAnchor(left, right) {
  if (left.msgId !== null && left.msgId !== undefined && right.msgId !== null && right.msgId !== undefined) {
    return left.msgId === right.msgId && left.start === right.start && left.end === right.end
  }
  return left.blockHash === right.blockHash
    && left.quote === right.quote
    && left.occurrenceFromEnd === right.occurrenceFromEnd
}

/**
 * Build the endpoint table.
 *
 * @param deps - the handler's collaborators.
 * @param deps.sessions - the session registry (`ctx.sessions`).
 * @param deps.table - the `sessions` table handle of the annotation domain.
 * @param deps.domain - the spec object from `createDomainSpec`.
 * @param deps.methods - the validators from `createRpcMethods`.
 * @param deps.onPing - optional callback invoked when the browser reports in.
 * @param deps.now - clock, injectable for tests.
 * @param deps.generation - the in-flight answer registry.
 * @param deps.llm - `{ stream, buildOptions }`: the LLM service and the call builder.
 * @param deps.routeFor - `(session) => route | null`, the session's own model route.
 * @returns the handler table, keyed exactly by the contract's method names.
 */
export function createHandlers({
  sessions,
  table,
  domain,
  methods,
  onPing,
  now = () => Date.now(),
  generation,
  llm,
  routeFor,
  // The plugin's `Config` values, already validated by the harness. Absent fields fall
  // back to the module defaults, so an unconfigured install is byte-identical to before.
  limits = {},
  /**
   * Where the Host resolved the annotation data to, reported to the browser.
   *
   * Not configurable — DSH's storage facility owns the path (see `entry.js`) — so this is
   * the only way a reader can find out where their annotations actually live.
   */
  storage = {},
}) {
  /**
   * One promise chain per session.
   *
   * Every handler below reads the row, transforms it in memory, and writes the whole
   * row back. The domain serializes the WRITES, but the read happens outside that
   * chain, and the backend updates its authoritative memory only after durability —
   * so two commits landing together in one session both transform the same base and
   * the later write erases the earlier one. Measured before this existed: two
   * concurrent creates in one session stored one annotation, and the three-answer
   * concurrency cap makes that reachable in normal use. Losing such a write means
   * losing a round the reader already paid for.
   *
   * `KvTable.update` is the facility's atomic read-modify-write and would fix the
   * transform, but it rejects a missing key and this plugin creates rows lazily, so
   * the creation step needs ordering of its own. One chain per session covers both.
   *
   * @param sessionId - the session whose row is being changed.
   * @param task - the read-modify-write to run in turn.
   * @returns the task's result.
   */
  const chains = new Map()
  const serialize = (sessionId, task) => {
    const previous = chains.get(sessionId) ?? Promise.resolve()
    const run = previous.then(task, task)
    const settled = run.then(() => {}, () => {})
    chains.set(sessionId, settled)
    // Drop the entry once nothing is queued behind it, so the map cannot grow one
    // entry per session the host has ever seen.
    void settled.then(() => {
      if (chains.get(sessionId) === settled) chains.delete(sessionId)
    })
    return run
  }
  /**
   * The row for one session, creating the empty one on first use.
   *
   * @param sessionId - the session identity.
   * @returns the stored row, or a fresh empty one.
   */
  const rowFor = (sessionId) => {
    const existing = table.get(sessionId)
    if (existing !== undefined) return existing
    const header = sessions.get(sessionId)?.header
    return domain.emptyRow({
      createdAt: typeof header?.createdAt === 'number' ? header.createdAt : now(),
      ...typeof header?.cwd === 'string' ? { cwd: header.cwd } : {},
    })
  }

  /**
   * Persist a row, validating it exactly the way the facility will on the next
   * boot. `KvTable.put` does not validate, and an unparseable record makes the
   * whole domain refuse to open.
   *
   * This is also the only place tombstones are swept. Every write funnels through
   * here, so the purge needs no timer, cannot fire mid-thread, and is paid only by
   * a session that is being written anyway.
   *
   * @param sessionId - the session identity.
   * @param row - the candidate row.
   * @returns the stored row.
   */
  const store = async (sessionId, row) => {
    const validated = domain.validateRow(domain.purgeTombstones(row, { now: now() }))
    await table.put(sessionId, validated)
    return validated
  }

  /** Last time a full sweep ran, in this process. */
  let lastSweepAt = 0

  /**
   * Sweep tombstones across EVERY session, at most once per interval.
   *
   * The per-write purge only reaches the session being written, so a session that is
   * never written again — a finished conversation, or a throwaway row — would keep
   * its tombstones forever, which is not what "don't retain" means. This pass is what
   * makes the retention rule global. It runs at most hourly, in this process, so a
   * restart sweeps on the first write and normal use pays for one pass an hour rather
   * than one per write. Each changed row costs a whole-file rewrite by this backend,
   * which is why it is on an interval at all.
   *
   * A row emptied by the purge is deleted outright: it holds nothing but the session
   * fence, and `rowFor` rebuilds that from the session header if it is ever needed.
   *
   * Every row goes through `serialize`, so a sweep can never interleave with a
   * reader's edit, and this is called AFTER the caller's own write has settled so it
   * cannot queue behind itself.
   *
   * @returns nothing; failures are the caller's to ignore.
   */
  const sweepIfDue = async () => {
    // A handle without enumeration cannot be swept; the write that triggered this
    // still succeeds, and tombstones simply linger as they used to.
    if (typeof table.keys !== 'function') return
    const at = now()
    if (at - lastSweepAt < SWEEP_INTERVAL_MS) return
    lastSweepAt = at

    for (const key of [...table.keys()]) {
      await serialize(key, async () => {
        const row = table.get(key)
        if (row === undefined) return
        const purged = domain.purgeTombstones(row, { now: at })
        if (purged === row) return
        if (purged.annotations.length === 0) {
          await table.delete(key)
          return
        }
        await store(key, purged)
      })
    }
  }

  /**
   * Run the sweep without letting it affect the write that triggered it.
   *
   * A failed sweep is a missed cleanup, not a failed edit: the reader's annotation is
   * already durable by the time this runs.
   */
  const sweepInBackground = () => {
    void sweepIfDue().catch(() => {})
  }

  const findOr = (row, id) => {
    const annotation = row.annotations.find((candidate) => candidate.id === id)
    if (annotation === undefined) throw new Error(`no annotation "${id}" in this session`)
    return annotation
  }

  return {
    /**
     * Record that the browser half applied and completed a round trip.
     *
     * A served bundle proves only that the boot graph listed it; a plugin that
     * throws while applying is invisible from the Host. This endpoint is what
     * makes the difference observable.
     *
     * @param request - `{ sessionId, at }`.
     * @returns `{ ok, at }`.
     */
    async ping(request) {
      const { sessionId, at } = methods.requests.ping.parse(request)
      onPing?.({ sessionId, at })
      // `storage` rides along so the browser can show where the data lives without a
      // second request — and without pretending the plugin can choose that path.
      return typeof storage.file === 'string' && storage.file !== ''
        ? { ok: true, at, storage: storage.file }
        : { ok: true, at }
    },

    /**
     * Every annotation of one session.
     *
     * @param request - `{ sessionId }`.
     * @returns `{ annotations }`.
     */
    async list(request) {
      const { sessionId } = methods.requests.list.parse(request)
      return { annotations: rowFor(sessionId).annotations }
    },

    /**
     * Answer where a browser selection would anchor, creating nothing.
     *
     * Keeping this separate from `create` is what lets the reader be told "that
     * text cannot be located" without leaving a record behind — the degrade
     * ladder's `ambiguous` and `notfound` outcomes must not persist anything.
     *
     * @param request - `{ sessionId, fingerprint }`.
     * @returns the anchor-core resolution result.
     */
    async resolve(request) {
      const { sessionId, fingerprint } = methods.requests.resolve.parse(request)
      const session = sessions.get(sessionId)
      if (session === undefined) return { status: 'notfound', reason: 'session is not loaded on the host' }
      return resolveAnchor({ messages: resolvableMessages(session.deriveMessages()), fingerprint })
    },

    /**
     * Store one annotation, once its first round has actually completed.
     *
     * Creating the same span twice is a no-op that returns the existing record,
     * so a repeated click cannot stack a second underline.
     *
     * @param request - `{ sessionId, anchor, provider, model, createdAt }`.
     * @returns `{ annotation, existing? }`.
     */
    async create(request) {
      const { sessionId, anchor, context, contextCustom, provider, model, createdAt } = methods.requests.create.parse(request)
      if (!STORABLE_RESOLUTIONS.includes(anchor.resolution)) {
        throw new Error(`refusing to store an annotation resolved as "${anchor.resolution}"`)
      }

      const created = await serialize(sessionId, async () => {
        const row = rowFor(sessionId)
        // Idempotent for the same span. Pressing the create button twice must not
        // stack two underlines on one word — and pressing it repeatedly because
        // nothing else seemed to happen is exactly how a session ends up with
        // thirteen identical annotations and a green bar where a line belongs.
        const existing = row.annotations.find((candidate) => candidate.revokedAt === null && sameAnchor(candidate.anchor, anchor))
        if (existing !== undefined) return { annotation: existing, existing: true }

        const annotation = domain.newAnnotation({ row, anchor, context, contextCustom, createdAt, provider, model })
        const stored = await store(sessionId, domain.upsertAnnotation(row, annotation))
        return { annotation: stored.annotations.find((candidate) => candidate.id === annotation.id) }
      })
      // Only after this write has settled, so the sweep cannot queue behind itself.
      sweepInBackground()
      return created
    },

    /**
     * Retire one annotation. The row keeps the record until its retention window
     * passes, so a mistaken delete is still visible in the file for a day.
     *
     * @param request - `{ sessionId, id, revokedAt }`.
     * @returns `{ annotation }`.
     */
    async revoke(request) {
      const { sessionId, id, revokedAt } = methods.requests.revoke.parse(request)
      const revoked = await serialize(sessionId, async () => {
        const row = rowFor(sessionId)
        findOr(row, id)
        const stored = await store(sessionId, domain.updateAnnotation(row, id, { revokedAt }))
        return { annotation: stored.annotations.find((candidate) => candidate.id === id) }
      })
      sweepInBackground()
      return revoked
    },

    /**
     * Record how many rounds the reader has seen, which turns the dashed
     * underline solid.
     *
     * @param request - `{ sessionId, id, seenRounds }`.
     * @returns `{ annotation }`.
     */
    async markSeen(request) {
      const { sessionId, id, seenRounds } = methods.requests.markSeen.parse(request)
      const seen = await serialize(sessionId, async () => {
        const row = rowFor(sessionId)
        findOr(row, id)
        const stored = await store(sessionId, domain.updateAnnotation(row, id, { seenRounds }))
        return { annotation: stored.annotations.find((candidate) => candidate.id === id) }
      })
      sweepInBackground()
      return seen
    },

    /**
     * Ask one question about one anchored span, and start streaming an answer.
     *
     * Nothing is stored here. The round is committed by the job once the answer
     * completes, and a popup that is closed before then leaves no trace at all —
     * which is why this returns a job id rather than an annotation.
     *
     * @param request - `{ sessionId, id, anchor, context, question, at }`.
     * @returns `{ jobId, joined, status }`.
     */
    async ask(request) {
      const parsed = methods.requests.ask.parse(request)
      const { sessionId, question, at } = parsed
      // Normalized here rather than in the schema: every `nullable().optional()`
      // field has two absent spellings, and only one of them is `null`.
      const id = parsed.id ?? null
      const anchor = parsed.anchor ?? null
      const context = parsed.context ?? null
      const session = sessions.get(sessionId)
      if (session === undefined) throw new Error('this session is not loaded on the host')

      const row = rowFor(sessionId)
      let target = null
      if (id !== null) {
        target = findOr(row, id)
        if (target.revokedAt !== null) throw new Error(`annotation "${id}" has been deleted`)
      } else if (anchor !== null) {
        if (!STORABLE_RESOLUTIONS.includes(anchor.resolution)) {
          throw new Error(`refusing to ask about text resolved as "${anchor.resolution}"`)
        }
        // An existing annotation on this span is the target, so re-asking after a
        // reload continues the same conversation instead of starting a second one.
        target = row.annotations.find((candidate) => candidate.revokedAt === null && sameAnchor(candidate.anchor, anchor)) ?? null
      } else {
        throw new Error('a question needs either an annotation id or a resolved anchor')
      }

      const route = routeFor(session)
      if (route === null) throw new Error('this session has no model route yet, so nothing can be asked')

      // Once an annotation exists its paragraph is frozen: the prefix of round one
      // is what every later round reuses, so a differing client value must not
      // rewrite history.
      //
      // What the cap applies to depends on who chose the text. A paragraph captured from the page
      // is clamped by `contextChars`, and the clamp is *disclosed* to the model (see `buildTurns`)
      // rather than applied silently. Material the reader pasted is theirs: it is passed through
      // at the size they chose, because the composer already showed them that size and clipping
      // their own document without saying so would be the worse failure.
      const custom = parsed.contextIsCustom === true || target?.contextCustom === true
      const limit = custom ? Number.POSITIVE_INFINITY : limits.contextChars
      const raw = target?.context ?? context ?? ''
      const paragraph = clampContext(raw, limit)
      const truncated = raw.length > limit
      const effectiveAnchor = target?.anchor ?? anchor
      const history = (target?.rounds ?? []).map((round) => ({
        userText: round.userText,
        assistantText: round.assistantText,
      }))
      const turns = buildTurns({ context: paragraph, history, question, limit, truncated })

      const started = generation.start({
        sessionId,
        key: generationKeyFor(effectiveAnchor),
        // Spread rather than a default argument: an absent `maxAnswerTokens` must leave
        // `buildOptions` to its own default, not overwrite it with undefined.
        invoke: (signal) => llm.stream(llm.buildOptions({
          turns,
          route,
          sessionId: session.id,
          signal,
          ...(limits.maxAnswerTokens === undefined ? {} : { maxTokens: limits.maxAnswerTokens }),
        })),
        commit: async (text, usage) => serialize(sessionId, async () => {
          // Re-read the row INSIDE the chain: the answer took seconds, and another
          // popup may have written to this session meanwhile. Reading outside it
          // would let two commits finishing together both transform one base, and
          // the later write would erase a round that was already answered and billed.
          let current = rowFor(sessionId)
          let record = target === null
            ? undefined
            : current.annotations.find((candidate) => candidate.id === target.id)

          if (record === undefined) {
            record = domain.newAnnotation({
              row: current,
              anchor: effectiveAnchor,
              // Custom material is stored exactly as the reader sent it, so the flag and the text
              // agree for every later round and for anyone reading the file.
              context: custom ? raw : paragraph,
              contextCustom: custom,
              createdAt: at,
              provider: route.provider,
              model: route.model,
            })
            current = domain.upsertAnnotation(current, record)
          }

          const next = domain.appendRound(current, record.id, {
            userText: question,
            assistantText: text,
            provider: route.provider,
            model: route.model,
            at: now(),
            // Stored with the round it belongs to, and only when the provider
            // actually reported it: an absent field is not a zero.
            ...usage === null || usage === undefined ? {} : { usage },
          }, { markSeen: true })

          await store(sessionId, next)
          const written = next.annotations.find((candidate) => candidate.id === record.id)
          // A committed round is the most valuable write here, so it is also the best
          // moment to sweep: the reader is present and the cost is on an interval.
          sweepInBackground()
          return { annotationId: record.id, roundSeq: written.rounds.at(-1).seq }
        }),
      })

      return { ...started, annotationId: target?.id ?? null }
    },

    /**
     * Read one in-flight answer.
     *
     * @param request - `{ sessionId, jobId }`.
     * @returns the job's public state.
     */
    async poll(request) {
      const { sessionId, jobId } = methods.requests.poll.parse(request)
      const state = generation.poll({ jobId })
      if (state.sessionId !== undefined && state.sessionId !== sessionId) {
        throw new Error('this answer belongs to another session')
      }
      return state
    },

    /**
     * Stop one in-flight answer. Nothing is stored, because nothing completed.
     *
     * @param request - `{ sessionId, jobId }`.
     * @returns `{ jobId, status }`.
     */
    async abort(request) {
      const { sessionId, jobId } = methods.requests.abort.parse(request)
      const state = generation.poll({ jobId })
      if (state.sessionId !== undefined && state.sessionId !== sessionId) {
        throw new Error('this answer belongs to another session')
      }
      return generation.abort({ jobId })
    },
  }
}
