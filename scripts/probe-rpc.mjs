// Read-only probe of the live RPC surface.
//
// Once the Host route is registered, every endpoint is reachable from Node as
// well as from the page — the fence accepts a loopback Host header and an absent
// Origin, which is exactly what a same-machine fetch sends. That makes it
// possible to verify the anchor pipeline against REAL session content without
// touching the browser.
//
// Every call here is read-only by construction: `list` and `resolve` are the two
// endpoints that create nothing.
//
// Run: node scripts/probe-rpc.mjs [sessionId] [quote|fingerprintJson...]
//
// An argument that starts with `{` is used as a complete fingerprint, which is how
// a realistic context can be supplied and the uniqueness rule exercised.

const base = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const sessionId = process.argv[2] ?? process.env.DSH_SESSION_ID
const given = process.argv.slice(3)

if (sessionId === undefined || sessionId === '') {
  process.stderr.write('probe-rpc: no session id given and DSH_SESSION_ID is unset\n')
  process.exit(1)
}

/** Turn one argument into a fingerprint. */
const toFingerprint = (argument) => {
  if (argument.startsWith('{')) {
    const parsed = JSON.parse(argument)
    return { prefix: '', suffix: '', blockHash: '', occurrenceFromEnd: 0, ...parsed }
  }
  return { quote: argument, prefix: '', suffix: '', blockHash: '', occurrenceFromEnd: 0 }
}

/**
 * One RPC call against the plugin's route.
 *
 * @param method - the contract method name.
 * @param payload - the request payload.
 * @returns `{ status, body }`.
 */
async function call(method, payload) {
  const response = await fetch(`${base}/inline-annotations/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, payload }),
    signal: AbortSignal.timeout(10000),
  })
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  return { status: response.status, body }
}

process.stdout.write(`probe: ${base}  session ${sessionId}\n\n`)

const listed = await call('list', { sessionId })
process.stdout.write(`list    -> ${listed.status} ${JSON.stringify(listed.body)}\n\n`)

// Empty context is deliberate for the bare-quote form: it isolates the part under
// test — the markdown-source mapping — from the context scoring the page supplies.
const candidates = given.length > 0
  ? given.map(toFingerprint)
  : ['锚点稳定性', '宁可不画，也不画错', '正文批注', '锚点', 'session.jsonl'].map(toFingerprint)

for (const fingerprint of candidates) {
  const resolved = await call('resolve', { sessionId, fingerprint })
  const value = resolved.body?.value
  const summary = value === undefined
    ? `error ${JSON.stringify(resolved.body?.error)}`
    : `${value.status}${value.reason === undefined ? '' : ` (${value.reason})`}${value.anchor === undefined ? '' : ` msgId=${String(value.anchor.msgId).slice(0, 8)} ${value.anchor.start}-${value.anchor.end} quote=${JSON.stringify(value.anchor.quote).slice(0, 24)} ctx=${JSON.stringify(value.anchor.contextMatched)}`}`
  process.stdout.write(`resolve ${JSON.stringify(fingerprint.quote).slice(0, 22).padEnd(24)} -> ${resolved.status} ${summary}\n`)
}
