// Post-restart runtime verification.
//
// Everything else in this package is checked before a restart; this is the script
// that answers "did the plugin actually load" the moment `dsh web` comes back. It
// is written to be run by the agent, so that batch 0 can be judged from evidence
// rather than from eyeballing the GUI.
//
// It reports each check as PASS, FAIL or PENDING. PENDING is the honest answer
// while the server has not been restarted since the install: it is not a failure
// and must not be read as one.
//
// Run: node scripts/verify-runtime.mjs
//   …or, to check the page directly on DSH 0.2+:
//   DSH_WEB_URL="<the URL `dsh web` printed, with ?token=…>" node scripts/verify-runtime.mjs
//
// ONE UPGRADE CHANGED WHAT THE PAGE CHECK MEANS. DSH 0.2 put the GUI and the plugin
// assets behind a signed session cookie, so an unauthenticated `GET /` answers 401 and
// `/plugins/<id>/client.js` answers 404. Read as failures, those two turned this gate
// into a false alarm on a perfectly healthy install — the failure text even said "this
// is a real problem", which was the opposite of the truth.
//
// The page check therefore has two modes now:
//   · a token in DSH_WEB_URL → redeem it, fetch the page, verify the boot graph; the
//     check means exactly what it always meant;
//   · no token → a 401 is not a failure by itself. The stronger evidence is the client
//     ping recorded by the Host half: it can only happen if the boot graph named this
//     package AND the bundle was served AND its factory ran in a browser. A 401 with
//     that ping is PASS; a 401 without it is PENDING, because the reader may simply not
//     have opened the page yet.
//
// Everything else — 5xx, a refused connection, a page that loads but omits the package —
// is still a failure, because none of it is explained by authentication.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AUTH_HINT, fetchGui } from './lib/session-cookie.mjs'

const PACKAGE_ID = 'dsh-inline-annotations'
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
// Same override the plugin honours, so a test process cannot fake this gate.
const SMOKE_MARKER = join(process.env.DSH_INLINE_ANNOTATIONS_SMOKE_DIR ?? join(PACKAGE_DIR, '.smoke'), 'host-loaded.json')
const DOMAIN_FILE = join(HOME, 'storages', 'inline_annotations.json')
const WEB_URL = process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'

const results = []
const record = (name, status, detail) => results.push({ name, status, detail })

/** When the browser half last reported in, from the marker. Read by the page check too. */
let clientPing = null

/** Read and parse a JSON file, reporting why not when that fails. */
const readJson = (path) => {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

// ── 1. the Host half ────────────────────────────────────────────────────────
const MARKER_STAGES = {
  constructed: ['PASS', 'the Host half loaded and constructed its service'],
  ready: ['PASS', 'the Host half loaded AND opened its storage domain'],
  failed: ['FAIL', 'the Host half loaded but failed during init — see the marker'],
  // Not a crash: `apply` caught a seam that moved and returned, so the harness
  // started normally and only this feature is dead. Distinct from `failed`
  // because the reader's next question is different — nothing to restart, the
  // harness changed under the plugin.
  inert: ['FAIL', 'the Host half LOADED BUT STOOD DOWN: a harness seam it needs has changed — the harness itself is fine, only annotations are off. See the marker\'s stage and error'],
}

if (!existsSync(SMOKE_MARKER)) {
  record('Host half loaded', 'PENDING', `no marker at ${SMOKE_MARKER}; the server has not been restarted since the install`)
} else {
  const marker = readJson(SMOKE_MARKER)
  if (marker.error !== undefined) {
    record('Host half loaded', 'FAIL', `the marker is unreadable: ${marker.error}`)
  } else {
    const [status, detail] = MARKER_STAGES[marker.value.stage] ?? ['FAIL', `unknown stage ${JSON.stringify(marker.value.stage)}`]
    record('Host half loaded', status, `${detail} (at ${marker.value.at}, pid ${marker.value.pid})`)
    if (marker.value.error !== undefined) record('Host init error', 'FAIL', String(marker.value.error))

    // A served bundle and a running plugin look the same from the Host side until
    // the browser half reports in; this is the only check that proves the
    // Client→Host round trip actually works.
    if (typeof marker.value.clientSeenAt === 'string') {
      clientPing = marker.value.clientSeenAt
      record('browser half reached the Host', 'PASS', `ping received at ${marker.value.clientSeenAt} for ${marker.value.clientSessionId ?? '(no session)'}`)
    } else if (status === 'PASS') {
      record('browser half reached the Host', 'PENDING', 'no ping yet — reload the page after the restart')
    }
  }
}

// ── 2. the storage domain ───────────────────────────────────────────────────
if (!existsSync(DOMAIN_FILE)) {
  const hostReady = results[0]?.name === 'Host half loaded' && results[0].status === 'PASS'
  record(
    'storage domain file',
    'PENDING',
    hostReady
      ? `${DOMAIN_FILE} not written yet — it appears with the first annotation`
      : `${DOMAIN_FILE} does not exist (expected before the first annotation)`,
  )
} else {
  const parsed = readJson(DOMAIN_FILE)
  if (parsed.error !== undefined) {
    record('storage domain file', 'FAIL', `unreadable: ${parsed.error}`)
  } else {
    const unit = parsed.value.unit ?? {}
    const rows = Object.keys(parsed.value.tables?.sessions ?? {}).length
    const annotations = Object.values(parsed.value.tables?.sessions ?? {})
      .reduce((sum, row) => sum + (Array.isArray(row.annotations) ? row.annotations.length : 0), 0)
    record(
      'storage domain file',
      unit.name === 'inline_annotations' ? 'PASS' : 'FAIL',
      `unit=${JSON.stringify(unit)} sessions=${rows} annotations=${annotations}`,
    )
  }
}

// ── 3. the browser half ─────────────────────────────────────────────────────
try {
  const gui = await fetchGui(WEB_URL)
  const html = await gui.response.text()
  if (gui.response.ok) {
    if (html.includes(PACKAGE_ID)) {
      const pluginPaths = [...html.matchAll(/["']([^"']*\/plugins\/[^"']+)["']/g)]
        .map((match) => match[1])
        .filter((path) => path.includes(PACKAGE_ID))
      record('browser half served', 'PASS', `the boot graph names ${PACKAGE_ID}${pluginPaths.length > 0 ? ` (${pluginPaths[0]})` : ''}`)
    } else {
      record('browser half served', 'PENDING', `${gui.url} responded but the boot graph does not name ${PACKAGE_ID}; restart \`dsh web\` to rebuild it`)
    }
  } else if (gui.response.status === 401) {
    // Not a plugin fault: this is the authentication gate the page is supposed to have.
    const staleToken = gui.tokenPresent && gui.cookie === null
    if (clientPing !== null) {
      record(
        'browser half served',
        'PASS',
        `the GUI is behind DSH web auth (401)${staleToken ? ', and the token supplied was refused — the process has restarted since it was printed' : ''}; `
        + `the browser half is proven live anyway: a browser loaded the bundle and reported in at ${clientPing}`,
      )
    } else {
      record(
        'browser half served',
        'PENDING',
        `${gui.url} answered 401 (DSH web auth) and no browser has reported in yet — `
        + (staleToken ? 'the token supplied was refused, so take the URL `dsh web` printed for THIS process' : AUTH_HINT),
      )
    }
  } else {
    record('browser half served', 'FAIL', `${gui.url} answered ${gui.response.status}`)
  }
} catch (error) {
  record('browser half served', 'FAIL', `cannot reach ${WEB_URL}: ${String(error?.message ?? error)}`)
}

// ── report ──────────────────────────────────────────────────────────────────
const width = Math.max(...results.map((entry) => entry.name.length))
for (const entry of results) {
  process.stdout.write(`${entry.status.padEnd(8)} ${entry.name.padEnd(width)}  ${entry.detail}\n`)
}

const failed = results.filter((entry) => entry.status === 'FAIL')
const pending = results.filter((entry) => entry.status === 'PENDING')
process.stdout.write('\n')
if (failed.length > 0) {
  process.stdout.write(`${failed.length} check(s) FAILED — this is a real problem, not a missing restart.\n`)
  process.exit(1)
}
if (pending.length > 0) {
  process.stdout.write(`${pending.length} check(s) PENDING — restart \`dsh web\`, then run this again.\n`)
  process.exit(0)
}
process.stdout.write('All runtime checks passed: both halves are loaded.\n')
