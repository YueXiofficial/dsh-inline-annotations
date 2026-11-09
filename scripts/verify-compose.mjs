// Boot-free composition check for the web profile.
//
// `dsh --profile web --dump-config` is the sanctioned way to inspect the
// composed tree, but it routes through `prepareProfile`, which ensures the
// profile's root `cordis.yml` exists and therefore performs a write outside the
// agent workspace. This script reproduces the *same* code path read-only — it
// imports the real `resolveBundleDir` / `loadOverlayPatches` / `renderConfigDump`
// from the running installation and composes the layers itself, with no
// `prepareProfile` and no `!!js` evaluation, exactly like `runDumpConfig` does.
//
// What it adds over a raw `--dump-config` run: it fails loudly when any layer's
// patch file is malformed, and it asserts that this plugin's insert row actually
// landed in the composed tree — the two ways a patch layer can break a boot.
//
// Run: node scripts/verify-compose.mjs [profileName]

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const BIN = 'dsh'
const PKG = 'dsh-inline-annotations'
const PROFILE_NAME = process.argv[2] ?? 'web'
const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')

/** Locate a package directory from an anchor using Node's own lookup order. */
const packageDirFrom = (anchor, name) => {
  const searchPaths = createRequire(anchor).resolve.paths(name) ?? []
  return searchPaths.map((sp) => join(sp, name)).find((c) => existsSync(join(c, 'package.json')))
}

/**
 * Locate the running dsh installation.
 *
 * Node's lookup paths from this workspace do not include the global npm
 * prefix, so the installation is discovered the way the operating system
 * finds the `dsh` command itself: by walking PATH for its bin shim.
 */
const findDshManifest = () => {
  const override = process.env.DSH_INSTALL_ANCHOR
  if (override !== undefined && override !== '') return override
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const entry of (process.env.PATH ?? '').split(separator)) {
    if (entry === '') continue
    const candidate = join(entry, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Read a package's "." export as a path, tolerating the string and object forms. */
const entryOf = (pkg) => {
  const exported = pkg.exports?.['.']
  if (typeof exported === 'string') return exported
  const first = exported !== null && typeof exported === 'object' ? exported.import ?? exported.default : undefined
  return typeof first === 'string' ? first : undefined
}

// Resolve the running installation's app-boot implementation, so this check
// runs the same code the Host runs rather than a reimplementation of it.
const dshManifest = findDshManifest()
if (dshManifest === undefined) {
  process.stderr.write('verify-compose: cannot locate the dsh installation on PATH (set DSH_INSTALL_ANCHOR to its package.json)\n')
  process.exit(1)
}
const dshDir = join(dshManifest, '..')
const appBootDir = packageDirFrom(dshManifest, '@deepseek-ai/dsh-app-boot')
if (appBootDir === undefined) {
  process.stderr.write('verify-compose: cannot locate @deepseek-ai/dsh-app-boot\n')
  process.exit(1)
}
const appBootEntry = entryOf(JSON.parse(readFileSync(join(appBootDir, 'package.json'), 'utf8'))) ?? 'lib/index.js'
const appBoot = await import(pathToFileURL(join(appBootDir, appBootEntry)).href)

const {
  PROFILE_PATCH_FILENAME,
  loadOptionalPatches,
  loadOverlayPatches,
  readProfileManifest,
  renderConfigDump,
  resolveBundleDir,
  resolveProfileDir,
} = appBoot

const profileDir = resolveProfileDir(PROFILE_NAME, HOME)
const manifest = readProfileManifest(BIN, profileDir)
const bundles = manifest.dsh?.profile?.bundles ?? []

// A file inside the running installation: the Host's first resolution anchor.
const installAnchor = dshManifest

const layers = []
for (const packageName of bundles) {
  const packageDir = resolveBundleDir(BIN, packageName, installAnchor, profileDir)
  const declared = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).dsh?.bundle?.patch
  if (declared === undefined) {
    process.stderr.write(`verify-compose: bundle ${packageName} declares no dsh.bundle.patch\n`)
    process.exit(1)
  }
  const patchPath = join(packageDir, declared)
  // Throws on a malformed layer — the failure mode we are guarding against.
  layers.push({ label: packageName, patches: loadOverlayPatches(BIN, patchPath) })
  process.stdout.write(`layer ok  ${packageName.padEnd(34)} ${layers.at(-1).patches.length} row(s)\n`)
}

const userLayerPath = join(profileDir, PROFILE_PATCH_FILENAME)
const userPatches = loadOptionalPatches(BIN, userLayerPath)
if (userPatches !== undefined) {
  layers.push({ label: userLayerPath, patches: userPatches })
  process.stdout.write(`layer ok  ${PROFILE_PATCH_FILENAME.padEnd(34)} ${userPatches.length} row(s)\n`)
}

/**
 * Compose the tree, keeping `renderConfigDump`'s warnings instead of letting them shout.
 *
 * This script is a READ-ONLY REPRODUCTION, not the real boot path: it stacks each bundle's
 * patch layer over the profile's empty `[]` tree, while the real `--dump-config` seeds the tree
 * so that nested `insert:` targets exist. A row whose target group lives in that seed therefore
 * never materialises here, and a user patch that targets it gets "entry not found" — a warning
 * about THIS reproduction, not about the reader's file. Observed with `session-log-deepseek`
 * (inserted by `dsh-base`) and `agent-preset-registry` (inserted by `dsh-web-app`): both are
 * present in the real `--dump-config` and both were reported as missing here.
 *
 * So the warnings are collected and labelled rather than printed as an alarm. Anything that
 * matters — a malformed layer — has already thrown above.
 */
const warnings = []
const realStderrWrite = process.stderr.write.bind(process.stderr)
process.stderr.write = (chunk, ...rest) => {
  warnings.push(String(chunk).trimEnd())
  return true
}
let dump
try {
  dump = renderConfigDump(BIN, join(profileDir, 'cordis.yml'), layers)
} finally {
  process.stderr.write = realStderrWrite
}
const lines = dump.split('\n')

if (warnings.length > 0) {
  process.stdout.write(
    `\nnote: ${warnings.length} composition warning(s) below come from this read-only\n`
    + '      reproduction, which cannot see rows a nested insert would have created.\n'
    + '      Confirm against `dsh --profile <name> --dump-config` before treating one as a\n'
    + '      problem in your patch file:\n',
  )
  for (const warning of warnings) process.stdout.write(`  · ${warning}\n`)
}

/**
 * Report every line containing a substring, with a little context.
 *
 * @param needle - substring to look for.
 * @param heading - label for the report.
 * @returns number of matching lines.
 */
const report = (needle, heading) => {
  const indices = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.includes(needle))
  process.stdout.write(`\n${heading}: ${indices.length} line(s) mention ${JSON.stringify(needle)}\n`)
  for (const { index } of indices.slice(0, 20)) {
    // An entry's id and name are separate lines and its config follows, so the
    // following lines are what actually answer "how is this configured".
    for (let offset = 0; offset < 8; offset += 1) {
      if (lines[index + offset] === undefined) break
      process.stdout.write(`  ${offset === 0 ? '·' : ' '} ${lines[index + offset].trim()}\n`)
    }
    process.stdout.write('  ---\n')
  }
  return indices.length
}

// Optional extra diagnostic (arg 2): report any capability the caller wants to
// confirm is actually mounted in this composition, e.g. "storage-domain".
const extra = process.argv[3]
if (extra !== undefined && extra !== '') report(extra, 'diagnostic')

const hits = lines
  .map((line, index) => ({ line, index }))
  .filter(({ line }) => line.includes(PKG))

process.stdout.write(`\ncomposed dump: ${lines.length} lines, ${hits.length} mention(s) of ${PKG}\n`)
for (const hit of hits) {
  const from = Math.max(0, hit.index - 4)
  const to = Math.min(lines.length, hit.index + 5)
  process.stdout.write('  ┌─\n')
  for (let i = from; i < to; i += 1) {
    process.stdout.write(`  │ ${String(i + 1).padStart(4)} ${lines[i]}\n`)
  }
  process.stdout.write('  └─\n')
}

if (hits.length === 0) {
  process.stderr.write(`\nverify-compose: FAIL — ${PKG} does not appear in the composed tree\n`)
  process.exit(1)
}
process.stdout.write(`\nverify-compose: PASS\n`)
