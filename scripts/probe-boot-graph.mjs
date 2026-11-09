// Diagnostic: read the boot graph the GUI actually serves.
//
// The client bundle is activated (or not) according to `window.__DSH_BOOT__`,
// which the Node half of the client-module system composes from enabled loader
// entries that declare `dsh.client`. `dsh-client-modules` builds each row as
// `graphRow(entryName, revision, inject, immediately)` and stores `inject` only
// when the package declared it — but nothing in the readable source says whether
// a row with NEITHER `inject` NOR `immediately` still activates.
//
// Rather than infer that from minified shell code, this reads the live graph and
// compares this package's absence (or presence) against a plugin known to work.
//
// Run: node scripts/probe-boot-graph.mjs [url]
//      on DSH 0.2+, pass the URL `dsh web` printed (it carries ?token=…), or set
//      DSH_WEB_URL to that URL.
//
// AUTHENTICATION. Since DSH 0.2 the GUI and the plugin assets sit behind a signed
// session cookie, so an unauthenticated `GET /` answers 401. Read as a parse failure
// that looked exactly like "the page lost its boot graph", which is the wrong thing to
// tell a reader after an upgrade. With no token there is nothing to read here, but
// nothing is broken either: that case exits 2, "could not verify", and never pretends
// to be a verdict about the plugin. With a token the check means what it always meant.

import { AUTH_HINT, fetchGui } from './lib/session-cookie.mjs'

const input = process.argv[2] ?? process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const PACKAGE_ID = 'dsh-inline-annotations'

const gui = await fetchGui(input)
const html = await gui.response.text()
process.stdout.write(`probe: ${gui.url} -> ${gui.response.status}, ${html.length} chars${gui.cookie === null ? '' : ' (authenticated)'}\n`)

if (gui.response.status === 401) {
  process.stderr.write(
    'probe: the GUI answered 401 — DSH 0.2 gates it behind the session cookie minted on '
    + `first visit, and this process has none. ${AUTH_HINT}\n`,
  )
  process.exit(2)
}

const marker = '__DSH_BOOT__'
const at = html.indexOf(marker)
if (at === -1) {
  process.stderr.write(`probe: the page does not contain ${marker}\n`)
  process.exit(1)
}

// The graph is assigned as JSON inside a script tag; take the balanced braces.
const open = html.indexOf('{', at)
if (open === -1) {
  process.stderr.write('probe: no object literal follows the boot marker\n')
  process.exit(1)
}
let depth = 0
let end = -1
for (let index = open; index < html.length; index += 1) {
  const char = html[index]
  if (char === '{') depth += 1
  else if (char === '}') {
    depth -= 1
    if (depth === 0) {
      end = index
      break
    }
  }
}
if (end === -1) {
  process.stderr.write('probe: could not find the end of the boot graph object\n')
  process.exit(1)
}

let graph
try {
  graph = JSON.parse(html.slice(open, end + 1))
} catch (error) {
  process.stderr.write(`probe: the boot graph is not plain JSON: ${String(error?.message ?? error)}\n`)
  process.exit(1)
}

process.stdout.write(`top-level keys: ${Object.keys(graph).join(', ')}\n`)

/** Find the array of module rows, whatever it is called. */
const rows = Array.isArray(graph) ? graph : Object.values(graph).find((value) => Array.isArray(value) && value.every((row) => row && typeof row === 'object'))
if (!Array.isArray(rows)) {
  process.stdout.write(`no row array found; dumping keys and shapes:\n${JSON.stringify(graph, null, 2).slice(0, 2000)}\n`)
  process.exit(0)
}

process.stdout.write(`rows: ${rows.length}\n\n`)
const fieldCounts = new Map()
for (const row of rows) {
  for (const key of Object.keys(row)) fieldCounts.set(key, (fieldCounts.get(key) ?? 0) + 1)
}
process.stdout.write('fields across all rows:\n')
for (const [key, count] of [...fieldCounts].sort((a, b) => b[1] - a[1])) {
  process.stdout.write(`  ${String(count).padStart(4)}  ${key}\n`)
}

const describe = (row) => JSON.stringify(row).slice(0, 220)

process.stdout.write('\nid | inject count | immediately\n')
for (const row of rows) {
  const inject = Array.isArray(row.inject) ? row.inject.length : 'MISSING'
  process.stdout.write(`  ${String(row.id).padEnd(46)} ${String(inject).padStart(7)}  ${row.immediately === true ? 'true' : ''}\n`)
}

const rootWithoutImmediately = rows.filter((row) => Array.isArray(row.inject) && row.inject.length === 0 && row.immediately !== true)
process.stdout.write(`\nrows with an EMPTY inject and no immediately flag: ${rootWithoutImmediately.length}\n`)
for (const row of rootWithoutImmediately) process.stdout.write(`  · ${describe(row)}\n`)

const missingInject = rows.filter((row) => !Array.isArray(row.inject))
process.stdout.write(`rows with NO inject field at all: ${missingInject.length}\n`)

const nonEmptyWithoutImmediately = rows.filter((row) => Array.isArray(row.inject) && row.inject.length > 0 && row.immediately !== true)
process.stdout.write(`rows with a NON-EMPTY inject and no immediately flag: ${nonEmptyWithoutImmediately.length} (the first few)\n`)
for (const row of nonEmptyWithoutImmediately.slice(0, 5)) process.stdout.write(`  · ${row.id} -> ${row.inject.length} edge(s)\n`)

const mine = rows.filter((row) => JSON.stringify(row).includes(PACKAGE_ID))
process.stdout.write(`\nrows mentioning ${PACKAGE_ID}: ${mine.length}\n`)
for (const row of mine) process.stdout.write(`  · ${describe(row)}\n`)

const vision = rows.filter((row) => JSON.stringify(row).includes('dsh-vision-router'))
process.stdout.write(`\nrows mentioning dsh-vision-router: ${vision.length}\n`)
for (const row of vision) process.stdout.write(`  · ${describe(row)}\n`)
