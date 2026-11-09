// Diagnostic: report the STRUCTURE of a persisted session log.
//
// The anchor's identity is `msgId` plus offsets into an assistant text block, so
// the exact field names those live under must come from a real log rather than
// from documentation prose. This prints keys and counts only — never message
// text — so it can be run against a live session without echoing a conversation.
//
// KNOWN LIMITATION, discovered by running it: a real `session.jsonl.zstd` is not
// a plain JSONL file and not a sequence of zstd frames either. Decoding it yields
// the session header record and then fails with "Unknown frame descriptor", so
// the event rows are NOT reachable this way. Message shapes were therefore taken
// from the harness source instead (`dsh-llm`'s message factories), and the plugin
// reads history through `Session.deriveMessages()` at runtime, never this file.
// Kept as a format probe: it answers "is this log plain JSONL?" cheaply.
//
// Run: node scripts/probe-session-shape.mjs [pathToJsonl]
//   defaults to $DSH_SESSION_JSONL, the current session's log.

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const path = process.argv[2] ?? process.env.DSH_SESSION_JSONL
if (path === undefined || path === '') {
  process.stderr.write('probe-session-shape: no path given and DSH_SESSION_JSONL is unset\n')
  process.exit(1)
}

const raw = readFileSync(path)
// The persisted log is zstd-compressed (`session.jsonl.zstd`): reading it as
// plain JSON lines parses almost nothing. Sniff the frame magic rather than
// trusting the extension.
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const compressed = raw.subarray(0, 4).equals(ZSTD_MAGIC)
const text = compressed ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')

const lines = text.split('\n').filter((line) => line.trim() !== '')
process.stdout.write(`log: ${path}\ncompressed: ${compressed ? 'zstd' : 'plain'}\nlines: ${lines.length}\n`)

const typeCounts = new Map()
let malformed = 0
let assistant = null

for (const line of lines) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    malformed += 1
    continue
  }
  typeCounts.set(event.type, (typeCounts.get(event.type) ?? 0) + 1)
  if (assistant === null && event.type === 'assistant/message') assistant = event
}

process.stdout.write(`unparseable lines: ${malformed}\n\nenvelope keys seen: ${[...new Set(lines.flatMap((line) => {
  try {
    return Object.keys(JSON.parse(line))
  } catch {
    return []
  }
}))].join(', ')}\n\n`)

process.stdout.write('event types:\n')
for (const [type, count] of [...typeCounts].sort((a, b) => b[1] - a[1])) {
  process.stdout.write(`  ${String(count).padStart(5)}  ${type}\n`)
}

if (assistant === null) {
  process.stdout.write('\nno assistant/message in this log\n')
  process.exit(0)
}

const describe = (label, value) => {
  if (value === null) return `${label}: null`
  if (Array.isArray(value)) return `${label}: array(${value.length})`
  return `${label}: ${typeof value}`
}

process.stdout.write('\n--- assistant/message shape ---\n')
process.stdout.write(`envelope: ${Object.keys(assistant).join(', ')}\n`)
for (const key of Object.keys(assistant)) {
  if (key === 'data') continue
  process.stdout.write(`  ${describe(key, assistant[key])}\n`)
}

const data = assistant.data
process.stdout.write(`data keys: ${Object.keys(data).join(', ')}\n`)
for (const key of Object.keys(data)) {
  if (key === 'message' || key === 'content') continue
  process.stdout.write(`  ${describe(key, data[key])}\n`)
}

const message = data.message ?? data
process.stdout.write(`message keys: ${Object.keys(message).join(', ')}\n`)
for (const key of Object.keys(message)) {
  if (key === 'content') continue
  const value = message[key]
  process.stdout.write(`  ${describe(key, value)}${typeof value === 'string' && key !== 'id' ? ` (len ${value.length})` : ''}${typeof value === 'string' && key === 'id' ? ` = ${value}` : ''}\n`)
}
if (message.source !== undefined && message.source !== null) {
  process.stdout.write(`source keys: ${Object.keys(message.source).join(', ')}\n`)
  for (const key of Object.keys(message.source)) {
    const value = message.source[key]
    process.stdout.write(`  source.${describe(key, value)}${typeof value === 'string' ? ` = ${value}` : ''}\n`)
  }
}

process.stdout.write('content blocks:\n')
for (const [index, block] of (message.content ?? []).entries()) {
  const textLength = typeof block.text === 'string' ? block.text.length : undefined
  process.stdout.write(`  [${index}] type=${block.type} keys=${Object.keys(block).join(',')}${textLength === undefined ? '' : ` textLen=${textLength}`}\n`)
}
