// Turn this plugin on or off in a profile WITHOUT booting dsh.
//
// Written for the one situation where it is needed: `dsh` refuses to start because
// this plugin cannot load, so the reader has no GUI, no agent, and no way to use
// anything the harness offers. Hand-editing the profile manifest in that moment is
// how a byte-order mark or a trailing comma gets introduced — both of which turn a
// recoverable problem into a second, worse one — so the edit lives here, and has
// tests.
//
//   node scripts/profile-plugin.mjs status
//   node scripts/profile-plugin.mjs off      # remove from dsh.profile.bundles
//   node scripts/profile-plugin.mjs on       # put it back
//
// Options: --profile <name> (default web), --home <dir> (default $DSH_HOME or ~/.dsh),
// --package <name> (default dsh-inline-annotations).

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const PACKAGE = 'dsh-inline-annotations'

/** Parse the few arguments this needs; anything unknown is an error, not ignored. */
function parseArgs(argv) {
  const options = { action: undefined, profile: 'web', home: process.env.DSH_HOME ?? join(homedir(), '.dsh'), package: PACKAGE }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === 'status' || argument === 'off' || argument === 'on') {
      options.action = argument
      continue
    }
    if (argument === '--profile' || argument === '--home' || argument === '--package') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${argument} needs a value`)
      options[argument.slice(2)] = value
      index += 1
      continue
    }
    throw new Error(`unrecognized argument ${JSON.stringify(argument)}`)
  }
  if (options.action === undefined) throw new Error('expected one of: status, off, on')
  return options
}

const options = parseArgs(process.argv.slice(2))
const manifestPath = join(resolve(options.home), 'profiles', options.profile, 'package.json')

if (!existsSync(manifestPath)) {
  process.stderr.write(`profile-plugin: no manifest at ${manifestPath}\n`)
  process.stderr.write('  pass --profile <name>, or --home <dir> if DSH_HOME lives elsewhere\n')
  process.exit(1)
}

const raw = readFileSync(manifestPath, 'utf8')
let manifest
try {
  manifest = JSON.parse(raw)
} catch (error) {
  process.stderr.write(`profile-plugin: ${manifestPath} is not valid JSON (${String(error?.message ?? error)})\n`)
  process.stderr.write('  this is the failure this script exists to avoid — fix the JSON first\n')
  process.exit(1)
}

/** The bundle list, or an empty one when the manifest declares none. */
const bundlesOf = (value) => {
  const list = value?.dsh?.profile?.bundles
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error('dsh.profile.bundles is not an array')
  return list
}

let bundles
try {
  bundles = bundlesOf(manifest)
} catch (error) {
  process.stderr.write(`profile-plugin: ${String(error?.message ?? error)} in ${manifestPath}\n`)
  process.exit(1)
}

const listed = bundles.includes(options.package)
process.stdout.write(`profile : ${manifestPath}\n`)
process.stdout.write(`bundles : ${bundles.join(', ') || '(none)'}\n`)
process.stdout.write(`status  : ${listed ? 'listed' : 'not listed'}\n`)

if (options.action !== 'status') {
  const wanted = options.action === 'on'
  if (wanted === listed) {
    process.stdout.write(`\nnothing to do: ${options.package} is already ${wanted ? 'on' : 'off'}\n`)
    process.exit(0)
  }

  const next = wanted ? [...bundles, options.package] : bundles.filter((name) => name !== options.package)
  const updated = {
    ...manifest,
    dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: next } },
  }

  // Canonical 2-space JSON with a trailing newline and NO byte-order mark: the
  // harness parses this file at startup, and a BOM in front of `{` is enough to stop
  // it. PowerShell's default `utf8` encoding wrote one here once already.
  writeFileSync(manifestPath, `${JSON.stringify(updated, undefined, 2)}\n`, { encoding: 'utf8' })

  const check = readFileSync(manifestPath, 'utf8')
  if (check.charCodeAt(0) === 0xFEFF) {
    process.stderr.write('\nprofile-plugin: refused to leave a byte-order mark behind\n')
    process.exit(1)
  }

  process.stdout.write(`\n${options.action === 'on' ? 'enabled' : 'disabled'} ${options.package}\n`)
  process.stdout.write(`bundles : ${next.join(', ') || '(none)'}\n`)
  if (options.action === 'off') {
    process.stdout.write(`\nstart dsh again: dsh --profile ${options.profile}\n`)
    process.stdout.write('annotations are off; every other plugin is untouched and the stored data is untouched\n')
  }
}
