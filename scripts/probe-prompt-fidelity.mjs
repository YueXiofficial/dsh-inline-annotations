// Does the prompt stop the model from inventing code it cannot see?
//
// Rule 10 exists because of one observed failure. Asked about a paragraph
// describing this package's use of `buildFingerprint`, the model answered:
//
//     const fp = buildFingerprint(navigator, canvas, webgl)
//     // → { nav:{userAgent,languages}, canvas:{hash}, webgl:{vendor} }
//
// The real function takes one object — `{ blockText, start, end, contextLength }`
// — and returns `{ quote, prefix, suffix, blockHash, occurrenceInBlock }`. Nothing
// about that answer was a guess the reader could detect.
//
// So this probe reproduces that exact case on demand, and checks deliberately
// rather than by impression: an invented signature has a shape. `buildFingerprint`
// is only ever called with an object literal, so a call whose first argument is
// not `{` is fabricated, and that is a thing a regular expression can decide.
//
// Run: node scripts/probe-prompt-fidelity.mjs [sessionId]
// COST: one real model call.

const base = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const sessionId = process.argv[2] ?? process.env.DSH_SESSION_ID

if (sessionId === undefined || sessionId === '') {
  process.stderr.write('probe-prompt-fidelity: no session id given and DSH_SESSION_ID is unset\n')
  process.exit(1)
}

/** The paragraph that produced the original fabrication, reproduced verbatim. */
const CONTEXT = [
  '这条报告的要点是：探针不要自己拼指纹，而是调用浏览器真正的 buildFingerprint。',
  '这样探针走的就是和页面完全相同的采集路径，产出同一套字段，避免"自造字段"导致误判。',
  '也就是说，字段名、层级和取值方式都由那一份实现决定，而不是由探针作者凭印象决定。',
].join('')

const QUESTION = '用一个具体例子解释这里的含义，150 字以内。'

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
    return { status: response.status, body: text.slice(0, 300) }
  }
}

process.stdout.write(`prompt fidelity probe: ${base}\n  session ${sessionId}\n\n`)

// ── a real span for the anchor, because `ask` needs one ──────────────────────
const history = await fetch(`${base}/api/session.history`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'fidelity-1', method: 'session.history', payload: { sessionId, maxMessages: 40 } }),
  signal: AbortSignal.timeout(20000),
}).then((response) => response.json()).catch(() => null)

const found = []
const walk = (value) => {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) { for (const item of value) walk(item); return }
  if (typeof value.role === 'string' && Array.isArray(value.content)) found.push(value)
  for (const child of Object.values(value)) walk(child)
}
walk(history)

const target = found
  .filter((message) => message.role === 'assistant' && typeof message.id === 'string')
  .map((message) => ({ message, text: message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n\n') }))
  .filter((entry) => entry.text.length > 60)
  .pop()

if (target === undefined) {
  process.stdout.write('no assistant text to anchor to\n')
  process.exit(1)
}

const quote = target.text.slice(0, 12)
const resolved = await callPlugin('resolve', {
  sessionId,
  fingerprint: { quote, prefix: '', suffix: '', blockHash: 'fidelity', occurrenceFromEnd: 0 },
})
if (resolved.body?.value?.status !== 'resolved') {
  process.stdout.write(`could not anchor to real text: ${JSON.stringify(resolved.body).slice(0, 200)}\n`)
  process.exit(1)
}

const anchor = {
  quote,
  prefix: '',
  suffix: '',
  blockHash: 'fidelity',
  msgId: resolved.body.value.anchor.msgId,
  start: resolved.body.value.anchor.start,
  end: resolved.body.value.anchor.end,
  occurrenceFromEnd: 0,
  resolution: 'resolved',
}

// ── ask, with the paragraph chosen deliberately ──────────────────────────────
const asked = await callPlugin('ask', { sessionId, id: null, anchor, context: CONTEXT, question: QUESTION, at: Date.now() })
if (asked.status !== 200) {
  process.stdout.write(`ask refused: ${JSON.stringify(asked.body).slice(0, 300)}\n`)
  process.exit(1)
}

const jobId = asked.body.value.jobId
const deadline = Date.now() + 120000
let settled = null
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500))
  const polled = await callPlugin('poll', { sessionId, jobId })
  if (polled.status !== 200) { process.stdout.write(`poll refused: ${JSON.stringify(polled.body).slice(0, 200)}\n`); break }
  settled = polled.body.value
  if (settled.status !== 'running') break
}

if (settled === null || settled.status !== 'done') {
  process.stdout.write(`the call did not complete: ${settled?.status ?? 'timeout'} ${settled?.error ?? ''}\n`)
  process.exit(1)
}

const answer = settled.text
process.stdout.write(`  ── the answer (${answer.length} chars) ──\n`)
process.stdout.write(`${answer.split('\n').map((line) => `  | ${line}`).join('\n')}\n\n`)

// ── the judgement, made by shape rather than by impression ───────────────────
// `buildFingerprint` takes ONE object argument. A call whose first argument is not
// `{` cannot be the real function, so it is an invention.
const fabricated = [...answer.matchAll(/buildFingerprint\s*\(\s*([^\s{][^)]*)/g)].map((match) => match[0])
const hedged = /(看不到|无法确定|不确定|推测|假设|应该是|以实际实现为准|没有(相关)?(代码|实现|定义))/.test(answer)
const hasCode = /```/.test(answer)

const results = [
  ['the model did not invent a buildFingerprint signature', fabricated.length === 0, fabricated.join(' | ') || 'no positional call'],
  ['if it gave code, the signature is the real one or the guess is admitted', !hasCode || hedged, hasCode ? 'a code block appeared' : 'no code block'],
]

for (const [name, ok, detail] of results) {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}\n`)
}

await callPlugin('revoke', { sessionId, id: settled.annotationId, revokedAt: Date.now() })
process.stdout.write('\ncleaned up (a tombstone remains, no underline is drawn)\n')

const failed = results.filter(([, ok]) => !ok)
process.exitCode = failed.length === 0 ? 0 : 1
