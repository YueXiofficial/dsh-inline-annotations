// Verify the published artefact, not the checkout.
//
// A `files` list is a claim, and `npm pack --dry-run` only shows what npm *would* include.
// The failure this catches is the interesting one: a file that the runtime needs but the
// list omits. So this packs for real, extracts into a temporary directory, and loads the
// plugin from THERE — with the tarball tree as the only copy of the code in play.
//
// It also asserts the exclusions that matter for a public release: no probe screenshots, no
// smoke marker, no development log, no tests.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = process.cwd()
const work = mkdtempSync(join(tmpdir(), 'dsh-annotations-pack-'))
const results = []
const check = (name, ok, detail) => results.push({ name, ok: ok === true, detail })

// ── pack ────────────────────────────────────────────────────────────────────
const packOut = execFileSync('npm', ['pack', '--json', '--pack-destination', work], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
})
const packed = JSON.parse(packOut)[0]
const tarball = join(work, packed.filename)
check('npm packed a tarball', existsSync(tarball), packed.filename)

// ── extract ─────────────────────────────────────────────────────────────────
const extracted = join(work, 'extracted')
mkdirSync(extracted, { recursive: true })
execFileSync('tar', ['-xzf', tarball, '-C', extracted], { encoding: 'utf8' })
const pkgDir = join(extracted, 'package')
check('the tarball extracts to package/', existsSync(join(pkgDir, 'entry.js')))

const shipped = []
const walk = (dir, prefix = '') => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) walk(join(dir, entry.name), rel)
    else shipped.push(rel)
  }
}
walk(pkgDir)

// ── the exclusions that matter publicly ─────────────────────────────────────
for (const forbidden of ['.probe/', '.smoke/', 'tests/', 'ACCEPTANCE.md', 'node_modules/']) {
  check(`no ${forbidden} in the artefact`, shipped.every((path) => !path.startsWith(forbidden) && path !== forbidden.replace(/\/$/, '')))
}
check('LICENSE ships', shipped.includes('LICENSE'))
check('the README ships', shipped.includes('README.md'))

// ── the runtime must work from the artefact alone ───────────────────────────
process.env.DSH_INLINE_ANNOTATIONS_SMOKE_DIR = join(work, 'smoke')
const entry = await import(`file://${join(pkgDir, 'entry.js').replaceAll('\\', '/')}`)
check('entry.js imports from the extracted tree', typeof entry.apply === 'function', 'apply exported')
check('it declares the same two services', JSON.stringify(entry.inject) === JSON.stringify(['storageDomain', 'webServer']))

const schema = entry.Config
const native = schema !== undefined
  && Reflect.get(schema, Symbol.for('schemastery')) === true
  && typeof Reflect.get(schema, 'type') === 'string'
check('Config is a native Schemastery schema', native)
check('Config defaults survive packing', JSON.stringify(schema({})) === JSON.stringify({ maxAnswerTokens: 2000, contextChars: 2000, stateDir: '' }))

const clientSource = readFileSync(join(pkgDir, 'lib', 'client.js'), 'utf8')
check('the browser bundle parses', (() => {
  try {
    // Syntax only: the bundle is a classic script that registers with a module loader, so
    // it is compiled here without being executed.
    new Function(clientSource)
    return true
  } catch (error) {
    return false
  }
})())
check('the browser bundle registers under the package id', clientSource.includes("load({") || clientSource.includes('__ModuleLoader__'))

// ── report ──────────────────────────────────────────────────────────────────
const failed = results.filter((entry) => entry.ok !== true)
for (const entry of results) {
  process.stdout.write(`${entry.ok === true ? 'PASS' : 'FAIL'}  ${entry.name}${entry.detail === undefined ? '' : `  —  ${entry.detail}`}\n`)
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed (${shipped.length} files, ${Math.round(packed.size / 1024)}KB)\n`)
process.exit(failed.length === 0 ? 0 : 1)
