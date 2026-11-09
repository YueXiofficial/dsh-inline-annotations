// Run the boot smoke across a range of harness versions, locally.
//
// CI does this on every push, but a contributor without CI access still needs the answer to
// "does this survive the version I am about to upgrade to?". So this installs each requested
// harness into its own temporary prefix — never touching the global install — and runs
// `verify-boot.mjs` against it.
//
// Run: node scripts/verify-compat.mjs [--versions 0.2.1-rc.5,0.2.2-rc.1] [--timeout 120]
//
// Exit code is 0 when every version passes, 1 when one fails. A version that cannot even be
// installed (withdrawn, bad registry state) is reported as `unavailable` and does not fail the
// run by itself — it is a fact about the registry, not about this plugin.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const valueOf = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 || args[index + 1] === undefined ? fallback : args[index + 1]
}

/**
 * The versions worth checking, and why each one is on the list.
 *
 * `accepted` is what the plugin was developed against; `next` is the newest published version,
 * which is the one that will bite a user first; `oldest` exercises the 0.1 compatibility
 * fallbacks in the client half.
 */
const DEFAULT_VERSIONS = ['0.2.1-rc.5', '0.2.2-rc.1', '0.1.0-rc.6']
const versions = valueOf('--versions', DEFAULT_VERSIONS.join(',')).split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
const timeout = valueOf('--timeout', '120')

const run = (commandLine, options = {}) => spawnSync(commandLine, {
  encoding: 'utf8',
  shell: true,
  ...options,
})

const results = []
for (const version of versions) {
  process.stdout.write(`\n=== dsh ${version} ===\n`)
  const prefix = mkdtempSync(join(tmpdir(), `dsh-compat-${version.replaceAll('.', '_')}-`))
  const install = run(`npm install --prefix "${prefix}" --no-save --no-audit --no-fund "@deepseek-ai/dsh@${version}"`)
  const bin = join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'dsh.cmd' : 'dsh')

  if (install.status !== 0 || !existsSync(bin)) {
    process.stdout.write(`  unavailable (install exited ${install.status})\n`)
    results.push({ version, status: 'unavailable', detail: (install.stderr ?? '').split('\n').find((line) => line.trim() !== '') ?? '' })
    rmSync(prefix, { recursive: true, force: true })
    continue
  }

  const smoke = run(`node "${join(PACKAGE_DIR, 'scripts', 'verify-boot.mjs')}" --dsh "${bin}" --timeout ${timeout}`)
  const output = `${smoke.stdout ?? ''}${smoke.stderr ?? ''}`
  const summary = output.split('\n').find((line) => /checks passed/.test(line)) ?? ''
  const failures = output.split('\n').filter((line) => line.startsWith('FAIL'))
  process.stdout.write(output.split('\n').filter((line) => line.startsWith('PASS') || line.startsWith('FAIL') || /checks passed/.test(line)).map((line) => `  ${line}`).join('\n') + '\n')
  results.push({ version, status: smoke.status === 0 ? 'pass' : 'fail', detail: summary.trim(), failures })
  rmSync(prefix, { recursive: true, force: true })
}

// ── report ──────────────────────────────────────────────────────────────────
process.stdout.write('\n=== compatibility matrix ===\n')
for (const entry of results) {
  process.stdout.write(`${entry.status === 'pass' ? 'PASS' : entry.status === 'unavailable' ? 'SKIP' : 'FAIL'}  ${entry.version.padEnd(14)} ${entry.detail}\n`)
  for (const failure of entry.failures ?? []) process.stdout.write(`        ${failure}\n`)
}
const failed = results.filter((entry) => entry.status === 'fail')
process.exit(failed.length === 0 ? 0 : 1)
