// Idempotent profile installer for dsh-inline-annotations.
//
// Deliberately written in Node rather than PowerShell, for two reasons that
// both bit us once already:
//
//   1. The profile manifest is read by the Host with
//      `JSON.parse(readFileSync(path, 'utf8'))`. A UTF-8 BOM makes that throw,
//      which takes `dsh web` down at boot. Windows PowerShell 5.1's
//      `Set-Content -Encoding utf8` writes a BOM; Node never does.
//   2. The manifest is rewritten by the Host with
//      `JSON.stringify(manifest, undefined, 2) + '\n'`. Writing it through
//      `JSON.stringify` here produces byte-identical formatting, so a later
//      Host-side reconcile sees no spurious diff.
//
// It is safe to re-run at any time: both steps are idempotent, and an existing
// junction pointing somewhere else is reported instead of silently replaced.
//
// Run: node scripts/install-profile.mjs [profileName]
//
// PORTABLE ON PURPOSE. The link type is chosen per platform — `junction` on Windows, where a
// directory symlink needs elevation no CI runner has, and `dir` elsewhere — because this
// script is also what a CI job uses to attach the checkout to a throwaway profile. A
// Windows-only installer made every non-Windows job impossible.

import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = 'dsh-inline-annotations'
/** Directory of this package — the junction target. */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROFILE_NAME = process.argv[2] ?? 'web'
const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROFILE_DIR = join(HOME, 'profiles', PROFILE_NAME)
const MANIFEST = join(PROFILE_DIR, 'package.json')
const LINK = join(PROFILE_DIR, 'node_modules', PKG)

/** Strip a UTF-8 BOM so a manifest damaged by an earlier tool can be repaired. */
const stripBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)

if (!existsSync(MANIFEST)) {
  process.stderr.write(`install-profile: no profile manifest at ${MANIFEST}\n`)
  process.stderr.write(`install-profile: create the profile first with 'dsh plugin --profile ${PROFILE_NAME} install'\n`)
  process.exit(1)
}

// ── 1. junction ────────────────────────────────────────────────────────────
mkdirSync(join(PROFILE_DIR, 'node_modules'), { recursive: true })
if (existsSync(LINK)) {
  const existing = JSON.parse(readFileSync(join(LINK, 'package.json'), 'utf8'))
  if (existing.name !== PKG) {
    process.stderr.write(`install-profile: ${LINK} exists but holds ${existing.name}; refusing to replace it\n`)
    process.exit(1)
  }
  process.stdout.write(`link: already present -> ${LINK}\n`)
} else {
  // 'junction' needs no elevation on Windows, unlike a directory symlink; POSIX has no
  // junction and 'dir' is the correct link kind there.
  symlinkSync(PACKAGE_DIR, LINK, process.platform === 'win32' ? 'junction' : 'dir')
  process.stdout.write(`link: created -> ${LINK}\n         target   -> ${PACKAGE_DIR}\n`)
}

// ── 2. bundle registration ─────────────────────────────────────────────────
const raw = readFileSync(MANIFEST, 'utf8')
const hadBom = raw.charCodeAt(0) === 0xfeff
const manifest = JSON.parse(stripBom(raw))

manifest.dsh ??= {}
manifest.dsh.profile ??= {}
manifest.dsh.profile.bundles ??= []
const bundles = manifest.dsh.profile.bundles
const listed = bundles.includes(PKG)
if (!listed) bundles.push(PKG)

const next = `${JSON.stringify(manifest, undefined, 2)}\n`
const previous = hadBom ? `\uFEFF${next}` : next

if (hadBom || next !== raw) {
  writeFileSync(MANIFEST, next, 'utf8')
  process.stdout.write(
    `manifest: rewritten (${hadBom ? 'removed UTF-8 BOM; ' : ''}${listed ? 'formatting normalized' : 'bundle registered'})\n`,
  )
} else {
  process.stdout.write('manifest: already correct\n')
}
process.stdout.write(`          ${MANIFEST}\n`)
process.stdout.write(`          bundles = ${bundles.join(', ')}\n`)
void previous
