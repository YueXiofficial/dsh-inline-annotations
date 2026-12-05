// Host-side package loader.
//
// Why this exists at all: the plugin is linked into the profile with a Windows
// directory junction, and Node resolves a symlinked module to its REAL path by
// default (there is no `--preserve-symlinks` in this host). A bare
// `import 'zod'` inside this package therefore searches the workspace tree —
// `<workspace>\...\node_modules`, `<drive>\node_modules`, … — and fails
// with ERR_MODULE_NOT_FOUND, even though the profile has zod installed. That was
// confirmed empirically, not assumed.
//
// The fix is to resolve through an explicit anchor instead of through this
// file's own location:
//
//   1. the running dsh installation (derived from the CLI entry path), which is
//      where the harness's own packages live and which stays version-locked to
//      the running harness across upgrades;
//   2. the profile directory that lists this plugin, discovered by reading
//      `$DSH_HOME/profiles/*/package.json` and matching our own bundle entry —
//      which is how the plugin finds its own profile without being told.
//
// Node 24 resolves both CJS and ESM through `require`, so one call covers both.

import { readFileSync, readdirSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** This package's name; also the name a profile lists in `dsh.profile.bundles`. */
export const PACKAGE_NAME = 'dsh-inline-annotations'

/** @returns the CLI entry path of the running harness, or undefined. */
function installAnchor() {
  const entry = process.argv[1]
  return typeof entry === 'string' && entry !== '' ? entry : undefined
}

/**
 * Locate installed harnesses by walking PATH for the `dsh` bin shim.
 *
 * `process.argv[1]` is the CLI entry when the host runs the plugin, but it is
 * the *test file* when the unit tests run, so this second strategy is what makes
 * the same loader work in both contexts (and under a headless launch).
 *
 * @returns absolute paths of harness package manifests found on PATH.
 */
function installAnchorsFromPath() {
  const separator = process.platform === 'win32' ? ';' : ':'
  const found = []
  for (const entry of (process.env.PATH ?? '').split(separator)) {
    if (entry === '') continue
    const candidate = join(entry, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    if (existsSync(candidate)) found.push(candidate)
  }
  return found
}

/**
 * Find every profile whose `dsh.profile.bundles` lists this package.
 *
 * @returns absolute paths of matching profile manifests.
 */
function profileAnchors() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profilesDir = join(home, 'profiles')
  const found = []
  if (!existsSync(profilesDir)) return found
  for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
    const manifest = join(profilesDir, entry.name, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      if ((parsed.dsh?.profile?.bundles ?? []).includes(PACKAGE_NAME)) found.push(manifest)
    } catch {
      // A manifest this plugin cannot read is not this plugin's failure to report.
    }
  }
  return found
}

/**
 * Build a loader that resolves specifiers through the anchors above.
 *
 * Anchors are tried in order and de-duplicated: the running CLI entry, every
 * harness found on PATH, then every profile that lists this plugin. The harness
 * installation wins over the profile so that shared packages (zod above all)
 * come from the same installation that is running, not from whatever a profile
 * happens to have hoisted.
 *
 * @returns `{ anchors, load(specifier) }`, where `load` returns
 *   `{ value }` on success or `{ error, failures }` when nothing resolved.
 */
/**
 * This package's own manifest, as the last anchor.
 *
 * The harness 0.2 installation ships no React — the page gets it from the shell's
 * bundle — so the unit tests have nothing to resolve `react` from unless the
 * package itself provides it. Putting the package last keeps every earlier anchor
 * authoritative while letting `npm install` (devDependencies) make the test suite
 * runnable in CI, where no older harness with a bundled React happens to exist.
 *
 * @returns the absolute path of this package's `package.json`.
 */
function ownAnchor() {
  return fileURLToPath(new URL('../package.json', import.meta.url))
}

export function createHostLoader() {
  const anchors = [...new Set([installAnchor(), ...installAnchorsFromPath(), ...profileAnchors(), ownAnchor()].filter(
    (anchor) => typeof anchor === 'string' && anchor !== '',
  ))]
  const resolvers = anchors.map((anchor) => ({ anchor, require: createRequire(anchor) }))
  const cache = new Map()

  const load = (specifier) => {
    const cached = cache.get(specifier)
    if (cached !== undefined) return cached

    const failures = []
    for (const { anchor, require: resolve } of resolvers) {
      try {
        const resolved = resolve.resolve(specifier)
        const value = resolve(specifier)
        const record = { value, resolved, anchor }
        cache.set(specifier, record)
        return record
      } catch (error) {
        failures.push(`${anchor} -> ${error?.code ?? String(error?.message ?? error)}`)
      }
    }
    const record = { value: undefined, error: new Error(`cannot resolve "${specifier}" from any anchor`), failures }
    cache.set(specifier, record)
    return record
  }

  return { anchors, load }
}
