// Throwaway probe: confirm how bare imports resolve from this package's real
// path, and whether the profile's own copies are reachable at all.
//
// Why this matters: the plugin is linked into the profile with a directory
// junction, and Node resolves a symlinked module to its REAL path by default
// (no --preserve-symlinks). If that holds, a bare `import 'zod'` inside entry.js
// searches the workspace tree, not the profile's node_modules, and fails.
//
// Run: node scripts/probe-resolution.mjs [profileName]

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const profileName = process.argv[2] ?? 'web'
const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profileManifest = join(home, 'profiles', profileName, 'package.json')

process.stdout.write(`probe anchor (profile): ${profileManifest}\n`)
process.stdout.write(`probe base (this module): ${import.meta.url}\n\n`)

for (const specifier of ['zod', '@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-session', '@deepseek-ai/schemastery']) {
  try {
    await import(specifier)
    process.stdout.write(`bare import OK    ${specifier}\n`)
  } catch (error) {
    process.stdout.write(`bare import FAIL  ${specifier}  —  ${error.code ?? ''} ${String(error.message).split('\n')[0]}\n`)
  }
}

process.stdout.write('\n--- resolution through the profile anchor ---\n')
const require = createRequire(profileManifest)
for (const specifier of ['zod', 'zod/package.json', '@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-storage-domain/package.json']) {
  try {
    const resolved = require.resolve(specifier)
    process.stdout.write(`anchor resolve OK    ${specifier}  ->  ${resolved}\n`)
  } catch (error) {
    process.stdout.write(`anchor resolve FAIL  ${specifier}  —  ${error.code ?? ''}\n`)
  }
}

try {
  const zod = require('zod')
  process.stdout.write(`\nanchor require('zod') OK — keys: ${Object.keys(zod).slice(0, 8).join(', ')}\n`)
} catch (error) {
  process.stdout.write(`\nanchor require('zod') FAIL — ${error.code ?? ''} ${String(error.message).split('\n')[0]}\n`)
}

process.stdout.write(`\nsearch paths for 'zod' from this package:\n`)
for (const p of require.resolve.paths('zod') ?? []) process.stdout.write(`  · ${p}\n`)
