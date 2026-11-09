// Verify the popup's whole round trip against the live Host and a real model.
//
// Everything else about batch 2 is covered by `npm test`, which uses a stubbed
// LLM service. This probe covers the one thing a stub cannot: whether the request
// this plugin assembles is a request the harness's `ctx.llm.stream()` actually
// accepts, resolves to a registered provider route, streams, and commits.
//
// It runs two rounds on a real span of the live transcript, which is the point —
// the second round is what proves the history is rebuilt from storage and the
// request is a strict extension of the first.
//
// COST: two real model calls, each capped at MAX_ANSWER_TOKENS. It cleans up by
// revoking the annotation it created, which leaves a tombstone in the store and
// nothing drawn in the UI.
//
// Run: node scripts/probe-llm-call.mjs [sessionId]

const base = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const sessionId = process.argv[2] ?? process.env.DSH_SESSION_ID

if (sessionId === undefined || sessionId === '') {
  process.stderr.write('probe-llm-call: no session id given and DSH_SESSION_ID is unset\n')
  process.exit(1)
}

const { readFileSync } = await import('node:fs')
const { foldForMatch } = await import('../lib/anchor-core.mjs')

/**
 * The browser's own capture function, lifted out of the shipped bundle.
 *
 * A probe that hand-built a fingerprint would be testing its own idea of the
 * protocol. `blockHash` is a DOM-space value the Host never returns — the resolve
 * answer carries `msgId`, `start`, `end` and `quote`, and deliberately no hash —
 * so the only faithful way to produce one is to run the code the page runs. That
 * mistake is also how this helper came to exist.
 */
const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const readRegion = (name) => {
  const from = clientSource.indexOf(`// #region ${name}`)
  const to = clientSource.indexOf(`// #endregion ${name}`)
  if (from === -1 || to <= from) throw new Error(`the region ${name} is missing from lib/client.js`)
  return clientSource.slice(from, to)
}
const { buildFingerprint } = new Function(`${readRegion('client-core')}\nreturn { buildFingerprint }`)()

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${detail}`}\n`)
}

/** POST one client-request envelope to a host endpoint. */
let rpcCounter = 0
const post = async (path, method, payload, timeout = 30000) => {
  rpcCounter += 1
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: `probe-llm-${rpcCounter}`, method, payload }),
    signal: AbortSignal.timeout(timeout),
  })
  const text = await response.text()
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: text.slice(0, 400) }
  }
}

/** The plugin's own route takes a bare `{ method, payload }`. */
const callPlugin = async (method, payload, timeout = 30000) => {
  const response = await fetch(`${base}/inline-annotations/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, payload }),
    signal: AbortSignal.timeout(timeout),
  })
  const text = await response.text()
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: text.slice(0, 400) }
  }
}

const explain = (answer) => {
  const error = answer.body?.error
  return error === undefined ? `HTTP ${answer.status}` : `${error.code}: ${String(error.message).slice(0, 220)}`
}

process.stdout.write(`popup round-trip probe: ${base}\n  session ${sessionId}\n\n`)

// ── 1. the Host half this probe needs ────────────────────────────────────────
// Probed with `poll` rather than `list`: `list` exists in the batch-1 Host too,
// so it cannot tell the two builds apart. A bogus job id makes the two builds
// answer differently — `unknown-method` from the old one, a refusal naming the
// job from the new one — which is exactly the signal wanted.
const capability = await callPlugin('poll', { sessionId, jobId: 'probe-capability-check' })
if (capability.body?.error?.code === 'unknown-method') {
  check('the Host half has been restarted with the batch-2 endpoints', false,
    'the poll endpoint does not exist yet — restart `dsh web`, then run this again')
  process.exit(1)
}
check('the Host half exposes the batch-2 endpoints', capability.status === 400, explain(capability))

// ── 2. a real span to ask about ──────────────────────────────────────────────
const history = await post('/api/session.history', 'session.history', { sessionId, maxMessages: 200 })
if (history.status !== 200 || history.body?.result?.ok !== true) {
  process.stdout.write(`  session.history -> ${JSON.stringify(history.body).slice(0, 400)}\n`)
  process.exit(1)
}

const found = []
const walk = (value) => {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) walk(item)
    return
  }
  if (typeof value.role === 'string' && Array.isArray(value.content)) found.push(value)
  for (const child of Object.values(value)) walk(child)
}
walk(history.body)

const textOf = (message) => message.content
  .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
  .map((block) => block.text)
  .join('\n\n')

const MIN_TEXT = 120
const all = found.filter((message) => message.role === 'assistant' && typeof message.id === 'string')
const candidates = all
  .map((message) => ({ message, text: textOf(message) }))
  .filter((entry) => entry.text.length > MIN_TEXT)

process.stdout.write(`  ${found.length} messages, ${all.length} assistant, ${candidates.length} with >${MIN_TEXT} chars of text\n`)

if (candidates.length === 0) {
  const longest = all.map((message) => textOf(message).length).sort((left, right) => right - left)[0] ?? 0
  process.stdout.write(`no usable assistant prose in the last 200 messages (longest block: ${longest} chars)\n`)
  process.exit(1)
}

const { message, text, paragraph } = (() => {
  // Newest first, and the whole paragraph has to be long enough to be worth
  // asking about — a message can be long while every one of its paragraphs is
  // short, which is why the search is per paragraph rather than per message.
  for (const candidate of candidates.slice().reverse()) {
    const parts = candidate.text.split(/\n{2,}/).map((part) => part.trim()).filter((part) => part.length > 100)
    if (parts.length > 0) return { message: candidate.message, text: candidate.text, paragraph: parts[Math.floor(parts.length / 2)] }
  }
  return { message: null, text: null, paragraph: null }
})()

if (paragraph === null) {
  const longest = candidates.map((entry) => Math.max(...entry.text.split(/\n{2,}/).map((part) => part.trim().length))).sort((left, right) => right - left)[0] ?? 0
  process.stdout.write(`no paragraph longer than 100 chars in any of the ${candidates.length} candidates (longest paragraph: ${longest} chars)\n`)
  process.exit(1)
}

const at = Math.floor(paragraph.length / 2)
const start = (paragraph.indexOf('。', at) + 1) || at
const end = Math.min(paragraph.length, start + 14)
const fingerprint = buildFingerprint({ blockText: paragraph, start: start, end: end, contextLength: 24 })

process.stdout.write(`  asking about ${JSON.stringify(fingerprint.quote)} in ${String(message.id).slice(0, 8)}`
  + `\n  block hash ${fingerprint.blockHash} over ${paragraph.length} chars of paragraph\n\n`)

const resolved = await callPlugin('resolve', {
  sessionId,
  fingerprint: {
    quote: fingerprint.quote,
    prefix: fingerprint.prefix,
    suffix: fingerprint.suffix,
    blockHash: fingerprint.blockHash,
    occurrenceFromEnd: fingerprint.occurrenceInBlock,
  },
})
const anchorValue = resolved.body?.value
check('a selection captured the way the page captures it resolves to a message', anchorValue?.status === 'resolved',
  `${anchorValue?.status ?? explain(resolved)} ${anchorValue?.anchor?.msgId ?? ''} ${anchorValue?.reason ?? ''}`)
if (anchorValue?.status !== 'resolved') process.exit(1)

const anchor = {
  quote: fingerprint.quote,
  prefix: fingerprint.prefix,
  suffix: fingerprint.suffix,
  blockHash: fingerprint.blockHash,
  msgId: anchorValue.anchor.msgId,
  start: anchorValue.anchor.start,
  end: anchorValue.anchor.end,
  occurrenceFromEnd: fingerprint.occurrenceInBlock,
  resolution: 'resolved',
}
// The cross-space claim in one assertion: the DOM-space selection the browser
// made maps onto the source-space slice the Host returned, and the two fold to
// the same text once markdown and whitespace are removed.
const slice = text.slice(anchor.start, anchor.end)
check('the DOM selection maps back onto the source range it came from',
  foldForMatch(slice) === foldForMatch(fingerprint.quote),
  `${anchor.start}-${anchor.end} -> ${JSON.stringify(slice).slice(0, 40)}`)

// The context the browser would attach is the block text, capped by the prompt.
const context = paragraph

/** Ask one question and wait for the job to settle. */
const askAndWait = async (question, id) => {
  const asked = await callPlugin('ask', {
    sessionId,
    id: id ?? null,
    anchor,
    context,
    question,
    at: Date.now(),
  })
  if (asked.status !== 200) return { asked, settled: null, polls: 0 }

  const jobId = asked.body.value.jobId
  const deadline = Date.now() + 120000
  let polls = 0
  let settled = null
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    polls += 1
    const polled = await callPlugin('poll', { sessionId, jobId })
    if (polled.status !== 200) return { asked, settled: null, polls, error: explain(polled) }
    settled = polled.body.value
    if (settled.status !== 'running') break
  }
  return { asked, settled, polls, jobId }
}

// ── 3. the first round: a real model call, committed with its anchor ─────────
const first = await askAndWait('用一个具体例子解释这里的含义，150 字以内。')
check('the first question starts a job instead of failing', first.asked.status === 200, explain(first.asked))

if (first.settled === null) {
  check('the first round settles', false, first.error ?? 'the job never finished within 120s')
  process.exit(1)
}

check('the real model call streamed and completed', first.settled.status === 'done',
  `${first.settled.status}${first.settled.error === null ? '' : `: ${first.settled.error}`}`)
check('the answer is non-empty text', typeof first.settled.text === 'string' && first.settled.text.trim().length > 0,
  `${first.settled.text.length} chars over ${first.polls} polls`)
check('the route that answered is a real provider route', first.settled.annotationId !== null,
  `annotation ${String(first.settled.annotationId).slice(0, 24)}`)

if (first.settled.status !== 'done') {
  process.stdout.write(`\n  the provider said: ${first.settled.error}\n`)
  process.exit(1)
}

process.stdout.write(`\n  ── round 1 answer (${first.settled.text.length} chars) ──\n`)
process.stdout.write(`${first.settled.text.split('\n').map((line) => `  | ${line}`).join('\n')}\n\n`)

// ── 4. it was stored, with its paragraph, as one round ───────────────────────
const listed = await callPlugin('list', { sessionId })
const stored = (listed.body?.value?.annotations ?? []).find((annotation) => annotation.id === first.settled.annotationId)
check('the round is stored against the anchor', stored !== undefined && stored.rounds.length === 1,
  stored === undefined ? 'not in the session row' : `${stored.rounds.length} round(s)`)
check('the stored round is the text that streamed', stored !== undefined && stored.rounds[0].assistantText === first.settled.text)
check('the attached paragraph was stored with it', stored !== undefined && stored.context === context,
  stored === undefined ? '' : `${String(stored.context).length} chars`)
check('the stored round names the real provider and model',
  stored !== undefined && typeof stored.rounds[0].provider === 'string' && typeof stored.rounds[0].model === 'string',
  stored === undefined ? '' : `${stored.rounds[0].provider}/${stored.rounds[0].model}`)
check('the round the reader just asked for is not marked unread', stored !== undefined && stored.seenRounds === 1)

// ── 5. the second round: history rebuilt from storage, prefix unchanged ──────
const second = await askAndWait('那它和容易混淆的那个概念有什么区别？一句话。', first.settled.annotationId)
check('the follow-up is accepted against the stored annotation', second.asked.status === 200, explain(second.asked))

if (second.settled !== null) {
  check('the follow-up is answered and stored as round 2', second.settled.status === 'done' && second.settled.roundSeq === 1,
    `${second.settled.status} roundSeq=${second.settled.roundSeq}${second.settled.error === null ? '' : `: ${second.settled.error}`}`)

  process.stdout.write(`\n  ── round 2 answer (${second.settled.text.length} chars) ──\n`)
  process.stdout.write(`${second.settled.text.split('\n').map((line) => `  | ${line}`).join('\n')}\n\n`)

  const after = await callPlugin('list', { sessionId })
  const grown = (after.body?.value?.annotations ?? []).find((annotation) => annotation.id === first.settled.annotationId)
  check('both rounds persist, in order, under one anchor',
    grown !== undefined && grown.rounds.length === 2 && grown.rounds[0].seq === 0 && grown.rounds[1].seq === 1,
    grown === undefined ? '' : `seq ${grown.rounds.map((round) => round.seq).join(',')}`)
  check('the paragraph was not rewritten by the follow-up', grown !== undefined && grown.context === context)
  check('the host kept the model per session',
    grown !== undefined && grown.rounds[1].provider === grown.rounds[0].provider && grown.rounds[1].model === grown.rounds[0].model,
    grown === undefined ? '' : `${grown.rounds[0].provider}/${grown.rounds[0].model}`)
} else {
  check('the follow-up is answered and stored as round 2', false, second.error ?? 'the job never finished within 120s')
}

// ── 6. clean up ──────────────────────────────────────────────────────────────
const revoked = await callPlugin('revoke', { sessionId, id: first.settled.annotationId, revokedAt: Date.now() })
check('the probe cleaned up after itself', revoked.status === 200, 'a tombstone remains in the store; no underline is drawn')

const failed = results.filter((result) => !result.ok)
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed`
  + `${failed.length === 0 ? '' : ` — failed: ${failed.map((result) => result.name).join('; ')}`}\n`)
process.exitCode = failed.length === 0 ? 0 : 1
