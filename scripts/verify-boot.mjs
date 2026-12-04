// Boot smoke: does this plugin actually activate inside a real `dsh web`?
//
// Every other gate runs the plugin in a process the tests control. This one does what a user
// does — a throwaway DSH home, the sanctioned install path, a real headless server — and then
// reads the plugin's own readiness marker. It is the only check that would have caught the
// two DSH-upgrade regressions before a human noticed: an entry that stays `pending` on a
// missing service, or a Host half that opens its domain but never finishes applying.
//
// Run: node scripts/verify-boot.mjs [--dsh <command>] [--keep] [--timeout <seconds>]
//
// `--keep` leaves the temporary home in place for inspection and prints its path. No `--keep`
// means it is removed, so repeated runs cannot accumulate state.
//
// Cross-platform by construction: `dsh` is spawned through a shell (it is `dsh.cmd` on
// Windows), and the child is killed as a tree on Windows where a server keeps grandchildren
// alive. Requires `dsh` on PATH; if it is missing this exits 2 — "could not verify", which is
// not the same as a failure and must not be reported as one.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).name
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const valueOf = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 || args[index + 1] === undefined ? fallback : args[index + 1]
}

const DSH = valueOf('--dsh', 'dsh')
const KEEP = flag('--keep')
const TIMEOUT_SECONDS = Number(valueOf('--timeout', '90'))
/**
 * Install from the public registry instead of the checkout.
 *
 * This is what a user actually installs, and it is a different artefact from the working tree:
 * the tarball has only the `files` whitelist, no `.git`, and a `link:` dependency is not
 * involved. Running the boot smoke against the published package is the only way to know the
 * shipped thing activates, not just the directory it was built from.
 */
const FROM_REGISTRY = flag('--from-registry')
const INSTALL_SPEC = FROM_REGISTRY ? PACKAGE_NAME : PACKAGE_DIR

const results = []
const record = (name, ok, detail) => results.push({ name, ok: ok === true, detail })

/** Run a command to completion, capturing both streams as one string. */
// One command string rather than an args array: shell mode concatenates arguments without
// escaping, and Node deprecates the array form for exactly that reason.
const run = (commandLine, env) => spawnSync(commandLine, {
  encoding: 'utf8',
  shell: true,
  env,
})

// ── reachability ────────────────────────────────────────────────────────────
const probe = run(`${DSH} --help`, process.env)
if (probe.error !== undefined || probe.status === undefined) {
  process.stderr.write(`verify-boot: cannot run "${DSH}"; put the harness CLI on PATH (${probe.error?.message ?? 'no status'})\n`)
  process.exit(2)
}

// ── a throwaway home ────────────────────────────────────────────────────────
// Its own home, always: installing into the developer's real profile would rewrite the
// bundles list they are working with, and a boot smoke must be unable to do that.
const home = mkdtempSync(join(tmpdir(), 'dsh-boot-home-'))
const smokeDir = mkdtempSync(join(tmpdir(), 'dsh-boot-smoke-'))
const marker = join(smokeDir, 'host-loaded.json')
const env = {
  ...process.env,
  DSH_HOME: home,
  // Keeps this run from overwriting the marker the developer's own `npm run runtime` reads.
  DSH_INLINE_ANNOTATIONS_SMOKE_DIR: smokeDir,
}
process.stdout.write(`verify-boot: home ${home}\n`)

// ── the sanctioned install path ─────────────────────────────────────────────
const install = run(`${DSH} plugin --profile web add "${INSTALL_SPEC}"`, env)
record(
  FROM_REGISTRY ? 'the published package installs into a fresh profile' : 'the plugin installs into a fresh profile',
  install.status === 0,
  install.status === 0 ? '' : (install.stderr || install.stdout || '').slice(-300),
)

const manifestPath = join(home, 'profiles', 'web', 'package.json')
let bundles = []
if (existsSync(manifestPath)) {
  try {
    bundles = JSON.parse(readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles ?? []
  } catch (error) {
    record('the profile manifest is readable JSON', false, String(error?.message ?? error))
  }
}
record('the profile lists this package as a bundle', bundles.includes(PACKAGE_NAME), bundles.join(', '))
record('the profile carries the web bundle', bundles.includes('@deepseek-ai/dsh-web-app'), bundles.join(', '))

// ── boot it headlessly ──────────────────────────────────────────────────────
const child = spawn(`${DSH} web --no-open --port 0`, { env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
let stdout = ''
let stderr = ''
child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')
child.stdout.on('data', (chunk) => { stdout += chunk })
child.stderr.on('data', (chunk) => { stderr += chunk })

const killTree = () => {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      child.kill('SIGKILL')
    }
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const deadline = Date.now() + TIMEOUT_SECONDS * 1000
let state = null
while (Date.now() < deadline) {
  if (existsSync(marker)) {
    try {
      const parsed = JSON.parse(readFileSync(marker, 'utf8'))
      if (parsed.stage === 'ready' || parsed.stage === 'inert' || parsed.stage === 'failed') {
        state = parsed
        break
      }
    } catch {
      // Half-written file: read it again on the next tick.
    }
  }
  if (child.exitCode !== null) break
  await sleep(250)
}

// The marker is written while the Host half applies — BEFORE the server prints its URL — so
// readiness alone is not enough: wait for the URL too, or the check races the very line it
// is looking for. (Observed: readiness at ~2s, URL a moment later.)
let urlMatch = null
const urlDeadline = Date.now() + 15000
while (Date.now() < urlDeadline) {
  urlMatch = stdout.match(/https?:\/\/[^\s]+/)
  if (urlMatch !== null || child.exitCode !== null) break
  await sleep(200)
}

record('`dsh web` kept running', child.exitCode === null, child.exitCode === null ? '' : `exited ${child.exitCode}: ${(stderr || stdout).slice(-300)}`)
record('it printed the URL to open', urlMatch !== null, urlMatch === null ? stdout.slice(-200) : urlMatch[0].replace(/\?token=.*/, '?token=…'))
record('the Host half reported readiness', state !== null && state.stage === 'ready', state === null ? `no marker within ${TIMEOUT_SECONDS}s` : `stage ${state.stage}${state.error === undefined ? '' : `: ${state.error}`}`)
if (state !== null) {
  record('it opened its storage domain', state.domainOpened === true, `rows ${state.rows}`)
  record('it registered every endpoint', state.methods === 9, `methods ${state.methods}`)
}

// ── the route answers, unauthenticated, as the browser half expects ─────────
if (urlMatch !== null && child.exitCode === null) {
  const origin = new URL(urlMatch[0]).origin
  try {
    const response = await fetch(`${origin}/inline-annotations/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'ping', payload: { sessionId: 'boot-smoke', at: Date.now() } }),
      signal: AbortSignal.timeout(8000),
    })
    const body = await response.json()
    record('the RPC route answers in the booted server', response.ok && body?.ok === true, `HTTP ${response.status}`)
    record('the reply names the storage file', typeof body?.value?.storage === 'string' && body.value.storage.endsWith('inline_annotations.json'), body?.value?.storage ?? '(none)')
  } catch (error) {
    record('the RPC route answers in the booted server', false, String(error?.message ?? error))
  }
}

killTree()
await sleep(300)

// ── report ──────────────────────────────────────────────────────────────────
const width = Math.max(...results.map((entry) => entry.name.length))
for (const entry of results) {
  process.stdout.write(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name.padEnd(width)}${entry.detail === '' || entry.detail === undefined ? '' : `  —  ${entry.detail}`}\n`)
}
const failed = results.filter((entry) => entry.ok !== true)
if (KEEP) {
  process.stdout.write(`\nkept for inspection: ${home}\n`)
} else {
  rmSync(home, { recursive: true, force: true })
  rmSync(smokeDir, { recursive: true, force: true })
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed\n`)
process.exit(failed.length === 0 ? 0 : 1)
