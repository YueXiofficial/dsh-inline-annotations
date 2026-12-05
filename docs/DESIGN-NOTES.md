# Design notes

Why the plugin is shaped the way it is. This is the public version: the decisions and the
evidence for them, without the session-by-session log. [README.md](../README.md) explains how to
use and verify it; [RECOVERY.md](../RECOVERY.md) is the Chinese operational runbook for a failed
boot.

## 1. Shape

Two halves, deliberately separate:

| Half | Runs in | Speaks |
|---|---|---|
| Host (`entry.js` + `lib/*.mjs`) | the `dsh` Node process | one HTTP route, nine JSON methods, and the harness's storage and LLM services |
| Client (`lib/client.js`) | the browser, as a classic-script bundle | `window.__ModuleLoader__.load({ id, factory })`, two UI slots, and that one route |

The split is not stylistic. A Host-side edit needs a `dsh web` restart, because Node evaluates a
module once and keeps it; a client-side edit needs a page refresh. Knowing which half a change
lives in is the difference between a five-second test and a restart.

## 2. Annotations are not session events

The obvious design — append an annotation to the session log — is closed off.
`dsh-session-persistence` refuses an event type it does not know unless the event is marked
`ignorable === true`, and `session.append` cannot set that flag from a plugin. Writing there
would either corrupt the log or be rejected.

So annotations live in a **plugin-owned storage domain**, one row per session, and anchor
identity still comes from the session log — read-only. The guarantee that a message's text is
immutable, which the anchor depends on, is exactly the guarantee the session log provides.

## 3. The anchor: two coordinate spaces

A selection has to survive a re-render, a scroll, a theme change and a restart. One coordinate
space cannot do all four, so an anchor carries two and uses each for what it is good at:

- **Source coordinates** — `msgId`, `start`, `end`: character offsets into the *original*
  message text. Authoritative, immutable, and what a re-render cannot move.
- **DOM fingerprint** — `blockHash` (a hash of the rendered block's text) plus a quote with a
  short prefix and suffix and `occurrenceFromEnd`. This is how the same span is found again in a
  freshly rendered document, where offsets between blocks have shifted.

Resolution walks a ladder and reports which rung it landed on: `resolved`, `degraded`,
`ambiguous`, `notfound`. Only `resolved` and `degraded` are storable — an ambiguous or missing
anchor is refused at write time rather than drawn in the wrong place. The rule the code follows
is *rather draw nothing than draw wrong*: a wrong underline is worse than a missing one, because
it sends the reader to a discussion about text they did not select.

Occurrences are counted **from the end** on purpose: when a transcript grows, new text is
appended, so counting back from the newest occurrence stays stable while counting forward would
drift if an earlier duplicate appeared.

## 4. Storage

`$DSH_HOME/storages/inline_annotations.json`, through the harness's storage-domain facility. That
buys atomic writes (temp file, fsync, rename), one serialization chain per domain, and schema
validation on load.

Two consequences worth stating, because both are load-bearing:

1. **Write-time validation is the plugin's job.** `KvTable.put()` does not validate. A record
   that fails to parse makes the whole domain refuse to open on the next boot — taking every
   other session's annotations with it. So every write goes through the same schema object the
   facility uses at load.
2. **Deletes are tombstones for 24 hours**, then physically removed by an hourly sweep. A
   tombstone is what keeps a revoked annotation from silently reappearing when a stale client
   asks for the session again.

**The path is not configurable, and that is not an oversight.** The facility routes a domain to a
backend by name, and the JSON backend owns one root for the whole process; a per-plugin directory
cannot be expressed from inside a plugin. The resolved path is therefore *reported* (on the ping
reply, into the Settings section) instead of pretended to be configurable.

## 5. Rounds, cache prefix, and what is committed

A thread is a sequence of rounds, and each round is committed **only when it completes**. A
stream stopped halfway stores nothing and returns the question to the input box, so the history
the model is asked to continue never contains a round it never finished.

The first user message carries the anchored paragraph and is never rewritten; every later round
appends. That makes round *N+1*'s request a byte-identical prefix of round *N*'s, so the
provider's cache hits and a follow-up costs a fraction of a fresh call. The usage line shows the
cache share for exactly this reason — it is the evidence that the prefix was reused, not a
decoration. Unreported usage renders nothing rather than a row of zeros.

Writes for one session are serialized on a promise chain. This was not theoretical: reading a
row, transforming it and writing it back lost an annotation when two writes landed together,
because the domain serializes durability while the in-memory view updates after it. The test fake
had updated memory synchronously, which is why no test saw it; it now defers, like the real
backend.

## 6. The prompt

A small system prompt of its own, not the session's coding-agent prompt: the reader asked for an
explanation of a sentence, not a patch. Eleven rules, of which the tenth is the interesting one —
*do not invent function signatures, field names or paths you cannot see*. An earlier version
invented a plausible-looking `buildFingerprint(navigator, canvas, webgl)` for a question about
this very plugin, which is the failure mode of a model that is rewarded for fluency.

The attached paragraph is capped at 2000 characters, the answer at 2000 tokens; both are
configurable and both are the per-round cost boundary. `purpose` is left unset because the
harness's union is closed to `compaction` and `session-title`; claiming one would be a lie the
harness cannot check.

## 7. Transport: one route, a fence, and no Typert

The client face of a Typert Remote mounts only strict *generated* contributions produced inside
the harness repository, so an out-of-tree plugin cannot own one. The plugin therefore registers
one HTTP route of its own, `POST /inline-annotations/rpc`, with an envelope of
`{ method, payload }` and nine methods (`ping`, `list`, `resolve`, `create`, `revoke`, `markSeen`,
`ask`, `poll`, `abort`).

The fence is deliberate and narrow: the request must address a loopback host, must not be
`cross-site`, and any `Origin` must match the host. It must also declare
`application/json` — which forces a cross-origin caller into a CORS preflight the server never
approves. Any local process can still call it; that is acceptable for a local tool and is stated
plainly rather than implied.

Note that the route is **not** behind the harness's browser-session cookie (0.2 introduced one
for the GUI and plugin assets). That is what lets data-path probes run without a token, and it is
also why the route needs its own fence.

## 8. Activation and failure posture

An out-of-tree plugin can take the whole harness down: `dsh` exits before the app runs when an
entry fails to import, throws while applying, or stays pending on a service that never arrives.
All three were measured, not assumed.

So the rules are:

- `inject` names only what `apply` itself needs — `storageDomain` and `webServer`. Services needed
  only while *answering* (`sessions`, `llm`) are read through `ctx.get` at call time, where their
  absence is a degraded feature instead of a boot failure.
- `apply` never throws. When a seam moves it records `stage: "inert"` with the failing seam and
  returns normally: the harness starts, and only annotations are off.
- The browser half has an **error boundary** around the popup body. On DSH 0.2 a renamed renderer
  prop made one answer throw during render, and React unmounted the whole overlay with it — no
  underlines, no button, nothing but a reload. A boundary turns that into one panel saying what
  failed, and the message also reaches the Settings section.

## 9. The browser half

A classic-script bundle registering one factory: no build step, so what is on disk is what runs,
and what the tests extract is what ships.

- Two slots: `shell.overlay` for the floating surface and `sidebar.footer.action` for the
  entry point. The overlay is click-through; only its interactive children opt into pointer
  events.
- Selection → fingerprint → `resolve` happens **before** the popup opens, so text that cannot be
  anchored never produces a window that would fail later.
- Underlines are drawn from the located range's client rects, which is why a wrapped paragraph
  already gets several segments. Stacked annotations are offset by a few pixels and disambiguated
  by a chooser rather than by z-order guessing.
- Window geometry: default size beside the anchor, a dragged size that lives and dies with the
  window, a position remembered per annotation **in memory only** for the life of the page, and a
  `keepOnScreen` rule that pulls a window up once its rendered height is known so the input box
  cannot end up below the viewport.
- The theme is pinned rather than followed: the popup is deliberately black-on-white so it reads
  the same in both themes, and the markdown tokens it needs are pinned to the static palette's
  dark values.

## 10. Testing the shipped artifact

The pure logic lives in marked regions of `lib/client.js` and is extracted and executed by the
tests — not copied into a testable module, where a copy could pass while the artifact is broken.
The extraction asserts each region is self-contained (no `require`, `window`, `document`).

Three gates beyond the unit tests, each answering a question the others cannot:

| Gate | Question |
|---|---|
| `npm run verify:package` | does the packed tarball contain everything the runtime needs? (`files` is a claim; only running the artefact checks it) |
| `npm run verify:boot` | does the Host half actually activate in a real `dsh web`? |
| `npm run verify:compat` | does it survive other harness versions? |

Client contracts are covered with **version-shaped stubs**: the session store and the renderer
props are modelled in both their 0.1 and 0.2 shapes, which is what caught both upgrade
regressions. The browser interaction itself is not in CI — it needs a real browser and a
conversation with prose to select — and that boundary is stated rather than glossed over.

## 11. Version drift

One upgrade (0.1.0-rc.6 → 0.2.1-rc.5) broke this plugin twice:

1. the current session moved from `sessions.list.current` to `uiWorkspace.selection`, and
2. the Markdown renderer's label prop was renamed and reshaped (`codeLabels` → `labels.code`).

Both failed *silently*: the first turned every session id into null (so nothing loaded and the
create button answered "no session"); the second threw during render and took the overlay down.
Both now have a regression test, both shapes are supported, and the boot smoke plus the matrix
exist so the next one is caught by a machine rather than by a reader.

The oldest version worth mentioning, `0.1.0-rc.6`, is a lesson in attribution. The boot smoke
runs 7 of 8 checks there — the plugin activates, opens its domain and registers all nine
endpoints — and then `dsh web` exits with `user patch-layer watching requires the Cordis HMR
service`. That looks exactly like a compatibility bug in this plugin. It is not: the same error
appears on a clean profile with **no plugin installed**. Attributing it correctly took one extra
run, and the alternative — "the plugin does not support 0.1" — would have been a confident lie
repeated in the README.

## 12. Known limits

- **A selection spanning two blocks is refused.** The anchor model is single-block by design;
  attaching multi-block context would be a different, smaller change.
- **The plugin depends on DOM structure** — the transcript scrollport, prose blocks, and two slot
  names. Those are stable in practice but they are not a contract.
- **Compaction removes the text the underline needs.** An anchor is source offsets plus a DOM
  fingerprint. The offsets survive on the Host, but the rendered block they point at is gone once
  the context is compacted, so nothing can be drawn. The index therefore separates “located” from
  「页面无此段」 and offers delete there — the popup used to be the only route to delete, and for
  exactly those rows the popup was not reachable either.
- **Windows 11 only, so far.** That is the only platform any of this has run on. The Host half is
  plain Node ESM and the installer branches for POSIX, but an unexecuted branch is a guess, not a
  feature — so the README says “untested”, not “supported”.
- **The Settings section is Chinese**, deliberately; it is a debug surface.
- **No "start over"** for a thread, and no unread indicator — the latter was dropped on evidence:
  every committed round is marked seen as it lands, so an "unread" flag could never light up.
- **Storage lives where DSH puts it**, one root for every JSON-backed plugin.

## 13. Considered and rejected: the reader signal

An annotation proves the reader stopped: they looked a term up, which means the answer's density
exceeded their level. That is a signal a model cannot get from re-reading its own text, and it was
tempting to forward it — "the reader looked up these terms; consider the level of your next answer".

It was built, shipped to the author's machine, looked at, and removed. The reasons, in order of
weight:

1. **A message sent in the reader's name is permanent context.** DSH offers an out-of-tree client
   plugin no way to influence one turn: there is no composer API reachable from the dock slot
   (`inputActions` lives on the `conversation.composer.bar` chain, which a plugin cannot join
   without owning the input bar), no per-turn instruction channel, and no `sessions.send`. The
   note therefore becomes an ordinary message, and an ordinary message cannot be recalled.
2. **Style instructions are sticky in exactly one direction.** Once "the reader found this too
   dense" is in the context, the natural failure is a model that keeps explaining for a beginner,
   and the only correction is a second permanent instruction fighting the first. There is no
   dynamic correction available, and a correction channel was the one thing that would have made
   the feature safe.
3. **Without that, the cost is real and the benefit is speculative.** Copying a note and pasting it
   is two steps of friction for a benefit most readers will never need, and the failure mode —
   answers that never return to a rigorous register — is worse than the problem it solves.

What survived is this note. If DSH ever exposes a per-turn, non-persistent instruction channel,
the idea becomes viable again and the wording is in the git history (`de34564`).

## 14. Considered and rejected: exporting to Markdown

The instinct was data ownership: annotations live in one JSON file under `$DSH_HOME`, so an export
button would "give the reader their notes back". Two problems, and the second is fatal to it.

1. The data is already theirs, in a plain file, documented in this repository. "Trapped" was the
   wrong word.
2. **An export keeps the data and drops the context.** A note is a quote plus an explanation of that
   quote; a week later, away from the answer it was anchored to, the explanation reads like an
   answer to a question nobody asked. The value is in the reading moment, and exporting turns this
   into a note-taking tool that real note-taking tools do better.

If the desire comes back, the small version is a **copy** action — one thread, or one session, to
the clipboard — not a file pipeline: the same intent without a new screen or a format decision.



