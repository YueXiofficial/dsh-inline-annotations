// Write-path probe: does the storage domain actually persist?
//
// `tests/host-entry.test.mjs` drives every endpoint against a fake table, so it
// proves the row algebra but never touches the real backend. This script closes
// that gap by exercising create → list → revoke → list over the live route.
//
// It deliberately uses a THROWAWAY session id, not a real one: the row it writes
// is keyed to a session that does not exist, so the browser never shows it and no
// real conversation is touched. The row is revoked at the end, which by design
// leaves a tombstone rather than deleting — the medium stays auditable, which is
// also why this probe is visible in the storage file afterwards.
//
// Run: node scripts/probe-store.mjs

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const base = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const sessionId = `probe-${Date.now().toString(36)}`
const domainFile = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'inline_annotations.json')

/** Call the plugin's route. */
const call = async (method, payload) => {
  const response = await fetch(`${base}/inline-annotations/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, payload }),
    signal: AbortSignal.timeout(20000),
  })
  const text = await response.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    body = { ok: false, error: { code: 'not-json', message: text.slice(0, 200) } }
  }
  return { status: response.status, body }
}

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  —  ${detail}`}\n`)
}

process.stdout.write(`store probe: ${base}  throwaway session ${sessionId}\n\n`)

const before = await call('list', { sessionId })
check('list on a session with no row answers empty', before.status === 200 && Array.isArray(before.body?.value?.annotations) && before.body.value.annotations.length === 0)

const created = await call('create', {
  sessionId,
  anchor: {
    quote: 'probe',
    prefix: '',
    suffix: '',
    blockHash: 'probe0000',
    msgId: null,
    start: null,
    end: null,
    occurrenceFromEnd: null,
    resolution: 'degraded',
  },
  provider: 'probe',
  model: 'probe',
  createdAt: Date.now(),
})
const annotation = created.body?.value?.annotation
check('create stores an annotation', created.status === 200 && typeof annotation?.id === 'string', annotation?.id)

const listed = await call('list', { sessionId })
const stored = listed.body?.value?.annotations ?? []
check('list returns exactly what was stored', stored.length === 1 && stored[0].id === annotation.id)
check('the stored row is fenced to the session header', stored[0]?.rounds?.length === 0 && stored[0]?.revokedAt === null)

const revoked = await call('revoke', { sessionId, id: annotation.id, revokedAt: Date.now() })
check('revoke marks the record', revoked.status === 200 && typeof revoked.body?.value?.annotation?.revokedAt === 'number')

const after = await call('list', { sessionId })
check('revocation is a tombstone, not a delete', (after.body?.value?.annotations ?? []).length === 1)

// The point of the whole exercise: the medium really holds it.
if (!existsSync(domainFile)) {
  check('the storage domain file exists', false, domainFile)
} else {
  const parsed = JSON.parse(readFileSync(domainFile, 'utf8'))
  const row = parsed?.tables?.sessions?.[sessionId]
  check('the storage domain file exists', true, domainFile)
  check('the file declares the expected unit', parsed?.unit?.name === 'inline_annotations', JSON.stringify(parsed?.unit))
  check('the file holds this row', row !== undefined && row.annotations?.length === 1, `${Object.keys(parsed?.tables?.sessions ?? {}).length} session row(s) in the file`)
}

const failed = results.filter((entry) => !entry.ok)
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed\n`)
// `process.exitCode` rather than `process.exit()`: exiting abruptly while
// undici's fetch handles are still closing trips a libuv assertion on Windows
// and replaces the real exit code with a crash code.
process.exitCode = failed.length === 0 ? 0 : 1
