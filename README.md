# dsh-inline-annotations

**Select a sentence inside an answer, ask about it, and the answer opens in its own window — the
main conversation's context grows by zero tokens. The sentence keeps a red underline as the way
back, so the discussion is never lost and never re-pasted.**

<!-- A 20-second recording belongs here (`docs/demo.gif`, no audio, captions only). When it exists,
replace this comment with:
![Selecting a sentence, asking about it, reading the streamed answer, and the underline that stays](docs/demo.gif)
-->

```sh
dsh plugin --profile web add dsh-inline-annotations
```

> `dsh-inline-annotations@0.1.0` is published on npm. Working from a checkout instead? Clone it and
> pass the directory: `dsh plugin --profile web add ./dsh-inline-annotations`.
> [Install](#install) has the details, including what to do when `pnpm` is missing.

> **Windows 11 · DSH 0.2.x.** 0.1.x is not supported; Linux and macOS are untested rather than
> unsupported. See [Compatibility](#compatibility).

> **中文简介**：选中回答里的一句话，就地追问——回答开在自己的小窗，主对话上下文**一个 token 都不增加**，
> 那句话留下一条红下划线作为回到这段讨论的入口。侧栏「批注」可回看、跳转、删除。详见
> [PRODUCT.md](PRODUCT.md)。

Select a phrase in an assistant answer with a normal left-drag, click the
floating button, and an anchored side thread opens with the selection's
paragraph attached. The thread is a mini conversation that never touches the main
conversation's context — it contributes zero tokens to it — and the place you
selected keeps a red underline as the permanent way back.

The sidebar's **批注** entry lists every annotation in the session (quote, rounds, when), jumps
back to any of them, and deletes them two-step. The plugin's own Settings section reports where
its data lives and what it is doing.

**Status: feature-complete, pre-release.** 276 unit tests, three artefact gates
(`verify`, `verify:package`, `verify:boot`) and a compatibility matrix pass; the flow has been
verified end to end against the live harness — real provider calls (`npm run probe:llm`), and a
full pass in real Edge that selects text, opens the thread, types a question, watches the answer
stream, sees the underline on commit, and deletes it (`scripts/probe-browser.mjs --ask`).

Read next: **[docs/DESIGN-NOTES.md](docs/DESIGN-NOTES.md)** for why the plugin is shaped this way,
[PRODUCT.md](PRODUCT.md) for the reader-facing introduction (Chinese, with an English summary),
and [RECOVERY.md](RECOVERY.md) for the plan when a boot fails because of this plugin.

Answers now render as Markdown through the shell's own `MarkdownText` — the same
renderer the transcript uses, reached from this hand-written bundle through the
shell's static registry. See [Rendering an
answer](#rendering-an-answer).

The Host half was afterwards hardened so that a harness update can never stop `dsh`
from starting — see [Why this plugin can never stop `dsh` from
starting](#why-this-plugin-can-never-stop-dsh-from-starting). **That hardening is in
the files but not in the running process until the next `dsh web` restart.**

> **After any Host-half edit, `dsh web` must be restarted before the feature
> works.** The browser half is served straight from disk and hot-reloads, so a
> page can be running newer code than the process answering it. Sending a
> question in that state fails with a message that says so.

### Batch 2 known limitations

- **A stopped or failed round disappears from the thread.** Only a completed round
  is stored, so showing an incomplete one as part of the conversation would invent
  history the model never saw. The question returns to the input box instead. The
  exception is a round the model *did* finish that storage refused: its text stays
  readable, marked as unsaved.
- **A commit failure costs one extra model call to retry.** The retained text is
  shown, but re-sending re-asks rather than re-saving.
- **One request carries up to 2000 output tokens.** That is this plugin's ceiling,
  not the session's; `maxTokens` and `stop` from the session header are deliberately
  not forwarded (the first is replaced by the cap above, the second would truncate
  an explanation).

### Carried over from batch 1

- **A selection that spans two blocks is refused.** `captureSelection` requires the
  whole selection inside one prose block, so the floating button simply does not
  appear for a cross-block drag. Refusing is deliberate — an anchor that cannot be
  re-found is worse than no anchor — but it is narrower than the agreed behaviour,
  where the *attached context* covers every block the selection touches. Making the
  selection itself span blocks is tracked for batch 3.
- **Underline layering is per block.** Two overlapping annotations in different
  blocks never stack, which is correct, but a wrapped underline inside one block
  is layered by text offset rather than by line.
- **The diagnostics live in Settings, not on the page.** They used to be a floating card
  toggled from the sidebar entry, which made the most prominent control a developer surface and
  put a second panel over the transcript. Settings → 批注 now carries the resolution status,
  `msgId`, offsets, block hash and the running log, and the sidebar entry opens the reader's
  annotation index instead.

### Four defects found by reviewing the glue before running it

The browser glue cannot be unit-tested, so it was re-read against its own
assumptions. Four real defects came out of that pass, all fixed:

1. **Layering used pixel spans**, which mis-stacks a wrapped underline whose first
   and last rects cover unrelated parts of the line. It now layers by text offset
   within each block, which is what `assignLayers` is actually written for.
2. **Clicking the create button wiped its own anchor.** Pressing the button
   collapses the selection, and the `pointerup` that precedes the click cleared
   the stored candidate. The failure path no longer clears a candidate, and the
   button prevents the default that collapses the selection.
3. **The observer was attached only if the scrollport already existed** when the
   plugin applied — the shell can mount before a session does, so it would never
   attach. Observation is now lazy and re-attached when the transcript appears.
4. **`ensureObserver` was defined but never called**, which would have made fix 3
   inert.

## What is left

Nothing here is a defect; each item is a known, deliberate boundary. Ordered by how
much it affects reading, which is the only ordering that matters for this feature.

| Item | State |
|---|---|
| **A selection spanning two blocks is refused**, so no button appears | Deliberate: an anchor that cannot be re-found is worse than no anchor. Attaching multi-block *context* is a different, smaller change |
| **No "start over"** | Interaction completeness; does not block use. ("Start over" would clear a thread's rounds while keeping its anchor) |
| **Unread indication is not implemented, and is not worth implementing as specified** | Measured, not assumed: the commit marks every round seen as it lands (`appendRound(..., { markSeen: true })`), and the client never calls `markSeen`, so `seenRounds > rounds.length` is impossible by construction. An indicator reading that flag could never light up. Making it meaningful means moving "seen" from the commit to the render, and what would then trigger it is a reload mid-generation or two tabs on one session |
| **No i18n** | The UI is Chinese-only. `dsh-client-locale` accepts an out-of-tree namespace (checked), so this is available work rather than a blocker |

Done in this batch, for the record: the token indicator now shows what each round cost
(with the cache-reuse share as its own number), the popup can be resized, and stacked
annotations are told apart by a chooser instead of by guessing. A resize belongs to the
window it was made on — minimizing keeps it, closing discards it — and nothing about
window geometry is written to storage.

Since then, the corner became findable and the window stays reachable: the grip is drawn
(12px of diagonal strokes in a 26px target), a minimized popup can be widened from its
right edge, and the engine pulls a window up once it knows how tall it rendered, so the
input box cannot end up below the bottom edge. Position is remembered per annotation for
as long as the page lives — reopening the same thread returns it to where it was put, a
different annotation still opens beside its own words, and a reload forgets all of it.

Operational facts worth carrying forward:

- **Any Host-half edit needs a `dsh web` restart.** The browser half hot-reloads; the
  Host half does not. A page newer than the process it talks to says so in the error
  it shows, rather than reporting `unknown-method` and leaving the reader guessing.
- **After any prompt edit, run `npm run probe:fidelity`.** Prompt behaviour is the one
  thing unit tests cannot hold, and that probe reproduces the single failure this
  project has observed and decides by shape whether it came back.
- The store holds tombstones from probing, plus three throwaway `probe-…` session
  rows. Deleting `$DSH_HOME/storages/inline_annotations.json` while `dsh web` is
  stopped clears all of it — including every underline, so only worth doing when no
  existing annotation is wanted.

## Rendering an answer

The answer is rendered by the shell's own `MarkdownText`, not by a renderer written
here. That is not laziness: it is the same component the transcript uses, so a code
block in the popup looks like a code block in the conversation, it handles GFM, TeX
and unsafe-HTML stripping already, and its parser is built for exactly this case —
while streaming it freezes all but the trailing two blocks and re-parses only the
tail, which is what a 150 ms poll needs.

Getting there took three findings, each of which would have produced a
plausible-looking wrong result:

1. **The atom package is not a client plugin.** `dsh-client-ui-primitives` has no
   `dsh.client`, no boot-graph row and no `lib/client.js`, so the module loader's
   "graph row" branch cannot serve it. It resolves through the **shell's static
   registry** instead — the shell builds one object mapping `react`,
   `react-dom`, `@deepseek-ai/cordis`, `@deepseek-ai/dsh-client-ui-primitives` and a
   few more to already-bundled modules. That is why the harness's own
   `dsh-client-ui-conversation` bundle can `require` it too, and why a hand-written
   bundle can.
2. **`MarkdownText` is a `React.memo` object, not a function.** So
   `typeof value === 'function'` rejects the real renderer and silently falls back to
   plain text — the feature would simply not exist, with nothing to see in the logs.
   `isComponentType` duck-types the `$$typeof` symbol instead, and the diagnostics
   card reports which path was taken so the difference is observable.
3. **Three theme tokens had to be pinned.** The popup is deliberately not themed, but
   `MarkdownText`'s code surfaces are: in the light theme inline code is
   `rgb(235,238,242)` while the popup inherits white text — a distance of **32** out
   of 765, i.e. invisible. Pinning to the static palette gives `rgb(44,44,46)`, a
   distance of 631, in both themes. The static scale is theme-independent by
   construction, so the pin is expressed as `var(--dsw-static-neutral-bluish-850)`
   rather than a literal colour that could drift.

Two smaller rules follow from the component's own contract. `codeLabels` must keep
one identity across renders — the package is cordis-free, so copy-button labels
arrive as props, and a fresh object per render discards the streaming cache — so it
is a module-level frozen constant. And the answer's wrapper drops `white-space:
pre-wrap`, because `white-space` is inherited and would turn Markdown's soft line
breaks into hard ones; the plain-text fallback keeps it, which is why the wrapper
style depends on which renderer is live.

## Why this plugin can never stop `dsh` from starting

An out-of-tree plugin is a boot dependency, and the failure is not graceful. This
was measured against the running harness — `dsh` exited 1 before the app ran in all
three cases:

| the plugin's failure | what `dsh` prints |
|---|---|
| a package it imports is gone | `plugin tree failed to load: failed to import loader entry …` |
| `apply` throws | `plugin tree failed to load: failed to apply loader entry …` |
| `inject` names a service that never arrives | `plugin tree failed to load: dsh: 1 entry did not activate` / `<plugin>: pending (waiting for service: …)` |

The mechanism is in `dsh-app-boot`: after the tree settles, `assertEntriesLoaded`
rejects any enabled entry with no fiber, `assertEntriesActivated` rejects any entry
that failed or is still pending, and `boot` rethrows the lot as
`plugin tree failed to load`. `bin.js` awaits `runProfile` at the top level, so the
process exits. There is no isolation and no fallback.

So a harness update that renames one seam would not break *annotations*; it would
break **`dsh`**. Three rules follow, and `entry.js` is shaped by them:

1. **Nothing is resolved at import time.** `buildRuntime()` runs inside `apply`, so
   a renamed `@deepseek-ai/dsh-storage-domain` or `@deepseek-ai/dsh-llm` cannot turn
   this file into a module that fails to import.
2. **`apply` never throws.** Every seam — resolving the packages, opening the
   domain, getting the table handle, registering the route — is caught, and a
   failure ends in a normal return after recording `stage: 'inert'` in the smoke
   marker. The gate reports that as a stand-down, distinct from a crash, with the
   failing seam and the original message attached. A dead feature is a much smaller
   loss than a harness that will not boot.
3. **`inject` names only what `apply` itself needs** — `storageDomain` and
   `webServer`. `sessions` and `llm` are read through `ctx.get` at call time,
   because they are needed only while answering a question, and an `inject` that
   cannot be satisfied is a boot failure rather than a degraded plugin. Their
   absence now costs one error message in the popup.

What is deliberately *not* covered: a renamed `storageDomain` or `webServer` still
stops the boot, because Cordis's `inject` is the only supported way to wait for a
service, and reading them early instead would make the plugin inert on a working
harness. That residual is narrow, and its error message names the exact service.

If it ever happens before the hardening is loaded, the escape is to remove the
plugin from the profile: drop `dsh-inline-annotations` from `dsh.profile.bundles` in
`$DSH_HOME/profiles/web/package.json`, or delete the junction at
`$DSH_HOME/profiles/web/node_modules/dsh-inline-annotations`. The error names the
plugin it is refusing to start without, so there is nothing to guess.

Reproducing the measurement needs a throwaway profile, because a real one must not
be broken to test it: `.probe/failing-plugin/` fails on demand in whichever of the
three ways `PROBE_FAIL` selects, and `.probe/broken-overlay.yml` inserts a row
naming a package that cannot resolve.

## Layout

| Path | Role |
|---|---|
| `package.json` | `dsh.client` (browser half) + `dsh.bundle.patch` (profile layer) declarations |
| `entry.js` | Host half (ESM, cordis plugin) |
| `lib/client.js` | Browser half, hand-written bundle, no build step |
| `lib/anchor-core.mjs` | Host-side anchor logic: markdown → matching key with a source-offset map, plus fingerprint resolution and its degrade ladder |
| `lib/resolve-package.mjs` | Resolves shared packages (`zod`, the storage seam) through an explicit anchor — required because this package is reached through a junction |
| `lib/domain-spec.mjs` | The storage-domain declaration, its record schema, and the pure row transitions |
| `lib/rpc-methods.mjs` | The wire contract: endpoint names, request validators, dispatch allowlist |
| `lib/local-rpc.mjs` | The plugin's own HTTP route: trust fence, body cap, wire envelope |
| `lib/host-handlers.mjs` | The endpoint logic, independent of its carrier |
| `lib/prompt.mjs` | Prompt assembly: the system prompt, the attached-paragraph framing, and the prefix-stability property the whole cost argument rests on |
| `lib/llm-call.mjs` | Route resolution from the session's own request header, and message assembly through the harness's own constructors |
| `lib/generation.mjs` | The in-flight answer registry: one job per span, the concurrency cap, commit-before-done, abort-discards |
| `lib/session-read.mjs` | The single definition of "the text an anchor's offsets refer to", plus the assistant-message projection the anchor core consumes |
| `cordis.patch.yml` | The profile layer that inserts the Host plugin entry |
| `PRODUCT.md` | What the feature is for, how to use it, what it costs, and its limits — written for a reader, not a maintainer |
| `RECOVERY.md` | The plan for the one moment this repository cannot otherwise help with: `dsh` refusing to start because of this plugin. Readable with no working harness, and both recovery paths are verified |
| `disable-plugin.yml` | The `--patch` overlay that disables this plugin's single loader row without uninstalling anything |
| `ACCEPTANCE.md` | The batch checklists: what to do, what to expect, and which layer a failure points at |
| `scripts/install-profile.mjs` | Idempotent install: junction + `dsh.profile.bundles` registration |
| `scripts/profile-plugin.mjs` | `status` / `off` / `on` for the profile manifest — for when `dsh` will not start and hand-editing JSON is the last thing anyone should attempt |
| `scripts/verify-install.mjs` | Install gate (20 checks) |
| `scripts/verify-compose.mjs` | Read-only reproduction of `--dump-config`, parsing every bundle layer |
| `scripts/probe-resolution.mjs` | Diagnostic: shows what resolves from which anchor |
| `scripts/probe-boot-graph.mjs` | Diagnostic: reads the live `window.__DSH_BOOT__` the GUI serves |
| `scripts/probe-llm-call.mjs` | Post-restart acceptance: two real rounds through a real provider, then cleans up |
| `scripts/probe-prompt-fidelity.mjs` | Reproduces the one observed prompt failure on demand, and decides by shape whether it recurred |
| `scripts/verify-runtime.mjs` | Post-restart gate: did both halves actually load |
| `tests/anchor-core.test.mjs` | Anchor-core unit tests |
| `tests/domain-spec.test.mjs` | Storage declaration and record-algebra tests |
| `tests/rpc-methods.test.mjs` | The wire contract, including the dispatch allowlist |
| `tests/prompt.test.mjs` | Prompt assembly, including the strict-prefix property across rounds |
| `tests/llm-call.test.mjs` | Route resolution and request assembly, against the harness's real message constructors |
| `tests/generation.test.mjs` | The answer registry: dedupe, cap, abort, every finish reason, failed writes |
| `tests/host-entry.test.mjs` | The plugin's shape and its whole HTTP surface, driven end to end |
| `tests/popup-model.test.mjs` | The side thread's pure state algebra, lifted out of the shipped bundle |
| `tests/client-core.test.mjs` | Browser anchor logic, lifted out of the shipped `lib/client.js` |
| `tests/client-bundle.test.mjs` | Executes the real bundle under stubs, drives the popup engine, and renders its overlay with the harness's own React |
| `tests/local-rpc.test.mjs` | The HTTP fence and wire envelope |
| `.smoke/host-loaded.json` | Startup marker written by the Host half at apply time; scaffolding, removed in batch 3 |

## Gates

```sh
npm test               # unit tests for both halves
npm run verify         # install + composed-tree + packed-artefact gates (before a restart)
npm run runtime        # did both halves load (after a restart)
npm run verify:package # what a published tarball actually contains, and that it loads
npm run verify:boot    # install into a throwaway home, boot headless, assert it activates
node scripts/verify-boot.mjs --from-registry   # the same, installing the published package
npm run verify:compat  # the boot smoke across several harness versions
npm run probe:llm      # two real model calls through the live Host, then cleans up
npm run probe:fidelity # does the prompt still refuse to invent code (one call)
```

`npm run verify:package` packs a real tarball, extracts it into a temporary directory and
loads the plugin **from there**. `files` is a claim and `--dry-run` only shows what npm would
include; the failure worth catching is a file the runtime needs but the list omits, and only
running the artefact finds that. It also asserts the public exclusions (no probe screenshots,
no smoke marker, no development log, no tests) and that `Config` survives packing.

`npm run verify:boot` does what a user does: a throwaway `DSH_HOME`, the sanctioned install
path (`dsh plugin --profile web add`), a headless `dsh web --no-open --port 0`, then the
plugin's own readiness marker and one RPC round trip. It takes a few seconds and never touches
the developer's profile or smoke marker.

Add `--from-registry` (`node scripts/verify-boot.mjs --from-registry`) to install the
**published** package instead of the checkout. Those are different artefacts — the tarball carries
only the `files` whitelist and no `.git` — so this is the check that the thing on npm activates,
rather than the directory it was built from.

`npm run verify:compat` installs each requested harness into its own temporary prefix — never
the global one — and runs the same smoke against it. That is the local version of the CI
`boot` job, and the answer to "does this survive the version I am about to upgrade to".

**What no gate covers:** the browser interaction itself (selection → underline → popup). It
needs a real browser and a conversation with prose to select, so CI covers the client
*contracts* instead, through `tests/client-bundle.test.mjs` with version-shaped stubs — the
check that caught both DSH 0.2 regressions (moved session store, renamed renderer prop).

## Compatibility

**Platform: Windows only, for now.** Every verified run happened on **Windows 11**, and that is the
only claim this file makes. The Host half is plain Node ESM and the installer has a POSIX branch,
but neither has ever been executed on Linux or macOS — so "it should work" is exactly the kind of
statement this project tries not to make. On another platform the honest result is either a
working install or a bug report; nothing in between has been observed.

| Harness | Status |
|---|---|
| `0.2.1-rc.5` | developed and accepted against; the CI default |
| `0.2.2-rc.1` | boot smoke passes — the next upgrade should not break the Host half |
| `0.1.x` | **not supported.** Verified on `0.1.0-rc.6`: the plugin activates (`stage: ready`, domain open, all nine endpoints), but that generation's own `dsh web` exits with `user patch-layer watching requires the Cordis HMR service` — reproduced on a clean profile with **no plugin installed**, so the harness itself cannot serve there on Node 24. CI does not test it: fourteen minutes to reproduce a failure that is not this plugin's |

The harness moves fast: 0.1 → 0.2 alone moved the current-session store and renamed a Markdown
renderer prop, and both broke this plugin until fixed. If a release breaks something, the
annotations section in Settings, `npm run runtime` and [RECOVERY.md](RECOVERY.md) are the shortest path back.

`npm run runtime` reports each check as PASS, FAIL or **PENDING**, and PENDING is
the honest answer before a restart: it is not a failure and exits 0. A real
failure exits 1. It reads the Host smoke marker, the storage-domain file, and the
boot graph the GUI serves, so batch 0 can be judged from evidence rather than by
looking at the screen.

One of its checks exists for a reason worth stating: **being served a bundle is
not the same as running it.** A plugin that throws while applying is invisible
from the Host, and the boot graph would still name it. So the browser half calls a
`ping` endpoint as it applies, and the Host records the receipt — the only check
that exercises Client→Host transport in both directions. That receipt lives in the
same smoke marker, which the Host **overwrites** on every boot precisely so a
field left by an earlier process cannot satisfy the check.

Because a test that pinged into that marker would make this gate report a false
pass, the marker directory is overridable
(`DSH_INLINE_ANNOTATIONS_SMOKE_DIR`), and `tests/host-entry.test.mjs` points it
at a temp directory.

Both gates are meant to be run **before** asking for a restart, because the two
failure modes they catch both take `dsh web` down at boot rather than showing up
as a broken feature: a malformed patch layer, and a profile manifest that no
longer parses.

Run test files **directly** (`node tests/anchor-core.test.mjs`) rather than
through `node --test`. The runner spawns a child process per file with piped
stdio, which a restricted sandbox refuses with `EPERM`; executing the file
in-process runs the same assertions without the spawn.

## Two coordinate spaces

Worth stating in the README because it is the part of the design most likely to
be mistaken for over-engineering:

- **source space** — offsets into the immutable `assistant/message` text block.
  Stable by contract, which is why identity lives here.
- **DOM space** — the visible text the reader selected, which is *not* the same
  string: markdown markers, link destinations, list bullets, table pipes and
  image alt text are consumed or replaced by the renderer. Geometry lives here.

`lib/anchor-core.mjs` bridges them by normalizing the source into a matching key
while recording, for every surviving character, the source index it came from.
A quote the reader selected from the rendered text — a string that may not occur
in the source at all — is folded the same way and matched in key space, so the
match converts back into exact source offsets. Resolution reports `resolved`,
`degraded`, `ambiguous` or `notfound`; only the first two draw an underline, and
`ambiguous` deliberately draws nothing rather than risking the wrong span.

## Where annotations are stored, and why not in the session log

Deleting a thread leaves a tombstone so the record stays auditable, and a tombstone
is **removed outright 24 hours after `revokedAt`**. The sweep runs on the write path
only — `store` is the single funnel every write goes through, so there is no timer,
nothing fires while a reader is mid-thread, and a session nobody writes to simply
keeps what it had. The instant is already in the record, so this needed no schema
change and no migration.

The retention window replaces the earlier "tombstones are permanent" stance, on
measurement: on the live store 42 tombstones held **38 KB of a 59 KB file — 64%** —
while the two annotations still in use held 4 KB. Keeping a deleted thread's text
forever is not what a reader who deletes it is asking for. The window is deliberately
a working day long so a mistaken delete is still visible in the file, and the
comparison is `< ttl`, so a tombstone exactly 24 hours old is already gone.

The obvious home for durable, session-scoped, model-invisible data is the
session log itself: append-only, replayed on resume, and an event with no
`surfaceOp` produces no message and therefore costs zero tokens. That route is
**closed**, and the reason is worth recording because it is not obvious from the
README's summary.

`dsh-session-persistence` refuses to interpret a log containing an event type it
does not know, unless the writer marked that event `ignorable`:

```js
if (KNOWN_SESSION_EVENT_TYPES.has(event.type) || event.ignorable === true) continue
throw … `contains event type "${event.type}" … unknown to this harness and not marked ignorable; refusing to interpret the log`
```

`KNOWN_SESSION_EVENT_TYPES` is a generated constant listing in-repo event types;
its own comment says out-of-repo plugin events are outside it by construction and
that a registration surface is deferred. And `session.append(type, data, …opts)`
builds its envelope from `sourceEventSeqs` and `surfaceOp` only — there is **no
path for a plugin to attach `ignorable`**. So a plugin-written event would make
that session refuse to load *even with the plugin installed*. One annotation
would brick the conversation.

Instead the plugin uses the storage seam the harness does expose, and which this
profile already mounts:

```
- id: storage          name: '@deepseek-ai/dsh-storage'
- id: storage-json     name: '@deepseek-ai/dsh-storage-json'   root: !!js dshHomePath('storages')
- id: storage-domain   name: '@deepseek-ai/dsh-storage-domain'
```

State lives in `$DSH_HOME/storages/inline_annotations.json`, shaped exactly like
the harness's own sidecar precedent (`dsh-message-feedback`): **one row per
session**, keyed by session id, with the annotations inside the row. Reads are
synchronous from memory; writes serialize on one per-domain chain and reach the
backend before memory changes.

Two consequences follow, and both are deliberate:

1. **There is no session projection.** Projections are driven by committed
   session events, and annotations are no longer session events, so the browser
   reads them over a package-private `harness.handle` RPC instead. Anchor
   identity still comes from the session log — read-only — which is where the
   immutable-message guarantee lives.
2. **Write-time validation is this plugin's job.** `KvTable.put()` does not
   validate; the schema is applied only on the load path. A record that cannot be
   parsed makes the whole domain refuse to open on the next boot, so
   `lib/domain-spec.mjs` validates against the *same schema object* the facility
   uses at load. `tests/domain-spec.test.mjs` also asserts that every valid row
   survives `JSON.parse(JSON.stringify(row))` unchanged, because the medium is
   JSON.

The upside is that the irreversible risk this design first carried is gone
entirely: nothing is ever appended to a session log, so `ignorable` never
matters.

## Languages

The reader-facing surface follows the harness language: the create button, the sidebar entry,
the annotation index, the thread chrome, the chooser, the usage line, the code-block labels and
the Settings section are registered with `ctx.locale` under the `inline-annotations` namespace in
**Chinese and English**, and a language switch in the harness re-renders an already-open popup.

Chinese doubles as the **fallback**. `ctx.locale` belongs to another client plugin, so a
harness where it is missing — or an older one — still gets a working UI in Chinese rather than
raw keys.

**The annotations section in Settings is deliberately not translated.** It is a debug surface for whoever
reports a bug; its strings are interleaved with identifiers such as `block 1a2b3c4d` and
`session-…`, and translating them would be churn for a reader who does not exist. The same goes
for the `note()` log lines the card shows.

## Configuration

The plugin exports a `Config` schema, and the harness validates the loader row's `config`
against it before `apply` runs. That makes the profile's `cordis.yml` row the settings
entry point — or a `--patch` overlay that only sets `config:`:

```yaml
- id: inline-annotations
  config:
    maxAnswerTokens: 1200   # default 2000
    contextChars: 1200      # default 2000
    stateDir: ''            # default: .smoke/ beside entry.js
```

| Field | Default | What it bounds |
|---|---|---|
| `maxAnswerTokens` | `2000` | One answer's output. This is the per-round cost ceiling; the session's own `maxTokens` is deliberately not forwarded, because a coding-agent budget would truncate an explanation |
| `contextChars` | `2000` | The captured paragraph attached to a question, in characters. Clamped on the Host side, and the clamp is disclosed to the model. **Pasted material is never truncated** — see [The side thread](#the-side-thread) |
| `stateDir` | `''` | Where the diagnostics marker (`host-loaded.json`) is written. Set it when the install directory is read-only (pnpm's store, Nix, a container image) |

Every default equals the value that was hardcoded before the setting existed, so an
untouched install behaves exactly as it did.

**There is no storage-path setting, and that is not an omission.** The storage facility
routes a domain to a backend by name, and the JSON backend owns one root for the whole
process, so a per-plugin data directory cannot be expressed from inside a plugin. The data
therefore lives at `$DSH_HOME/storages/inline_annotations.json`; to move it, configure that
backend's `root` — which moves every JSON-backed plugin. The resolved location is reported
in the Settings section so it never has to be guessed.

## Bare imports need an explicit anchor

This package is linked into the profile with a directory junction, and Node
resolves a symlinked module to its **real** path by default. A bare
`import 'zod'` inside this package therefore searches the workspace tree and
fails with `ERR_MODULE_NOT_FOUND`, even though the profile has zod installed.
`scripts/probe-resolution.mjs` demonstrates it.

`lib/resolve-package.mjs` resolves through explicit anchors instead, in order:
the running CLI entry, every harness found on PATH, then every profile whose
manifest lists this plugin. The harness installation wins over the profile on
purpose, so shared packages come from the running installation — zod is a real
example, since the profile has `3.24.1` hoisted by an unrelated plugin while the
harness ships `4.4.3`.

## How the browser half gets activated

Declaring `dsh.client` is not enough to make a bundle run. The Node half of the
client-module system composes `window.__DSH_BOOT__` from every enabled loader
entry that declares `dsh.client`, and `dsh-client-modules` builds each row as
`graphRow(entryName, revision, inject, immediately)`.

Whether a row with **neither** `inject` nor `immediately` ever activates is not
answerable from the readable source — the shell that consumes the graph is
minified. So it was read off the live graph instead
(`npm run probe:boot`), over all 39 rows of a working installation:

| shape | rows | activates? |
|---|---|---|
| non-empty `inject`, no `immediately` | 30 (incl. `dsh-vision-router`, an out-of-tree plugin) | yes, through its edges |
| empty `inject` | 9 — **all** with `immediately: true`, zero exceptions | yes, because the row is immediate |
| no `inject` field at all | 0 | — |

The convention is therefore: **a row is a root nothing else pulls in unless it
either has edges or is immediate.** This package originally declared
`dsh.client: { platform: 'web' }` — no edges, not immediate — which would have
produced a row that never activates, i.e. a browser half that silently does
nothing. It now declares the module it actually `require`s, plus the immediate
flag:

```json
"dsh.client": {
  "platform": "web",
  "inject": ["@deepseek-ai/dsh-client-ui-primitives"],
  "immediately": true
}
```

`verify-install.mjs` asserts the rule (non-empty `inject`, or `immediately`), so a
later edit cannot quietly reintroduce the silent no-op.

## Prose blocks and the underline

Underline placement walks up from the selection's own node to the nearest block
element, so the set of tags it recognises is load-bearing. That set was checked
against the real renderer rather than assumed: `MarkdownText` is an mdast → React
pipeline whose mapping is `paragraph → p`, `blockquote → blockquote`,
`listItem → li`, `heading → h1…h6`, `code → pre`/`code`, tables → standard table
elements. One residual uncertainty is recorded rather than hidden: a fenced block
renders through the `CodeBlock` primitive, so the tag relied on is the `pre`
inside it, not one this plugin can see declared.

### Why the underline is red, and 2px

Both were measured rather than chosen by taste, after the reader reported that green
was not eye-catching. Contrast against the transcript, using the palette's own
resolved values:

| candidate | on the light background | on the dark one |
|---|---|---|
| `state-success-primary` (green, previously) | **2.28** | 6.89 |
| `state-error-primary` (red, now) | **4.50** | 4.77 |
| `state-warn-primary` (amber) | 2.15 | 7.31 |
| `state-business-primary` (blue) | 4.23 | 5.91 |

Two things fall out of that table. The old green sat below **3:1**, the threshold a UI
component needs, on the light background — so "not eye-catching" was a fact, not an
impression. And it resolved to the *same* `green-500` in both themes, never tuned for
the dark surface at all, while red adapts (`red-600` light, `red-400` dark). Amber,
despite the best dark-theme number, is the worst candidate in the light theme.

The 1px line was the other half of the problem: at that weight even a high-contrast
hue is a hairline. The band is now 4px carrying a **2px** border — 3px starts to read
as a rule rather than an underline — and the stacking offset moved to 3px per layer so
overlapping annotations stay distinguishable.

The one cost is semantic: this app also uses red for failures, so a red underline can
read as "this text is wrong". Exactly one other palette colour clears 3:1 in both
themes — `state-business-primary` (blue), which additionally matches what the
underline really is: a clickable way back. Switching is the single `UNDERLINE_COLOR`
line, and `scripts/probe-browser.mjs --ask` asserts the live colour in both themes, so
a swap is verified rather than assumed.

### Relocating is not measuring

The underline pass is split in two, and the split is what keeps scrolling cheap:

- **Relocation** finds, for each live annotation, the element and the character
  offsets it covers. It hashes the collapsed text of every block — once per block,
  not once per annotation — which makes it the expensive half.
- **Measurement** turns those cached locations into rectangles and segments.

Only relocation depends on the DOM's *content*; scrolling and resizing move
rectangles without moving elements. So a scroll re-measures and never re-hashes,
and relocation re-runs only when its inputs change — the annotation set, a
revocation, or a DOM revision the `MutationObserver` bumps on any mutation.
Doing both on every scroll frame would have been O(annotations × blocks) of text
hashing per frame, which on a long transcript is the difference between an
underline layer and a stutter.

Relocation also **refuses ambiguity rather than picking**. A block hash matching
two blocks, or a fallback quote found in several, yields no location and no
underline: the alternative is drawing under the wrong sentence with nothing
anywhere to show for it. `chooseLocation` in the `client-core` region is that rule
in one place, and it is unit-tested — the fallback is consulted only when the
block hash found nothing at all, because block identity is the stronger signal.

### What relocation cannot do: the text may be gone

Relocation can only find a block that is **rendered**. Once the context is compacted, the earlier
messages are no longer on the page, so an annotation anchored to them has source offsets that
still resolve on the Host and nothing to draw under. That is not a bug in the anchor — it is the
one thing a document-anchored annotation cannot survive.

The reader is told rather than left guessing: the annotation index marks such a row 「页面无此段」
with the reason in its tooltip, the discussion still opens (its rounds are stored, not rendered),
and the row carries its own delete button — because before the index existed the only way to reach
delete was the popup, which is exactly the thing that could not be reached.

## The side thread

The popup is where the feature's cost argument is actually won or lost, so its
shape is a design decision rather than presentation.

**The context is chosen before the first round, and then it is fixed.** Four kinds, picked from the
popup's context row:

| Kind | What the model gets |
|---|---|
| This sentence | just the words the reader selected — cheapest, right for "what does this term mean" |
| The paragraph | the block the anchor sits in, the default and the behaviour every earlier version had |
| None | nothing; the question is answered from its own wording |
| Custom | **the onion**: 此段 is the anchor's block and cannot be edited; 上文 and 下文 list the surrounding prose as clickable rows — click a row and everything from it to 此段 (or from 此段 to it) is included |

Custom is deliberately not a paste box. The surrounding text is already on the page, so asking the
reader to copy it would be asking them to do work the plugin can do — and how much context is
enough is their judgement, not a fixed ±1. Composed material has **no cap**: the character count is
on screen and the reader stops when they want to.

The list stops at **the current turn**. The shell stamps every rendered chat node with
`data-chat-turn`, and the candidates are limited to the anchor's own value, because a list that
reaches into yesterday's conversation is one nobody scrolls and cannot place. When the attribute is
absent the limit is skipped rather than guessed, and the region label says which happened
(`本轮` or `全文`) — a count alone cannot tell those two cases apart.

The three regions travel inside the material as labels (`——上文——`, `——此段（读者正在读的）——`,
`——下文——`), and the system prompt explains them: a widened context without labels is one wall of
text in which "this paragraph" has no referent.

The row is read-only once a round commits: that material is now the prefix every later round
reuses, so offering to change it would produce requests that disagree with the stored annotation.
Changing one's mind means deleting the note and starting again — deliberately, because the
alternative is an edit that silently re-sends history.

Two behaviours are worth stating because they are not symmetric:

- **Captured text is capped and the cap is disclosed.** `contextChars` (default 2000) applies to
  the paragraph and the sentence, and when the material is cut the model is *told* it was cut.
  Handing a model a paragraph chopped mid-sentence and letting it reason past the edge is the
  failure this feature exists to prevent.
- **Composed text is not capped at all.** The reader built it by clicking, with the size visible in
  the popup, so the plugin reports the cost above 20k characters instead of deciding for them. The
  Host is told which kind it is (`contextIsCustom`), because the two rules cannot be applied to one
  string.

**A round exists only once it completed.** Nothing is written while an answer
streams: the first completed round creates the annotation and its round in one
write, and a popup closed before that leaves no trace at all. The rendered thread
is therefore made to equal the stored rounds exactly — an unfinished or failed
attempt is held as a *pending* round and reverted, never shown as part of the
conversation. The one exception is a round the model finished and storage refused:
its text stays readable and is labelled as unsaved, because discarding a generated
answer to save a write would cost another model call to get back.

**The request grows by a strict prefix.** The anchored paragraph rides in the
first user message and is never resent; every later round appends. That is what
makes round N+1's request byte-identical to round N's over its whole length, so
the provider's cached prefix still matches. `buildTurns` is pure and
`tests/prompt.test.mjs` asserts the property directly, because losing it would
look completely normal on screen and quietly raise the price of every follow-up.
It also means the paragraph is frozen once round one is sent: the host reads it
from the record, and a client that sends a different one cannot rewrite history.

**The popup's model is the session's model, but not its prompt.** Only
`provider`, `model` and `reasoningEffort` are taken from the session's
`request/header` fold. The session's *system* prompt is the coding-agent prompt —
large, and priced on every round — while an explanation needs a few hundred
characters of instruction, so this plugin carries its own. `maxTokens` is replaced
by this plugin's 2000-token ceiling per round, and `stop` is dropped because the
loop's stop sequences are conversation-specific and would truncate an answer
mid-sentence. `GenerateOptions.purpose` is left unset: that union accepts only
`'compaction'` and `'session-title'`.

**One job per span, at most three at once.** Sending twice for the same span joins
the running job instead of opening a second provider call, which is the same
reasoning as the batch-1 duplicate guard but applied to money rather than pixels.
Closing or stopping a popup aborts its call and stores nothing. A job lives in
memory and is swept ten minutes after it settles — a Host restart loses in-flight
answers and nothing else, because every completed round is already in the domain
table.

## How the browser half talks to the Host — and why not Typert

The transport is this plugin's own HTTP route, registered on `webServer`. It was
first built as a Typert Remote service, exactly as the harness's own sidecar
packages do: `class … extends TypertRemoteService`, methods marked with `Remote`,
reached from the page as `ctx.remote.inlineAnnotations`. That is unreachable from
an out-of-tree plugin, for a reason both packages state plainly:

- `dsh-api-gateway`: "**Only strict generated contributions can mount on the
  Client face**", and a descriptor "without strict generated codecs" fails
  *before* its method becomes callable. Client codecs come from a generated
  `/remote` artifact.
- `dsh-api-remotes`: the capability set "is fixed by explicit build-time value
  imports; **the Client does not discover the Host's active Services or Remote
  definitions at runtime**", and "additional capabilities require an explicit
  `/remote` value import and mount in this assembly".

Generating that artifact means rebuilding inside the harness repository, which
this plugin cannot do. So the Host half could have loaded, registered, and been
reachable from the same process — and the page would still never have seen the
namespace, with no error to point at.

What replaces it is the seam a plugin *can* use: `ctx.webServer.register(route)`,
the same mechanism the harness uses for `/api` (`dsh-client-connection`),
`/plugins` (`dsh-client-modules`) and the HMR stream. The plugin owns
`/inline-annotations/rpc`, a JSON POST endpoint, and `lib/local-rpc.mjs` holds the
two parts that must not be improvised:

1. **The trust fence.** Copied from `dsh-client-connection`'s
   `isTrustedApiRequest` — the Host header must parse, the hostname must be
   loopback, `sec-fetch-site: cross-site` is refused, and a present `Origin` must
   match the request host. One deliberate tightening: that function also honours
   deployment-configured `trustedHosts`, and this plugin serves loopback only,
   because nothing about annotations needs LAN access.
2. **The content-type rule.** Writes must declare `application/json`, mirroring
   `/api`'s 415 refusal: that rule exists so a cross-site "simple" request — the
   kind a browser sends without a CORS preflight — can never reach a
   side-effectful method. No CORS header is ever sent, so a cross-origin page
   cannot read a response even if it managed to send one.

**The switch landed.** `entry.js` is now a plain Cordis plugin — module-level
`inject`, `apply` opening the domain and registering the route — and the browser
half `fetch`es `/inline-annotations/rpc`. No Typert dependency remains anywhere in
the sources.

The carrier change had an unexpected payoff: the endpoints became testable.
Previously they sat on a service that needed a Cordis fiber, a domain facility and
a real backend, so only the class shape could be checked. A route handler is just
a function of `(request, response)`, so `tests/host-entry.test.mjs` drives the
real entry module end to end — fence, media type, body cap, envelope, dispatch,
handler, response — against fakes no larger than a header map. One real defect
came out of it immediately: `Object.hasOwn(handlers, name)` throws on a null
table, which would have surfaced inside the request path and turned a clean 404
into an unhandled error.

## Install

```sh
dsh plugin --profile web add dsh-inline-annotations
```

`dsh plugin … add` forwards to pnpm inside the profile and reconciles
`dsh.profile.bundles` from the installed state, so the next `dsh web` starts with the plugin
loaded. Reopen the URL `dsh web` prints — since DSH 0.2 the GUI needs the token in that URL.

Remove it with `dsh plugin --profile web remove dsh-inline-annotations`. If a start ever
fails because of this plugin, `disable-plugin.yml` turns off just this one row without
uninstalling anything — see [RECOVERY.md](RECOVERY.md).

### Requirements

- **DSH 0.2.x.** `0.2.1-rc.5` is what this was developed against and `0.2.2-rc.1` passes the boot
  smoke. **`0.1.x` is not supported** — see the notice at the top of this file for the measured
  reason. On a newer harness, run `npm run runtime` and check the annotations section in Settings
  before assuming anything.
- **Node 24**, which is what DSH 0.2 ships.
- A **web** profile. The plugin registers two UI slots (`shell.overlay`,
  `sidebar.footer.action`) and one HTTP route on the harness's own server — it does not open
  a port of its own.

### Settings

See [Configuration](#configuration). All fields are optional and default to the previous
hardcoded values.

### Working on the plugin itself

A development checkout needs edits to take effect on the next `dsh web` restart, so it is
linked into the profile rather than installed:

```powershell
New-Item -ItemType Junction `
  -Path  'C:\Users\<you>\.dsh\profiles\web\node_modules\dsh-inline-annotations' `
  -Target '<path-to-plugin>'
```

Then add the package name to `dsh.profile.bundles` in
`C:\Users\<you>\.dsh\profiles\web\package.json`.

Why not `dsh plugin add` for development: this profile uses `nodeLinker: hoisted`, and the
existing `dsh-vision-router` link override in `pnpm-workspace.yaml` demonstrably did **not**
take effect — the installed copy is registry `2.0.1` while the linked checkout declares
`1.7.1`. A `link:` spec is therefore not a reliable way to get a live link here, while a
junction is, and a copied tree would silently serve stale code.

`resolveBundleDir` resolves a bundle through Node's ordinary `node_modules` lookup and
`existsSync`, both of which follow a junction, so the junction is sufficient for the Host
side; `require.resolve` from the profile anchor (what the client-modules scan uses) follows
it too.

### Caveat

A later `pnpm install` (or `dsh plugin …`) inside the profile may prune an unknown directory
from `node_modules`. If the plugin disappears after any package-management command, re-create
the junction and confirm the name is still listed in `dsh.profile.bundles`.

## Verifying the client half loaded

1. Restart `dsh web` — the client bundle is hashed into the boot graph at
   startup, so the browser half cannot appear without a restart.
2. A sidebar-footer button labelled `批注` (or `批注 N`) appears at the bottom of the sidebar.
   Clicking it opens the annotation index; the entry existing at all proves the browser half
   applied and its slot registered.
3. The Settings page gains an **Annotations** section, which reports the session, the renderer,
   the segment count and the resolved storage path.
4. The Host half is confirmed independently by `.smoke/host-loaded.json` appearing next to this
   README, with a timestamp from the restart.

`npm run runtime` automates 2 and 4.

## No build step

`lib/client.js` is the artifact. It is written as a plain
`window.__ModuleLoader__.load({ id, factory })` CJS-factory bundle, so editing it
is enough — there is nothing to rebuild, only a restart to reload the boot graph.

No build step does not mean untestable. The browser half's pure anchor logic sits
in a `// #region client-core` … `// #endregion client-core` block, and
`tests/client-core.test.mjs` **lifts that exact text out of the shipped bundle**
and exercises it. The test therefore runs the artifact rather than a copy of it,
which is the failure mode a duplicated "testable" module would hide; and it
asserts first that the region stays self-contained (no `require`, `window`,
`document` or `module` references outside comments), because a stray reference
would only fail at runtime in the browser.

The same constraint reaches the Host half, though it is no longer about
decorators: the carrier is an HTTP route, so the Host side needs no build step
either. Every shared package it uses (`zod`, the storage seam) is resolved at
runtime through an explicit anchor instead of being imported by name — see the
junction note above.

Two more places where the shipped artifact *is* the tested artifact:

- `tests/client-bundle.test.mjs` executes the whole bundle the way the page does,
  through `window.__ModuleLoader__.load({ id, factory })`, with the host globals
  injected as function parameters so nothing leaks into `globalThis`.
- `tests/host-entry.test.mjs` applies the real `entry.js` and drives the route it
  registers, so the fence, the envelope and every endpoint are exercised as the
  browser will reach them.

