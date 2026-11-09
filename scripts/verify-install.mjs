// Pre-restart wiring verification for the web profile install.
//
// This mirrors, without starting anything, the resolution the Host performs at
// boot for every `dsh.profile.bundles` entry (see dsh-app-boot's
// `resolveBundleDir` / `packageDirFromAnchor`) plus the client-bundle discovery
// the client-modules scan performs (see `resolveMeta`). If this script passes,
// a restart cannot fail on wiring; anything that still fails is a runtime
// plugin error, which is a different and much easier thing to debug.
//
// The manifest is parsed exactly the way the Host parses it — a bare
// `JSON.parse(readFileSync(..., 'utf8'))`, with no BOM tolerance — because a
// BOM is a real boot-breaking condition here, not a formatting nit.
//
// Run: node scripts/verify-install.mjs [profileName]

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PKG = 'dsh-inline-annotations'
const PROFILE_NAME = process.argv[2] ?? 'web'
const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROFILE_DIR = join(HOME, 'profiles', PROFILE_NAME)
const PROFILE_MANIFEST = join(PROFILE_DIR, 'package.json')

const checks = []
const check = (label, ok, detail = '') => {
  checks.push({ label, ok, detail })
}

// 1. The profile manifest must parse exactly as the Host parses it.
let manifest = null
let rawManifest = ''
try {
  rawManifest = readFileSync(PROFILE_MANIFEST, 'utf8')
  if (rawManifest.charCodeAt(0) === 0xfeff) {
    check(
      'profile manifest parses as the Host parses it',
      false,
      'file starts with a UTF-8 BOM — JSON.parse throws on this, so `dsh web` would fail at boot',
    )
  }
  manifest = JSON.parse(rawManifest.charCodeAt(0) === 0xfeff ? rawManifest.slice(1) : rawManifest)
  check('profile manifest parses as the Host parses it', rawManifest.charCodeAt(0) !== 0xfeff, PROFILE_MANIFEST)
} catch (error) {
  check('profile manifest parses as the Host parses it', false, String(error))
}
check('manifest has no trailing-space damage', !/:\s\s+"/.test(rawManifest), 'checked against PowerShell reformatting')

const bundles = manifest?.dsh?.profile?.bundles ?? []
check('listed in dsh.profile.bundles', bundles.includes(PKG), bundles.join(', '))

/** packageDirFromAnchor: Node's node_modules lookup order from one anchor. */
const packageDirFrom = (anchor, name) => {
  const searchPaths = createRequire(anchor).resolve.paths(name) ?? []
  return searchPaths.map((sp) => join(sp, name)).find((c) => existsSync(join(c, 'package.json')))
}

// 2. Host-side resolution from the profile anchor (follows the junction).
let pkgDir
try {
  pkgDir = packageDirFrom(PROFILE_MANIFEST, PKG)
  check('resolvable from profile anchor', pkgDir !== undefined, pkgDir ?? 'not found on any search path')
} catch (error) {
  check('resolvable from profile anchor', false, String(error))
}

// 3. Bundle contract: dsh.bundle.patch must exist and point at a real file.
let pkg = null
if (pkgDir !== undefined) {
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    check('package.json parses', true, join(pkgDir, 'package.json'))
  } catch (error) {
    check('package.json parses', false, String(error))
  }
}
const patchRel = pkg?.dsh?.bundle?.patch
check('declares dsh.bundle.patch', typeof patchRel === 'string', String(patchRel))
if (typeof patchRel === 'string' && pkgDir !== undefined) {
  check('patch file exists', existsSync(join(pkgDir, patchRel)), join(pkgDir, patchRel))
}

// 4. Host entry resolves through the package `exports` map, the way the loader
//    imports it by bare name.
const mainRel = pkg?.exports?.['.']
check('exports["."] declares the Host entry', typeof mainRel === 'string', String(mainRel))
if (typeof mainRel === 'string' && pkgDir !== undefined) {
  check('Host entry exists', existsSync(join(pkgDir, mainRel)), join(pkgDir, mainRel))
}

// 5. Client contract: platform must be exactly "web", and the scan throws when a
//    package declares dsh.client without exporting "./client".
check('dsh.client.platform === "web"', pkg?.dsh?.client?.platform === 'web', String(pkg?.dsh?.client?.platform))

// Activation rule, read off the live boot graph of the running GUI (39 rows, zero
// counterexamples): a row with a non-empty `inject` activates through its edges,
// and EVERY row with an empty `inject` also carries `immediately: true`. A row
// with neither is a root nothing pulls in, so the browser half would silently
// never apply. `inject` must therefore always be declared, and an empty one must
// be paired with the immediate flag.
const clientInject = pkg?.dsh?.client?.inject
check('dsh.client.inject is declared as an array', Array.isArray(clientInject), JSON.stringify(clientInject))
check(
  'dsh.client activates: non-empty inject, or immediately',
  Array.isArray(clientInject) && (clientInject.length > 0 || pkg?.dsh?.client?.immediately === true),
  `inject=${Array.isArray(clientInject) ? clientInject.length : 'missing'} immediately=${String(pkg?.dsh?.client?.immediately)}`,
)
if (pkg?.dsh?.client?.immediately !== undefined) {
  check('dsh.client.immediately is a boolean when present', typeof pkg.dsh.client.immediately === 'boolean')
}

const clientRel = pkg?.exports?.['./client']
check('exports["./client"] declares the browser bundle', typeof clientRel === 'string', String(clientRel))
if (typeof clientRel === 'string' && pkgDir !== undefined) {
  const clientPath = join(pkgDir, clientRel)
  check('browser bundle exists', existsSync(clientPath), clientPath)
  if (existsSync(clientPath)) {
    const source = readFileSync(clientPath, 'utf8')
    check('bundle registers under its package id', source.includes(`id: '${PKG}'`))
    check('bundle builds a CJS factory', source.includes('window.__ModuleLoader__.load'))
  }
}

// 6. Every listed bundle must declare dsh.bundle, or loadProfile fails loud.
//    This is the check that catches collateral damage to the pre-existing setup.
for (const name of bundles) {
  if (name === PKG) continue
  let dir
  try {
    dir = packageDirFrom(PROFILE_MANIFEST, name)
  } catch {
    dir = undefined
  }
  let declares = false
  if (dir !== undefined) {
    try {
      declares = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.dsh?.bundle?.patch !== undefined
    } catch {
      declares = false
    }
  }
  check(`pre-existing bundle "${name}" still resolves with dsh.bundle`, dir !== undefined && declares, dir ?? 'unresolved')
}

const failed = checks.filter((c) => !c.ok)
for (const c of checks) {
  process.stdout.write(`${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.detail ? `  —  ${c.detail}` : ''}\n`)
}
process.stdout.write(`\n${checks.length - failed.length}/${checks.length} checks passed\n`)
process.exit(failed.length === 0 ? 0 : 1)
