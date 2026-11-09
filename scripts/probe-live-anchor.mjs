// Verify the whole anchor path against live session content.
//
// The browser cannot be driven from here, but it does not have to be: the page's
// two jobs are to read a DOM selection into a fingerprint and to draw rectangles.
// Everything between those — markdown→source folding, message identity, source
// offsets — can be checked against the real session through two read-only calls:
//
//   1. `POST /api/session.history` returns the transcript the page is rendering;
//   2. `POST /inline-annotations/rpc {method:'resolve'}` is the plugin's own path.
//
// The check is then the same invariant the unit tests assert, but on real data:
// the source slice the Host points at must fold to the quote the fingerprint
// carried. A pass means an anchor created from a real message lands on the right
// characters of that message.
//
// Run: node scripts/probe-live-anchor.mjs [sessionId] [samples]

const base = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const sessionId = process.argv[2] ?? process.env.DSH_SESSION_ID
const samples = Number(process.argv[3] ?? 5)

if (sessionId === undefined || sessionId === '') {
  process.stderr.write('probe-live-anchor: no session id given and DSH_SESSION_ID is unset\n')
  process.exit(1)
}

const { foldForMatch } = await import('../lib/anchor-core.mjs')

/** POST one client-request envelope to a host endpoint and return the parsed body. */
let rpcCounter = 0
const post = async (path, method, payload) => {
  rpcCounter += 1
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: `probe-${rpcCounter}`, method, payload }),
    signal: AbortSignal.timeout(20000),
  })
  const text = await response.text()
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: text.slice(0, 400) }
  }
}

/** The plugin's own route takes a bare `{ method, payload }`, not the envelope. */
const callPlugin = async (method, payload) => {
  const response = await fetch(`${base}/inline-annotations/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, payload }),
    signal: AbortSignal.timeout(20000),
  })
  const text = await response.text()
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: text.slice(0, 400) }
  }
}

process.stdout.write(`live anchor probe: ${base}  session ${sessionId}\n\n`)

// ── 1. the transcript ───────────────────────────────────────────────────────
const history = await post('/api/session.history', 'session.history', { sessionId, maxMessages: 40 })
process.stdout.write(`session.history -> ${history.status}\n`)
if (history.status !== 200 || history.body?.result?.ok !== true) {
  process.stdout.write(`  ${JSON.stringify(history.body).slice(0, 600)}\n`)
  process.exit(1)
}

// The envelope's exact shape is not documented here, so find the messages by
// walking for anything that looks like one rather than assuming a path.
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

const assistants = found.filter((message) => message.role === 'assistant' && typeof message.id === 'string')
process.stdout.write(`  messages found: ${found.length} (assistant with id: ${assistants.length})\n\n`)

const textOf = (message) => message.content
  .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
  .map((block) => block.text)
  .join('\n\n')

// ── 2. anchors, against the real source ────────────────────────────────────
const withText = assistants.map((message) => ({ message, text: textOf(message) })).filter((entry) => entry.text.length > 120)
process.stdout.write(`assistant messages with usable text: ${withText.length}\n\n`)

if (withText.length === 0) {
  process.stdout.write('nothing to anchor against; the transcript had no long assistant text blocks\n')
  process.exit(0)
}

let checked = 0
let resolved = 0
let roundTripped = 0

for (const { message, text } of withText.slice(-samples)) {
  // A quote from the middle of the block, with real context from either side —
  // exactly what the page would capture.
  const middle = Math.floor(text.length / 2)
  const start = text.indexOf('。', middle) + 1 || middle
  const end = Math.min(text.length, start + 12)
  const quote = text.slice(start, end)
  if (quote.trim() === '') continue

  const fingerprint = {
    quote,
    prefix: text.slice(Math.max(0, start - 24), start),
    suffix: text.slice(end, Math.min(text.length, end + 24)),
    blockHash: '',
    occurrenceFromEnd: 0,
  }

  const answer = await callPlugin('resolve', { sessionId, fingerprint })
  const value = answer.body?.value
  checked += 1

  if (value?.status !== 'resolved') {
    process.stdout.write(`  ${String(message.id).slice(0, 8)}  ${value?.status ?? answer.status} ${value?.reason ?? ''}\n`)
    continue
  }
  resolved += 1

  const sameMessage = value.anchor.msgId === message.id
  const slice = text.slice(value.anchor.start, value.anchor.end)
  const matches = foldForMatch(slice) === foldForMatch(quote)
  if (sameMessage && matches) roundTripped += 1

  process.stdout.write(
    `  ${String(message.id).slice(0, 8)}  resolved  msgId ${sameMessage ? 'matches' : `MISMATCH (${String(value.anchor.msgId).slice(0, 8)})`}`
    + `  ${value.anchor.start}-${value.anchor.end}  slice ${matches ? 'folds to the quote' : `MISMATCH ${JSON.stringify(slice).slice(0, 40)}`}`
    + `  ctx ${JSON.stringify(value.anchor.contextMatched)}\n`,
  )
}

process.stdout.write(`\nchecked ${checked}  resolved ${resolved}  correct message and span ${roundTripped}\n`)
process.exit(resolved === checked && roundTripped === resolved ? 0 : 1)
