// The independent model call behind one popup.
//
// Three facts here were read out of the harness rather than assumed, and each
// one changes the code:
//
//   * `GenerateOptions.purpose` is a CLOSED union — `'compaction' | 'session-title'`.
//     A hand-built call that sets it to anything else is a type error, and this
//     plugin's call is not either of those, so `purpose` stays absent.
//   * Route selection comes from the session's own `request/header` fold
//     (`session.requestHeader().config`), which is an `LlmCallConfig` whose fields
//     map 1:1 onto `GenerateOptions`. Only provider/model/reasoningEffort are
//     carried over: `maxTokens` is replaced by this plugin's own cap, and `stop`
//     is dropped because the loop's stop sequences are conversation-specific and
//     would silently truncate an explanation.
//   * A `Message` is not a plain object. It carries a minted identity and a typed
//     source, so assistant turns must be built by `createAssistantMessage` with
//     the real provider/model, and user turns by `createUserMessage` with a
//     `plugin` source — the merge-extensible source kind the harness documents
//     for exactly this case.
//
// The system prompt is deliberately this plugin's own small one rather than the
// session's: the session's system prompt is the coding-agent prompt (large, and
// priced on every round), and an explanation does not need it.

/** Source identity stamped on every message this plugin contributes. */
export const PLUGIN_ID = 'dsh-inline-annotations'

/**
 * Output ceiling for one round.
 *
 * A bound, not a target: the prompt asks for 100–400 characters, and this leaves
 * room for the reasoning tokens some routes bill inside the same budget. It is
 * also the per-round cost ceiling, which is why it is this plugin's number and
 * not the session's.
 */
export const MAX_ANSWER_TOKENS = 2000

/**
 * Pick the provider route for the popup's call.
 *
 * @param input - `{ header, fallback }`.
 * @param input.header - `session.requestHeader()`, or undefined before the first snapshot.
 * @param input.fallback - `ctx.agentDefaultModel.currentSelection()`, or undefined when unmounted.
 * @returns `{ provider, model, reasoningEffort? }`, or null when neither source yields a route.
 */
export function resolveRoute({ header, fallback } = {}) {
  const candidates = [header?.config, fallback]
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object') continue
    const { provider, model } = candidate
    if (typeof provider !== 'string' || provider === '') continue
    if (typeof model !== 'string' || model === '') continue
    const route = { provider, model }
    const { reasoningEffort } = candidate
    if (typeof reasoningEffort === 'string' && reasoningEffort !== '') route.reasoningEffort = reasoningEffort
    return route
  }
  return null
}

/**
 * Build the message and system-prompt parts of one call.
 *
 * @param deps - the harness's message constructors.
 * @returns `{ buildOptions }`.
 */
export function createLlmCall({ createUserMessage, createAssistantMessage }) {
  if (typeof createUserMessage !== 'function' || typeof createAssistantMessage !== 'function') {
    throw new Error('dsh-inline-annotations: the llm message constructors are required')
  }

  /**
   * Convert assembled turns into a provider request.
   *
   * The `system` turn becomes `GenerateOptions.system` (the adapters' system
   * slot) rather than a message, matching how the harness builds requests.
   *
   * @param input - `{ turns, route, sessionId, signal, maxTokens }`.
   * @returns the `GenerateOptions` for one call.
   */
  const buildOptions = ({ turns, route, sessionId, signal, maxTokens = MAX_ANSWER_TOKENS }) => {
    if (route === null || route === undefined) {
      const error = new Error('this session has no model route yet, so the popup cannot call one')
      error.code = 'NO_ROUTE'
      throw error
    }

    let system
    const messages = []
    for (const turn of turns) {
      if (turn.role === 'system') {
        system = turn.text
        continue
      }
      const content = [{ type: 'text', text: turn.text }]
      messages.push(turn.role === 'assistant'
        ? createAssistantMessage({ content, source: { provider: route.provider, model: route.model } })
        : createUserMessage({ content, source: { kind: 'plugin', plugin: PLUGIN_ID } }))
    }

    return {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
      messages,
      ...system === undefined ? {} : { system },
      maxTokens,
      sessionId,
      signal,
    }
  }

  return { buildOptions }
}

/**
 * Turn one stream's terminal `finish` reason into an outcome this plugin stores.
 *
 * `LlmRuntime.stream()` normalizes adapter failures into a terminal `error` or
 * `aborted` finish, so the finish chunk is authoritative and the loop's own
 * translation is reused rather than reinvented.
 *
 * @param reason - a `FinishReason` from the terminal chunk.
 * @returns `{ ok: true, truncated }` or `{ ok: false, aborted, message }`.
 */
export function readFinish(reason) {
  const kind = reason?.kind
  switch (kind) {
    case 'stop':
      return { ok: true, truncated: false }
    case 'max-tokens':
      // A complete short answer and a cut-off one are not the same thing, so the
      // cap is reported rather than silently stored as if the model had finished.
      return { ok: true, truncated: true }
    case 'aborted':
      return { ok: false, aborted: true, message: 'the model call was aborted' }
    case 'error':
      return { ok: false, aborted: false, message: String(reason?.failure?.message ?? 'the model call failed') }
    case 'tool-calls':
      return { ok: false, aborted: false, message: 'the model tried to call a tool in a call that offers none' }
    case undefined:
      return { ok: false, aborted: false, message: 'the model stream ended without a finish reason' }
    default:
      return { ok: false, aborted: false, message: `unsupported finish reason "${String(kind)}"` }
  }
}

/**
 * Read one `usage` stream chunk into the counts worth showing.
 *
 * The provider reports DISJOINT counts: `inputTokens` already has cache reads
 * subtracted out, and `cacheReadTokens` is that subtracted share. Keeping them apart
 * is what lets the popup show the prefix-cache reuse as its own number instead of
 * folding it into the prompt size.
 *
 * Every field is validated rather than trusted. A malformed count is dropped instead
 * of rendered, and a chunk that cannot yield a prompt and a completion count returns
 * null — the popup then shows nothing, which is honest, where a zero would claim the
 * call was free.
 *
 * @param raw - the chunk's `usage` value.
 * @returns `{ inputTokens, outputTokens, cacheReadTokens?, reasoningTokens? }` or null.
 */
export function readUsage(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const count = (value) => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null)

  const inputTokens = count(raw.inputTokens)
  const outputTokens = count(raw.outputTokens)
  if (inputTokens === null || outputTokens === null) return null

  const usage = { inputTokens, outputTokens }
  // Present only when the provider reported them: absence and zero mean different
  // things, and that difference is what the reader is looking for.
  const cacheReadTokens = count(raw.cacheReadTokens)
  if (cacheReadTokens !== null) usage.cacheReadTokens = cacheReadTokens
  const reasoningTokens = count(raw.reasoningTokens)
  if (reasoningTokens !== null) usage.reasoningTokens = reasoningTokens
  return usage
}
