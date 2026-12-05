// Tests that load the real browser bundle and run it under stubs.
//
// Run: node tests/client-bundle.test.mjs
//
// Nothing else loads `lib/client.js`. The region tests lift pure functions out of
// it; this one executes the whole artifact the way the page does — through
// `window.__ModuleLoader__.load({ id, factory })` — applies it against a fake
// client context, and drives the HTTP carrier it uses.
//
// What that buys, with no browser and no DOM implementation available:
//   * the bundle parses and its factory runs to completion;
//   * it registers under the id the Host's boot graph will look for;
//   * `apply` wires both slots, installs its listeners, registers a disposer,
//     announces itself over RPC, and fetches the current session's annotations;
//   * the requests it sends carry the right path, media type and body;
//   * the overlay React tree renders, using the real React from the harness.
//
// What it cannot buy, and does not pretend to: anything needing a live DOM —
// selection capture, `Range` geometry, underline placement.
//
// The host globals are injected as function parameters rather than assigned to
// `globalThis`, so running this file cannot leak a fake DOM into other tests.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { createHostLoader } from '../lib/resolve-package.mjs'
import { RPC_PATH } from '../lib/local-rpc.mjs'

const loader = createHostLoader()
const React = loader.load('react').value
const { renderToStaticMarkup } = loader.load('react-dom/server').value

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/**
 * A client context that records what the bundle does with it, plus the `fetch`
 * it will be given: one stub that answers like the Host's route does.
 *
 * @param options - `{ annotations, pollScript, askReply }`.
 * @param options.pollScript - the `poll` answers, in order; the last one repeats.
 */
function createClient({ annotations = [], pollScript = [], askReply = null, sessionShape: shape = 'workspace', locale: localeOption = null } = {}) {
  const registered = {}
  const effects = []
  const requests = []
  const slots = {
    inject: (name, callback) => {
      const dispose = callback()
      // Merge rather than replace: the callback registers inside, and clobbering
      // its record here would hide the very component this test renders.
      registered[name] = { ...(registered[name] ?? {}), dispose }
    },
    register: (options, component) => {
      registered[options.name] = { ...(registered[options.name] ?? {}), options, component }
      return () => {}
    },
  }
  const sessionListeners = []
  const selectionListeners = []
  let current = 'session-1'
  /**
   * Which harness shape to impersonate.
   *
   * `workspace` is DSH 0.2, where the active session lives on the `uiWorkspace`
   * selection store; `legacy` is 0.1, where the client session list carried `current`.
   * The default is the CURRENT shape on purpose: a stub that kept the old field alive
   * would have hidden the upgrade breakage this file exists to catch — the plugin went a
   * whole release reading a field that no longer existed, and every test still passed.
   */
  let sessionShape = shape
  const selectionStore = {
    getSnapshot: () => (sessionShape === 'workspace' ? { sessionId: current } : {}),
    subscribe: (listener) => {
      selectionListeners.push(listener)
      return () => {}
    },
  }
  // Live rather than captured: a test can then make `list` report the round the
  // Host would have just stored, which is how the refresh path is exercised.
  let listed = annotations
  let pollIndex = 0

  /**
   * A stand-in for the harness locale service.
   *
   * `active` is the language the pseudo-service reports; `null` means "no locale service at
   * all", which is the case the plugin must survive (and the reason the Chinese table doubles
   * as the fallback). Registration is recorded so a test can assert the dictionaries arrived.
   */
  const localeDicts = new Map()
  let localeActive = localeOption
  const localeListeners = []
  const localeService = localeOption === null ? undefined : {
    register: (ns, dicts) => {
      if (localeDicts.has(ns)) throw new Error(`locale namespace "${ns}" already registered`)
      localeDicts.set(ns, dicts)
      return () => {}
    },
    bind: (ns) => (key, params) => {
      const dict = localeDicts.get(ns)
      const table = dict === undefined ? undefined : (dict[localeActive] ?? dict.en)
      const template = table !== undefined && table[key] !== undefined ? table[key] : key
      return params === undefined ? template : String(template).replace(/\{(\w+)\}/g, (m, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m
      ))
    },
    getSnapshot: () => ({ active: localeActive, locales: [...localeDicts.keys()], revision: 0 }),
    subscribe: (listener) => {
      localeListeners.push(listener)
      return () => {}
    },
  }

  /** Switch the pseudo-service's language and notify, as the harness does. */
  const setLocale = (next) => {
    localeActive = next
    for (const listener of localeListeners) listener()
  }

  const ctx = {
    get: (name) => {
      if (name === 'slots') return slots
      if (name === 'locale') return localeService
      if (name === 'uiWorkspace' && sessionShape === 'workspace') return { selection: selectionStore }
      return undefined
    },
    sessions: {
      list: {
        getSnapshot: () => (sessionShape === 'legacy' ? { current } : {}),
        subscribe: (listener) => {
          sessionListeners.push(listener)
          return () => {}
        },
      },
    },
    effect: (factory) => {
      const dispose = factory()
      effects.push(dispose)
      return dispose
    },
  }

  /** The answer the Host's route would give, wrapped in its envelope. */
  const valueFor = (method, payload) => {
    if (method === 'ping') return { ok: true, at: payload.at, storage: 'C:\\fake\\storages\\inline_annotations.json' }
    if (method === 'list') return { annotations: listed }
    if (method === 'resolve') return { status: 'resolved', reason: 'stub', anchor: { msgId: 'm1', start: 0, end: 1 } }
    if (method === 'create') return { annotation: { id: 'a1' } }
    if (method === 'revoke') return { annotation: { id: payload.id } }
    if (method === 'ask') {
      return askReply === null
        ? { jobId: 'g1', joined: false, status: 'running', annotationId: null }
        : askReply
    }
    if (method === 'poll') {
      const scripted = pollScript.length === 0
        ? { status: 'done' }
        : pollScript[Math.min(pollIndex, pollScript.length - 1)]
      pollIndex += 1
      return {
        jobId: payload.jobId,
        sessionId: payload.sessionId,
        status: 'done',
        text: '',
        error: null,
        truncated: false,
        annotationId: null,
        roundSeq: null,
        ...scripted,
      }
    }
    if (method === 'abort') return { jobId: payload.jobId, status: 'aborted' }
    return {}
  }

  const fetchStub = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, init, method: body.method, payload: body.payload })
    return { ok: true, status: 200, json: async () => ({ ok: true, value: valueFor(body.method, body.payload) }) }
  }

  return {
    ctx,
    registered,
    effects,
    requests,
    slots,
    fetchStub,
    /**
     * The props the overlay was registered with.
     *
     * The registered component is `() => React.createElement(Overlay, props)`, so
     * calling it hands back the element whose `props` are the engine's own
     * callbacks. That is what lets these tests drive the popup engine with no DOM.
     *
     * @returns the overlay props.
     */
    overlayProps: () => registered['shell.overlay'].component().props,
    /** Make the next `list` report these annotations, as the Host would. */
    setAnnotations: (next) => {
      listed = next
    },
    // Let a test move the session the way the shell does, so the subscription
    // path can be exercised without a DOM.
    setSession: (sessionId) => {
      current = sessionId
      for (const listener of sessionListeners) listener()
      // The 0.2 store notifies separately; a session switch must reach both shapes.
      for (const listener of selectionListeners) listener()
    },
    /**
     * Move the current session by notifying ONLY the 0.2 selection store.
     *
     * That is the case the plugin has to survive: on 0.2 the catalog need not change when
     * the reader switches session, so a plugin watching only `sessions.list` would keep
     * showing the previous session's annotations.
     */
    setSelection: (sessionId) => {
      current = sessionId
      for (const listener of selectionListeners) listener()
    },
    /** Switch the pseudo-locale service's language, the way the harness settings do. */
    setLocale,
  }
}

/**
 * Execute the bundle with injected host globals.
 *
 * @param options - `{ fetch, querySelector, getSelection }` overrides.
 * @returns `{ id, exports, listeners, recorded }`.
 */
function loadBundle(options = {}) {
  const recorded = { require: [] }
  const listeners = { document: new Map(), window: new Map() }

  const record = (map, type, handler) => {
    const list = map.get(type) ?? []
    list.push(handler)
    map.set(type, list)
  }

  const windowStub = {
    __ModuleLoader__: {
      load: ({ id, factory }) => {
        recorded.id = id
        recorded.exports = factory((specifier) => {
          recorded.require.push(specifier)
          if (specifier === 'react') return React
          // The shell's atom package resolves through its static registry in the
          // real page. A test can hand the bundle a stand-in here to exercise the
          // Markdown path; omitting it keeps the require throwing, which is the
          // fallback path the other tests already cover.
          if (specifier === '@deepseek-ai/dsh-client-ui-primitives' && options.primitives !== undefined) {
            return options.primitives
          }
          // The primitives package pulls a large UI kit; let it fail so the
          // bundle's own fallback path is what gets exercised.
          throw new Error(`stub require cannot load ${specifier}`)
        })
      },
    },
    addEventListener: (type, handler) => record(listeners.window, type, handler),
    removeEventListener: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    // Scheduled on the event loop rather than invoked inline: the streaming poll
    // advances one step per turn, so a test can always interpose (stop, close)
    // between two polls instead of racing a synchronous chain to its end.
    setTimeout: (handler, delay) => setImmediate(handler),
    clearTimeout: (handle) => clearImmediate(handle),
    // A real viewport, because the popup's placement and size are clamped to it.
    innerWidth: 1280,
    innerHeight: 800,
    // A working `localStorage`, because the point is that the popup never writes to
    // it: window geometry belongs to the window and dies with it.
    localStorage: (() => {
      const store = new Map()
      return {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => { store.set(key, String(value)) },
        removeItem: (key) => { store.delete(key) },
        clear: () => store.clear(),
        get size() { return store.size },
      }
    })(),
    getSelection: options.getSelection ?? (() => null),
  }

  const documentStub = {
    querySelector: options.querySelector ?? (() => null),
    addEventListener: (type, handler) => record(listeners.document, type, handler),
    removeEventListener: () => {},
  }

  class MutationObserverStub {
    observe() {}
    disconnect() {}
  }

  const run = new Function(
    'window',
    'document',
    'MutationObserver',
    'NodeFilter',
    'setTimeout',
    'console',
    'fetch',
    source,
  )
  run(
    windowStub,
    documentStub,
    MutationObserverStub,
    { SHOW_TEXT: 4 },
    windowStub.setTimeout,
    console,
    options.fetch ?? (() => Promise.reject(new Error('no fetch stub'))),
  )

  return { id: recorded.id, exports: recorded.exports, listeners, recorded, localStorage: windowStub.localStorage }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

/** Let the engine advance until `predicate` holds, or fail loudly. */
async function until(predicate, what = 'the expected state') {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return
    await settle()
  }
  throw new Error(`timed out waiting for ${what}`)
}

test('the bundle registers itself under the id the boot graph will look for', () => {
  const bundle = loadBundle()
  assert.equal(bundle.id, 'dsh-inline-annotations')
  assert.equal(typeof bundle.exports.apply, 'function', 'the client plugin must export apply')
})

test('the bundle declares the services it depends on', () => {
  const bundle = loadBundle()
  assert.deepEqual(bundle.exports.inject, ['slots', 'sessions'])
})

test('the bundle calls the same route path the Host registers', () => {
  // A classic-script bundle cannot import lib/local-rpc.mjs, so the path is a
  // literal on both sides and this test is the only thing stopping them drifting.
  assert.ok(
    source.includes(`'${RPC_PATH}'`),
    `lib/client.js must call ${RPC_PATH}, the path lib/local-rpc.mjs owns`,
  )
})

test('it survives the primitives package being unavailable', () => {
  const bundle = loadBundle()
  assert.deepEqual(bundle.recorded.require, ['react', '@deepseek-ai/dsh-client-ui-primitives'])
})

test('apply wires both slots, installs listeners and registers a disposer', () => {
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)

  assert.ok(client.registered['shell.overlay'], 'the underline layer must mount in the overlay slot')
  assert.ok(client.registered['sidebar.footer.action'], 'the sidebar entry is batch 0s proof of loading')
  assert.equal(client.registered['shell.overlay'].options.id, 'dsh-inline-annotations')
  assert.ok(bundle.listeners.document.get('selectionchange')?.length > 0, 'selection changes must be observed')
  assert.ok(bundle.listeners.document.get('pointerup')?.length > 0, 'a settled selection is read on pointerup')
  assert.ok(bundle.listeners.window.get('scroll')?.length > 0, 'underlines must follow scrolling')
  assert.ok(bundle.listeners.window.get('resize')?.length > 0, 'underlines must follow resizing')
  assert.equal(client.effects.length, 1, 'the plugin must own a disposer for its listeners')
})

test('apply sends a well-formed JSON request for the current session', async () => {
  const annotation = {
    id: 'a1',
    anchor: { quote: '锚点', prefix: '', suffix: '', blockHash: 'h', msgId: 'm1', start: 0, end: 2, occurrenceFromEnd: 0, resolution: 'resolved' },
    createdAt: 1,
    provider: null,
    model: null,
    seenRounds: 0,
    revokedAt: null,
    rounds: [],
  }
  const client = createClient({ annotations: [annotation] })
  const bundle = loadBundle({ fetch: client.fetchStub })

  bundle.exports.apply(client.ctx)
  await settle()

  const list = client.requests.find((entry) => entry.method === 'list')
  assert.ok(list, 'apply must fetch the current session is annotations')
  assert.equal(list.url, RPC_PATH)
  assert.equal(list.init.method, 'POST')
  assert.equal(list.init.headers['content-type'], 'application/json', 'the Host refuses writes without it')
  assert.deepEqual(list.payload, { sessionId: 'session-1' })

  assert.match(renderSidebar(client.registered), /批注 1/, 'the sidebar entry reflects what the Host reported')
  const markup = renderToStaticMarkup(React.createElement(client.registered['shell.overlay'].component))
  // With no DOM there is no captured selection, so no side-thread button — and
  // its absence is the correct behaviour rather than a rendering gap.
  assert.doesNotMatch(markup, /就此追问/)
  // Nothing is created up front any more: an annotation with no rounds is
  // invisible, so the popup opens first and the record appears with its first
  // completed round.
  assert.doesNotMatch(markup, /创建批注/)
})

test('apply announces itself so the Host can tell running from merely served', async () => {
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub })

  bundle.exports.apply(client.ctx)
  await settle()

  const pings = client.requests.filter((entry) => entry.method === 'ping')
  assert.equal(pings.length, 1, 'a session that never changes must be reported once, not on every refresh')
  assert.equal(pings[0].url, RPC_PATH)
  assert.equal(pings[0].payload.sessionId, 'session-1')
  assert.equal(typeof pings[0].payload.at, 'number')
})

test('the current session comes from the 0.2 selection store, not the removed list field', async () => {
  // The regression this guards, observed in the live GUI: DSH 0.2 dropped
  // `sessions.list.current` and the plugin kept reading it. Nothing threw — every id was
  // simply null, so `list` was never sent, no underline was drawn, and clicking the create
  // button answered 「没有打开的会话，无法追问」 while the button itself appeared normally.
  //
  // The stub's list snapshot deliberately carries no `current` here, so this can only pass
  // through `uiWorkspace.selection`.
  const { client } = await engine({ annotations: [storedAnnotation()] })
  assert.deepEqual(
    client.requests.filter((entry) => entry.method === 'list').map((entry) => entry.payload.sessionId),
    ['session-1'],
  )
})

test('a session switch announced only by the 0.2 selection store is followed', async () => {
  // On 0.2 the catalog need not change when the reader switches session. A plugin that
  // watched only `sessions.list` would keep showing the previous session's annotations
  // and would ask the Host about text that is no longer on screen.
  const { client } = await engine({ annotations: [storedAnnotation()] })
  client.setSelection('session-3')
  await settle()

  assert.deepEqual(
    client.requests.filter((entry) => entry.method === 'list').map((entry) => entry.payload.sessionId),
    ['session-1', 'session-3'],
  )
})

test('the 0.1 session list shape is still read, for older harnesses', async () => {
  // Newest shape first, but not newest shape only: the same package is installed on
  // whichever harness the reader runs.
  const { client } = await engine({ annotations: [storedAnnotation()], sessionShape: 'legacy' })
  assert.deepEqual(
    client.requests.filter((entry) => entry.method === 'list').map((entry) => entry.payload.sessionId),
    ['session-1'],
  )
})

test('switching sessions re-announces and re-reads that session', async () => {
  // This is the browser-side session subscription. The Host cannot see the shell
  // switch sessions, so a fresh ping carrying the new id is the only evidence
  // that the subscription fired at all.
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub })

  bundle.exports.apply(client.ctx)
  await settle()
  assert.deepEqual(
    client.requests.filter((entry) => entry.method === 'list').map((entry) => entry.payload.sessionId),
    ['session-1'],
  )

  client.setSession('session-2')
  await settle()

  const pings = client.requests.filter((entry) => entry.method === 'ping')
  assert.deepEqual(pings.map((entry) => entry.payload.sessionId), ['session-1', 'session-2'])
  assert.deepEqual(
    client.requests.filter((entry) => entry.method === 'list').map((entry) => entry.payload.sessionId),
    ['session-1', 'session-2'],
    'the new session is read immediately, not on the next unrelated event',
  )
})

test('a transport failure is reported instead of thrown at apply time', async () => {
  const client = createClient()
  let attempts = 0
  const failing = async () => {
    attempts += 1
    return { ok: false, status: 400, json: async () => ({ ok: false, error: { code: 'rejected', message: 'nope' } }) }
  }
  const bundle = loadBundle({ fetch: failing })

  assert.doesNotThrow(() => bundle.exports.apply(client.ctx))
  await settle()
  assert.ok(attempts > 0, 'the bundle must have tried to reach the Host')

  // The overlay still mounts when the Host cannot be reached. Counts live in the sidebar now, so
  // "reports zero" means the entry renders its idle label instead of a fabricated 0.
  const markup = renderToStaticMarkup(React.createElement(client.registered['shell.overlay'].component))
  assert.doesNotMatch(markup, /批注/)
  assert.match(renderSidebar(client.registered), />批注</)
})

test('with no annotations the overlay still mounts and reports zero', async () => {
  const client = createClient({ annotations: [] })
  const bundle = loadBundle({ fetch: client.fetchStub })

  bundle.exports.apply(client.ctx)
  await settle()

  const markup = renderToStaticMarkup(React.createElement(client.registered['shell.overlay'].component))
  // The floating badge is gone: it sat on the harness's own settings button, and a second
  // counter for one number was redundant anyway.
  assert.doesNotMatch(markup, /批注/, 'nothing floats over the harness controls any more')
  // The sidebar still reports presence — without a fake zero, which read like a broken counter.
  const sidebar = renderSidebar(client.registered)
  assert.match(sidebar, />批注</)
  assert.doesNotMatch(sidebar, /批注 0/)
})

test('the sidebar entry opens an index of this session’s annotations', async () => {
  // The entry used to open a diagnostics card — a surface that answered a question only its
  // author had. What a reader wants behind it is their own annotations, with a way back.
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onToggleIndex()
  const markup = renderOverlay(client.registered)

  assert.match(markup, /本会话 1 条批注/, 'the panel says how many')
  assert.match(markup, /示例锚点/, 'and lists the quote it is anchored to')
  assert.match(markup, /1 轮/, 'with the round count')
})

test('an empty index teaches the gesture instead of showing nothing', async () => {
  // Nothing visible happens until the reader selects text, so the empty state is the only
  // onboarding this plugin gets.
  const { client, props } = await engine({ annotations: [] })
  props.onToggleIndex()
  const markup = renderOverlay(client.registered)
  assert.match(markup, /选中回答中的一句话/, 'the empty state says how to create the first annotation')
})

test('an index row whose text is not on the page says so and explains itself', async () => {
  // In this harness there is no DOM, so nothing is located — which is exactly the state a reader
  // sees for a compacted message. The row must not look broken: it names the condition and
  // carries the explanation (compaction) in its tooltip.
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onToggleIndex()
  const markup = renderOverlay(client.registered)

  assert.match(markup, /页面无此段/, 'the row names the condition rather than saying nothing')
  assert.match(markup, /上下文压缩/, 'and the tooltip explains why the underline cannot be drawn')
})

test('each index row has its own delete control, and it asks before deleting', async () => {
  // Deleting used to require opening the thread, which is impossible for a row whose text is no
  // longer rendered — exactly the rows that need deleting most. The two controls are separate:
  // opening must not be a side effect of hovering the delete button, or the reverse.
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onToggleIndex()
  const markup = renderOverlay(client.registered)

  assert.match(markup, />删除</, 'the row carries a delete control')
  assert.match(markup, /删除整条批注及其全部轮次/, 'with a tooltip saying what it removes')
  assert.doesNotMatch(markup, /确认删除？/, 'the first render never asks for confirmation unprompted')
})

test('deleting from the index revokes through the Host', async () => {
  // The engine half of that button: the index calls `onDelete`, which must reach the revoke
  // endpoint rather than mutating client state optimistically.
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onDelete('a1')
  await settle()

  const revoke = client.requests.find((entry) => entry.method === 'revoke')
  assert.ok(revoke, 'the Host is told')
  assert.equal(revoke.payload.id, 'a1')
  assert.equal(typeof revoke.payload.revokedAt, 'number', 'and told when, so the tombstone is stamped')
})

test('revealing an annotation opens its thread, and an unknown id does nothing', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })

  // No DOM in this harness, so the element cannot be found — the thread must still open, because
  // the popup's header carries the quote and that is the honest way to identify a lost anchor.
  props.onReveal('a1')
  const windows = store.get().windows
  assert.equal(windows.length, 1, 'the thread opens even when the anchor cannot be located')
  assert.equal(windows[0].annotationId, 'a1')

  const before = store.get().windows.length
  props.onReveal('not-an-annotation')
  assert.equal(store.get().windows.length, before, 'an unknown id is ignored rather than throwing')
})

test('the Settings section is registered with a label', () => {
  // A section with no label would appear in Settings as a blank row.
  const client = createClient()
  loadBundle({ fetch: client.fetchStub }).exports.apply(client.ctx)
  const options = client.registered['settings.section'].options
  assert.equal(options.id, 'dsh-inline-annotations')
  assert.equal(options.label(), '批注')
})

test('the sidebar entry renders', () => {
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)

  const markup = renderSidebar(client.registered)
  assert.match(markup, />批注</, 'the entry names the feature, not the loaded state')
  assert.match(markup, /打开批注索引/)
})

test('a missing transcript is tolerated instead of throwing at apply time', () => {
  // querySelector returns null: no scrollport exists yet, which is the state
  // during shell mount. apply must survive it.
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub, querySelector: () => null })
  assert.doesNotThrow(() => bundle.exports.apply(client.ctx))
})

// ── the side thread ─────────────────────────────────────────────────────────

const PARAGRAPH = '这个方案里，示例锚点依赖两个独立端点。'

/** One stored annotation with one completed round, as the Host would report it. */
const storedAnnotation = (overrides = {}) => ({
  id: 'a1',
  anchor: {
    quote: '示例锚点',
    prefix: '这个方案里，',
    suffix: '依赖两个独立端点。',
    blockHash: 'h',
    msgId: 'm1',
    start: 5,
    end: 10,
    occurrenceFromEnd: 0,
    resolution: 'resolved',
  },
  context: PARAGRAPH,
  createdAt: 1,
  provider: 'p',
  model: 'm',
  seenRounds: 1,
  revokedAt: null,
  rounds: [{ seq: 0, userText: '第一问', assistantText: '第一答', provider: 'p', model: 'm', at: 1 }],
  ...overrides,
})

const SEGMENT = { left: 10, top: 20, width: 30, layer: 0 }

/** Apply the bundle and hand back the engine's own callbacks. */
async function engine(options = {}) {
  const client = createClient(options)
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()
  return { client, bundle, registered: client.registered, props: client.overlayProps(), store: client.overlayProps().store }
}

test('clicking an underline opens that annotation thread with its stored rounds', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)

  const windows = store.get().windows
  assert.equal(windows.length, 1)
  const [entry] = windows
  assert.equal(entry.annotationId, 'a1')
  assert.equal(entry.context, PARAGRAPH, 'the paragraph the thread is anchored to comes with it')
  assert.equal(entry.title, '示例锚点')
  assert.deepEqual(
    entry.messages.map((message) => [message.role, message.text]),
    [['user', '第一问'], ['assistant', '第一答']],
    'the stored rounds are the conversation, without a round trip',
  )
  assert.equal(entry.status, 'idle')
  assert.equal(client.requests.filter((request) => request.method === 'ask').length, 0, 'opening asks nothing')
})

test('the popup renders the thread, the paragraph and its controls', async () => {
  const { props, store, registered } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)

  const overlay = registered['shell.overlay'].component()
  const markup = renderToStaticMarkup(React.createElement(overlay.type, overlay.props))

  assert.match(markup, /第一问/)
  assert.match(markup, /第一答/)
  assert.match(markup, /示例锚点/, 'the header names the anchored span')
  assert.match(markup, /1 轮/)
  assert.match(markup, /依赖两个独立端点/, 'the attached paragraph is visible')
  // The paragraph is fixed once a round exists: it is the prefix every later
  // round reuses, so it cannot still be removable.
  assert.match(markup, /已固定/)
  assert.doesNotMatch(markup, /移除/)
  assert.match(markup, /发送/)
  assert.match(markup, /删除批注/)
  assert.match(markup, /已保存 1 轮/)
  // Black on white, hard-coded rather than themed: the popup is its own surface.
  assert.match(markup, /background:#000000/)
  assert.match(markup, /border:1px solid #ffffff/)
  assert.equal(store.get().windows.length, 1)
})

test('a question streams into the thread and settles as a stored round', async () => {
  const { client, props, store } = await engine({
    annotations: [storedAnnotation()],
    pollScript: [
      { status: 'running', text: '第二答的开头' },
      { status: 'done', text: '第二答的开头，以及结尾。', annotationId: 'a1', roundSeq: 1 },
    ],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key

  props.onInput(key, '第二问')
  await props.onSend(key)

  const asked = client.requests.find((request) => request.method === 'ask')
  assert.ok(asked, 'a question must reach the Host')
  assert.equal(asked.url, RPC_PATH)
  assert.deepEqual(asked.payload, {
    sessionId: 'session-1',
    id: 'a1',
    anchor: storedAnnotation().anchor,
    context: PARAGRAPH,
    // Captured prose is not custom material, so the Host keeps its configured cap.
    contextIsCustom: false,
    question: '第二问',
    at: asked.payload.at,
  })
  assert.equal(typeof asked.payload.at, 'number')
  // The question is part of the conversation only once it commits, so a
  // remaining question in the box would be a lie about what was sent.
  assert.equal(store.get().windows[0].input, '')

  await until(() => store.get().windows[0].status !== 'running', 'the answer to settle')

  const entry = store.get().windows[0]
  assert.equal(entry.status, 'idle')
  assert.equal(entry.error, null)
  assert.equal(entry.truncated, false)
  assert.deepEqual(entry.messages.map((message) => [message.role, message.text, message.status]), [
    ['user', '第一问', 'done'],
    ['assistant', '第一答', 'done'],
    ['user', '第二问', 'done'],
    ['assistant', '第二答的开头，以及结尾。', 'done'],
  ])
  assert.equal(entry.pending, null)
  // The underline can only be drawn once the Host has the record, so a completed
  // round must trigger a re-read.
  assert.ok(client.requests.filter((request) => request.method === 'list').length >= 2)
})

test('the answer is re-read whole on every poll, so it can only grow', async () => {
  const { props, store } = await engine({
    annotations: [storedAnnotation()],
    pollScript: [
      { status: 'running', text: '锚' },
      { status: 'running', text: '锚点是源文本空间的坐标' },
      { status: 'done', text: '锚点是源文本空间的坐标。', annotationId: 'a1' },
    ],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)

  await until(() => store.get().windows[0].status === 'running' && store.get().windows[0].messages.length === 4, 'the stream to start')
  await until(() => store.get().windows[0].status === 'idle', 'the answer to settle')
  assert.equal(store.get().windows[0].messages[3].text, '锚点是源文本空间的坐标。')
})

test('opening a thread and closing it without a question writes nothing', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key

  await props.onClose(key)

  assert.deepEqual(store.get().windows, [])
  // The whole point of the batch-2 flow: a thread that never got a question
  // leaves no record behind, so an abandoned popup cannot litter the session.
  const writes = client.requests.filter((request) => ['ask', 'create', 'revoke', 'markSeen'].includes(request.method))
  assert.deepEqual(writes, [])
})

test('stopping a round discards it and hands the question back', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key

  props.onInput(key, '第二问')
  await props.onSend(key)
  assert.equal(store.get().windows[0].status, 'running')

  await props.onStop(key)

  const entry = store.get().windows[0]
  assert.equal(entry.status, 'idle')
  assert.equal(entry.error, null)
  assert.equal(entry.input, '第二问', 'the question was never part of the thread, so it comes back')
  assert.deepEqual(entry.messages.map((message) => message.text), ['第一问', '第一答'], 'the aborted round is gone')
  assert.ok(client.requests.some((request) => request.method === 'abort'), 'the Host must be told to stop paying for it')

  // A poll that was already scheduled must not resurrect the round.
  await settle()
  await settle()
  assert.deepEqual(store.get().windows[0].messages.map((message) => message.text), ['第一问', '第一答'])
})

test('the context can be narrowed to the selected sentence before the first round', async () => {
  // The paragraph is the default because it is usually the right amount, but the reader decides:
  // one sentence is cheaper, and "none" answers from the words alone.
  const { client, props, store } = await engine({ annotations: [storedAnnotation({ rounds: [] })] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  assert.equal(store.get().windows[0].contextKind, 'block', 'the paragraph is the default')

  props.onSetContextKind(key, 'sentence')
  assert.equal(store.get().windows[0].context, '示例锚点', 'only the words the reader selected')

  props.onInput(key, '这是什么')
  await props.onSend(key)
  const asked = client.requests.find((request) => request.method === 'ask')
  assert.equal(asked.payload.context, '示例锚点')
  assert.equal(asked.payload.contextIsCustom, false, 'still subject to the configured cap')
})

test('the context can be dropped entirely, and that sends none', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation({ rounds: [] })] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key

  props.onSetContextKind(key, 'none')
  props.onInput(key, '只按这句话回答')
  await props.onSend(key)

  const asked = client.requests.find((request) => request.method === 'ask')
  assert.equal(asked.payload.context, null, 'no material at all')
})

test('custom context is composed from the page, labelled, and sent without a cap', async () => {
  // The onion replaces copy-paste: the anchor's block is fixed as 此段, and the reader chooses how
  // much of the surrounding page to include. The labels travel inside the material because the
  // model has to know which part the question is about — a widened context without them is a wall
  // of text where "这段说的她是谁" has no referent.
  const { client, props, store } = await engine({ annotations: [storedAnnotation({ rounds: [] })] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key

  props.onSetContextKind(key, 'custom')
  const custom = store.get().windows[0]
  assert.equal(custom.contextKind, 'custom')
  assert.equal(custom.upCount, 0)
  assert.equal(custom.downCount, 0)
  assert.match(custom.context, /——此段（读者正在读的）——/, 'the fixed region is labelled')
  assert.match(custom.context, /这个方案里，示例锚点依赖/, 'and carries the anchor paragraph')

  // No DOM in this harness, so the onion has no neighbours to peel — but composed material is
  // still marked custom, because that flag is what stops the Host clipping it.
  props.onInput(key, '说说这段')
  await props.onSend(key)
  const asked = client.requests.find((request) => request.method === 'ask')
  assert.equal(asked.payload.contextIsCustom, true, 'composed material is not clipped')
  assert.match(asked.payload.context, /——此段（读者正在读的）——/)
})

test('after the first round the context row reports what was used instead of offering a choice', async () => {
  // Once a round commits the material is part of the request prefix. Offering to change it then
  // would produce a request that disagrees with the stored annotation, so the row is read-only.
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, /上下文（首轮已固定）/, 'the row says the context is fixed')
  assert.doesNotMatch(markup, /仅这句/, 'and offers no kinds to switch to')
})

test('the onion list drops blank blocks instead of filling the selector with them', async () => {
  // A rendered transcript carries spacer paragraphs and formatting nodes with no text. Listing
  // them made the selector look like an empty scrollable box — worse than a wrong count, because
  // the reader cannot tell what they are choosing.
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub })
  const { blocksAround } = bundle.exports
  const identity = (text) => text

  const { up, down } = blocksAround(['第一段', '', '   ', '锚点', '后续一段', '\n'], '锚点', identity)
  assert.deepEqual(up, ['第一段'], 'nearest-first, blanks dropped')
  assert.deepEqual(down, ['后续一段'], 'document order, blanks dropped')

  // Zero-width spaces and BOMs are not `\s`. A node carrying only those renders as nothing but
  // reads as text, so it has to be dropped too — that was the difference between "the selector is
  // empty because there is nothing above" and "the selector is full of invisible rows".
  const zeroWidth = blocksAround(['\u200b', '\u200b\u200b', '锚点', '\ufeff'], '锚点', identity)
  assert.deepEqual(zeroWidth, { up: [], down: [], scoped: false }, 'invisible characters are not material')

  assert.deepEqual(
    blocksAround(['a', 'b'], 'missing', identity),
    { up: [], down: [], scoped: false },
    'an unknown anchor yields nothing',
  )
})

test('the onion stops at the current turn when the shell labels one', async () => {
  // A list that reaches into yesterday's conversation is one nobody scrolls. The shell stamps every
  // rendered node with `data-chat-turn`, so the block list is limited to the anchor's own turn and
  // reports whether that limit applied — the count alone cannot tell the two cases apart.
  const client = createClient()
  const bundle = loadBundle({ fetch: client.fetchStub })
  const { blocksAround } = bundle.exports
  const identity = (text) => text
  const texts = ['上一轮', '上一轮结尾', '本轮第一段', '锚点', '本轮后续', '下一轮']

  const sameTurn = (at) => at >= 2 && at <= 4
  const { up, down, scoped } = blocksAround(texts, '锚点', identity, sameTurn)
  assert.deepEqual(up, ['本轮第一段'], 'only what is earlier in this turn')
  assert.deepEqual(down, ['本轮后续'], 'and only what follows in it')
  assert.equal(scoped, true, 'and it says the scope was applied')

  const unscoped = blocksAround(texts, '锚点', identity)
  assert.equal(unscoped.scoped, false, 'without a scope everything is usable')
  assert.equal(unscoped.up.length, 3, 'including earlier turns')
})

test('a failed round leaves no trace in the thread and hands the question back', async () => {
  const { props, store } = await engine({
    annotations: [storedAnnotation()],
    pollScript: [{ status: 'failed', text: '', error: 'quota exceeded' }],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)
  await until(() => store.get().windows[0].status !== 'running', 'the failure to surface')

  const entry = store.get().windows[0]
  assert.equal(entry.status, 'failed')
  assert.equal(entry.error, 'quota exceeded')
  assert.equal(entry.input, '第二问', 'a retry must not mean retyping')
  assert.deepEqual(entry.messages.map((message) => message.text), ['第一问', '第一答'], 'nothing uncommitted is shown as the thread')
})

test('a failed round whose answer exists keeps the text, marked as unsaved', async () => {
  // The data-loss case: the model answered, storage refused. Throwing the text
  // away would cost another provider call to get back.
  const { client, props, store } = await engine({
    annotations: [storedAnnotation()],
    pollScript: [{ status: 'failed', text: '一段完整的回答', error: 'the answer could not be saved: domain is closed' }],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)
  await until(() => store.get().windows[0].status !== 'running', 'the failure to surface')

  const entry = store.get().windows[0]
  assert.equal(entry.status, 'failed')
  assert.equal(entry.messages.length, 4)
  assert.equal(entry.messages[3].text, '一段完整的回答', 'the answer stays readable')
  assert.equal(entry.messages[3].status, 'failed', 'and is marked as not part of the thread')
  assert.equal(entry.input, '', 'no question to hand back: the question was answered')

  // It must visibly say so, or the reader would take an unsaved answer for a
  // stored one.
  const overlay = client.registered['shell.overlay'].component()
  const markup = renderToStaticMarkup(React.createElement(overlay.type, overlay.props))
  assert.match(markup, /一段完整的回答/)
  assert.match(markup, /未保存到会话/)
  assert.match(markup, /重试/, 'the primary button offers the retry the failure invites')
})

test('a popup opens where it was asked to, and cannot be dragged off screen', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', { left: 100, top: 200, width: 40, layer: 0 })

  const key = store.get().windows[0].key
  assert.equal(store.get().windows[0].x, 100)
  assert.equal(store.get().windows[0].y, 210)

  props.onMove(key, -5000, -5000)
  assert.deepEqual([store.get().windows[0].x, store.get().windows[0].y], [8, 8])

  props.onMove(key, 99999, 99999)
  // 1280 - 380 - 8 wide, and only the header has to stay reachable vertically.
  assert.deepEqual([store.get().windows[0].x, store.get().windows[0].y], [892, 744])
})

test('a second thread opens offset from the first instead of exactly on top of it', async () => {
  const second = storedAnnotation({ id: 'a2', rounds: [] })
  const { props, store } = await engine({ annotations: [storedAnnotation(), second] })

  props.onOpenAnnotation('a1', { left: 100, top: 100, width: 40, layer: 0 })
  props.onOpenAnnotation('a2', { left: 100, top: 100, width: 40, layer: 0 })

  const windows = store.get().windows
  assert.equal(windows.length, 2, 'two concepts can be asked about at once')
  assert.equal(windows[1].y, windows[0].y + 26)
  assert.notEqual(windows[0].key, windows[1].key)
})

test('closing a thread mid-stream aborts the answer it was waiting on', async () => {
  const { client, props, store } = await engine({
    annotations: [storedAnnotation()],
    pollScript: [{ status: 'running', text: '半句' }, { status: 'done', text: '完了', annotationId: 'a1' }],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)

  await props.onClose(key)
  assert.deepEqual(store.get().windows, [])

  const aborted = client.requests.find((request) => request.method === 'abort')
  assert.ok(aborted, 'a closed thread must not keep a provider call running')
  assert.equal(aborted.payload.jobId, 'g1')

  // Whatever was already scheduled must not add a round after the fact.
  await settle()
  await settle()
  assert.deepEqual(store.get().windows, [])
})

test('switching sessions closes the threads, which belong to one session', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  assert.equal(store.get().windows.length, 1)

  client.setSession('session-2')
  await settle()

  assert.deepEqual(store.get().windows, [], 'a thread about the old session prose cannot stay open')
})

test('deleting an annotation closes the thread that was showing it', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)

  await props.onDeleteAnnotation(store.get().windows[0].key, 'a1')

  assert.deepEqual(store.get().windows, [])
  assert.ok(client.requests.some((request) => request.method === 'revoke'))
})

// ── A1: answers render as Markdown ──────────────────────────────────────────
//
// The real renderer is `MarkdownText` from the shell's atom package, reached
// through the shell's static registry. It cannot be loaded here (it pulls KaTeX
// CSS), so these drive a stand-in that reports what it was handed — which is what
// matters: WHICH renderer each kind of text goes through, what `streaming` says,
// and whether `codeLabels` keeps one identity across renders.

/**
 * Stand-in atoms that record their calls.
 *
 * `MarkdownText` is wrapped in `React.memo` on purpose: the real export is a memo
 * object, not a function, so this is the shape the bundle's detection must accept.
 *
 * @param calls - array the calls are appended to.
 * @returns a stand-in primitives namespace.
 */
function fakeAtoms(calls) {
  return {
    MarkdownText: React.memo((props) => {
      calls.push(props)
      return React.createElement('div', {
        'data-md': 'yes',
        'data-streaming': String(props.streaming === true),
        'data-copy': props.codeLabels === undefined ? 'none' : props.codeLabels.copyLabel,
        'data-labels': props.labels === undefined || props.labels.code === undefined ? 'none' : props.labels.code.copyLabel,
      }, props.text)
    }),
    MessageText: (props) => React.createElement('div', { 'data-plain': 'yes' }, props.text),
  }
}

const renderOverlay = (registered) => {
  const overlay = registered['shell.overlay'].component()
  return renderToStaticMarkup(React.createElement(overlay.type, overlay.props))
}

/** Render the sidebar entry — where the annotation count lives now that the badge is gone. */
const renderSidebar = (registered) => {
  const entry = registered['sidebar.footer.action'].component()
  return renderToStaticMarkup(React.createElement(entry.type, entry.props))
}

/** Render the Settings section — where the diagnostics moved, out of the reader's way. */
const renderSettings = (registered) => {
  const section = registered['settings.section'].component()
  return renderToStaticMarkup(React.createElement(section.type, section.props))
}

test('an answer goes through the shell Markdown renderer, a question stays literal', async () => {
  const calls = []
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, /data-md="yes"/, 'the stored answer is rendered by MarkdownText')
  assert.match(markup, /data-plain="yes"/, 'the reader\u2019s own question stays literal')
  assert.match(markup, /data-md="yes"[^>]*>第一答|>第一答</, 'the answer text reaches the renderer')

  // The attached paragraph is DOM visible text re-read from the page, not source
  // Markdown, so it must NOT be parsed: a literal `*` in it would become emphasis.
  const paragraphProps = calls.filter((call) => call.text === PARAGRAPH)
  assert.deepEqual(paragraphProps, [], 'the quoted paragraph never goes through MarkdownText')

  const markupWithParagraph = renderOverlay(client.registered)
  assert.match(markupWithParagraph, /这个方案里，示例锚点依赖两个独立端点。/, 'but the paragraph is still shown')
})

test('the streaming flag is true mid-round and false once the round settles', async () => {
  const calls = []
  const client = createClient({
    annotations: [storedAnnotation()],
    pollScript: [{ status: 'running', text: '半句' }, { status: 'done', text: '半句，以及结尾。', annotationId: 'a1' }],
  })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', SEGMENT)
  const key = client.overlayProps().store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)

  // The renderer only runs when the popup renders. In the page the store
  // subscription does that; under a one-shot static render it has to be explicit,
  // so wait on the popup's STATE and then render to observe the props.
  const answerText = () => {
    const messages = props.store.get().windows[0].messages
    return messages.length === 0 ? '' : messages[messages.length - 1].text
  }
  await until(() => answerText() === '半句', 'the streamed text to reach the popup state')
  renderOverlay(client.registered)

  const midRound = calls.find((call) => call.text === '半句')
  assert.ok(midRound, 'the streamed text reached the renderer')
  assert.equal(midRound.streaming, true, 'a streaming round tells the renderer so, so it keeps fences and TeX plain')

  await until(() => props.store.get().windows[0].status === 'idle', 'the round to settle')
  renderOverlay(client.registered)

  const settled = calls.filter((call) => call.text === '半句，以及结尾。')
  assert.ok(settled.length > 0, 'the settled text reaches the renderer')
  assert.equal(settled.every((call) => call.streaming === false), true,
    'and is marked settled, which is when highlighting and KaTeX are swapped in')
})

test('codeLabels keeps one identity across renders, or the streaming cache is dropped', async () => {
  // `MarkdownText` discards its whole incremental render cache when this prop's
  // identity changes. Building it inside the component would mean a new object on
  // every 150 ms poll, turning per-chunk parsing into a full re-parse each time.
  const calls = []
  const client = createClient({
    annotations: [storedAnnotation()],
    pollScript: [{ status: 'running', text: '半句' }, { status: 'done', text: '完整回答。', annotationId: 'a1' }],
  })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', SEGMENT)
  const key = client.overlayProps().store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)

  const answerText = () => {
    const messages = props.store.get().windows[0].messages
    return messages.length === 0 ? '' : messages[messages.length - 1].text
  }
  await until(() => answerText() === '半句', 'the streamed text to reach the popup state')
  renderOverlay(client.registered)
  await until(() => props.store.get().windows[0].status === 'idle', 'the round to settle')
  renderOverlay(client.registered)
  renderOverlay(client.registered)

  assert.ok(calls.length >= 2, `several renders should have happened, saw ${calls.length}`)
  const first = calls[0].codeLabels
  assert.equal(typeof first, 'object')
  assert.equal(first.copyLabel.length > 0, true,
    'the copy control gets a label: the atoms are cordis-free, so the copy arrives via props')
  for (const call of calls) {
    assert.equal(call.codeLabels, first, 'every render must receive the same object identity')
  }
})

test('without the shell atoms the popup still renders the answer as plain text', async () => {
  // The fallback path: `require` throws for the atom package. Nothing breaks, the
  // answer is still readable, and the diagnostics card says which path was taken.
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, /第一答/, 'the answer is still shown')
  assert.doesNotMatch(markup, /data-md="yes"/, 'and not through a renderer that is not there')
  // The fallback is reported in Settings now, not in a panel over the page.
  const settings = renderSettings(client.registered)
  assert.match(settings, /回落为纯文本/, 'Settings reports the fallback rather than hiding it')
  assert.doesNotMatch(settings, /MessageText/, 'and does not report a designed fallback as a defect')
})

test('Settings reports where the Host keeps the data', async () => {
  // The plugin cannot choose the storage path — DSH's JSON backend owns one root for the whole
  // process — so reporting the resolved one is the honest version of that answer. It arrives on
  // the ping reply, which is why the section has it without a second request.
  const { client } = await engine({ annotations: [storedAnnotation()] })
  const settings = renderSettings(client.registered)
  assert.match(settings, /inline_annotations\.json/, 'the resolved path is shown, not guessed by the reader')
})

test('Settings reports which renderer is live', async () => {
  const calls = []
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()

  const settings = renderSettings(client.registered)
  assert.match(settings, /Markdown 渲染/, 'the live path is named')
  // `MessageText` renders questions, which stay literal by design, so its absence is not a defect
  // and must not be reported as one — that line made a healthy plugin look broken in Settings.
  assert.doesNotMatch(settings, /MessageText/)
})

test('the answer renderer gets the labels DSH 0.2 asks for, and the 0.1 prop', async () => {
  // 0.2 renamed the prop: a flat `codeLabels` became `labels` with the copy nested at
  // `labels.code`. The word `codeLabels` appears nowhere in the 0.2 frontend bundle, and a
  // renderer handed neither shape throws instead of falling back — which is what took the
  // entire overlay down, underlines and create button included.
  const calls = []
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()
  client.overlayProps().onOpenAnnotation('a1', SEGMENT)

  const markup = renderOverlay(client.registered)
  assert.match(markup, /data-labels="复制"/, 'the 0.2 shape reaches the renderer')
  assert.match(markup, /data-copy="复制"/, 'and the 0.1 prop stays, for older harnesses')

  // Identity, not just shape: a new object per render would drop the streaming cache.
  const first = calls[0]
  renderOverlay(client.registered)
  const second = calls[calls.length - 1]
  assert.equal(first.labels, second.labels, 'the labels object keeps one identity across renders')
})

test('reader-facing copy follows the harness language', async () => {
  // The plugin registers its dictionaries with the harness locale service and reads the copy
  // through it; without this the English UI claim would be a claim about a dead code path.
  const { client, props } = await engine({ annotations: [storedAnnotation()], locale: 'en' })
  props.onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, />Send</, 'the primary button is English')
  assert.match(markup, />Delete note</, 'so is the destructive one')
  assert.match(markup, /1 rounds/, 'and the round counter')
  assert.doesNotMatch(markup, />发送</, 'no Chinese leaks into the same surface')
})

test('a language switch reaches an already-open popup', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()], locale: 'en' })
  props.onOpenAnnotation('a1', SEGMENT)
  assert.match(renderOverlay(client.registered), />Send</)

  client.setLocale('zh')
  assert.match(renderOverlay(client.registered), />发送</, 'the copy is re-read after the switch')
  assert.ok(store.get().copyRevision >= 1, 'and the switch is signalled to the store so React re-renders')
})

test('without a locale service the copy stays Chinese', async () => {
  // The fallback is load-bearing: `locale` is another plugin's service, so a harness where it
  // is missing must still produce a usable UI rather than raw keys.
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, />发送</)
  assert.doesNotMatch(markup, /thread\.send/, 'a missing key would render as the key itself')
})

test('the code-block labels follow the language and keep one identity', async () => {
  const calls = []
  const client = createClient({ annotations: [storedAnnotation()], locale: 'en' })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()
  client.overlayProps().onOpenAnnotation('a1', SEGMENT)

  const markup = renderOverlay(client.registered)
  assert.match(markup, /data-labels="Copy"/, 'the 0.2 label shape is translated')
  assert.match(markup, /data-copy="Copy"/, 'and so is the 0.1 one')

  const first = calls[calls.length - 1]
  renderOverlay(client.registered)
  const second = calls[calls.length - 1]
  assert.equal(first.labels, second.labels, 'the label object is rebuilt only on a language change')
})

test('a renderer failure is confined to the popup, not the whole overlay', () => {
  // Unit-level on purpose: `renderToStaticMarkup` rethrows instead of invoking error
  // boundaries, so the component's two halves are asserted directly.
  const { AnswerBoundary } = loadBundle().exports
  const derived = AnswerBoundary.getDerivedStateFromError(new Error('boom'))
  assert.ok(derived.error instanceof Error)
  assert.equal(derived.error.message, 'boom')

  const instance = new AnswerBoundary({ children: 'ok', onError: () => {} })
  assert.equal(instance.state.error, null)
  assert.equal(instance.render(), 'ok', 'healthy children pass straight through')

  instance.state = { error: new Error('renderer rejected its props') }
  const text = JSON.stringify(instance.render())
  assert.ok(text.includes('渲染失败'), `the panel reports the failure, got ${text.slice(0, 120)}`)
  assert.ok(text.includes('renderer rejected its props'), 'and names the reason, so it can be reported')
})

test('a Markdown-rendered answer is not wrapped in pre-wrap', async () => {
  // `white-space` is inherited, so leaving `pre-wrap` on the wrapper would turn the
  // soft line breaks inside a Markdown paragraph into hard ones and the answer
  // would not look like the same text in the transcript. The question and the
  // quoted paragraph keep theirs, so this asserts on the answer's wrapper
  // specifically rather than on "pre-wrap appears somewhere".
  const MARKDOWN_WRAPPER = 'word-break:break-word;color:#ffffff'
  const PLAIN_WRAPPER = 'white-space:pre-wrap;word-break:break-word;color:#ffffff'

  const calls = []
  const client = createClient({ annotations: [storedAnnotation()] })
  const withAtoms = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  withAtoms.exports.apply(client.ctx)
  await settle()
  client.overlayProps().onOpenAnnotation('a1', SEGMENT)
  const markdownMarkup = renderOverlay(client.registered)
  assert.match(markdownMarkup, new RegExp(MARKDOWN_WRAPPER), 'the answer wrapper drops pre-wrap')
  assert.doesNotMatch(markdownMarkup, new RegExp(PLAIN_WRAPPER), 'and does not keep the plain-text one')

  const plainClient = createClient({ annotations: [storedAnnotation()] })
  const withoutAtoms = loadBundle({ fetch: plainClient.fetchStub })
  withoutAtoms.exports.apply(plainClient.ctx)
  await settle()
  plainClient.overlayProps().onOpenAnnotation('a1', SEGMENT)
  const plainMarkup = renderOverlay(plainClient.registered)
  assert.match(plainMarkup, new RegExp(PLAIN_WRAPPER), 'the fallback still needs it')
})

test('the popup pins the markdown theme tokens so code stays readable in both themes', async () => {
  // In the light theme `--dsw-alias-markdown-inline-code` is near-white while the
  // popup inherits white text, so inline code would be invisible. The pinned values
  // come from the static palette, which is the same under both theme selectors.
  const calls = []
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub, primitives: fakeAtoms(calls) })
  bundle.exports.apply(client.ctx)
  await settle()
  client.overlayProps().onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  // Pinned by reference to the palette, not by literal colour, so a palette change
  // cannot leave a stale value behind.
  assert.match(markup, /--dsw-alias-markdown-inline-code:var\(--dsw-static-neutral-bluish-850\)/,
    'inline code must be pinned: its text colour is inherited white')
  assert.match(markup, /--dsw-alias-markdown-code-block:var\(--dsw-static-neutral-bluish-900\)/,
    'fenced code background pinned so the popup stays consistent')
  assert.match(markup, /--shiki-foreground:var\(--dsw-static-neutral-bluish-50\)/,
    'shiki code text is theme-driven and would otherwise be dark-on-dark')
})

// ── what a round cost ───────────────────────────────────────────────────────

test('a stored round shows what it cost, and one without usage shows nothing', async () => {
  const withUsage = storedAnnotation({
    rounds: [{
      seq: 0,
      userText: '第一问',
      assistantText: '第一答',
      provider: 'p',
      model: 'm',
      at: 1,
      usage: { inputTokens: 1234, outputTokens: 456, cacheReadTokens: 890 },
    }],
  })
  const client = createClient({ annotations: [withUsage] })
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()
  client.overlayProps().onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, /↑1,234/, 'the uncached prompt is shown')
  assert.match(markup, /↓456/, 'and the completion')
  assert.match(markup, /缓存 890/, 'the cache share is its own number: it is the evidence the prefix is reused')

  // A round stored before usage existed has no field at all, and must not render a
  // row of zeros claiming it was free.
  const legacyClient = createClient({ annotations: [storedAnnotation()] })
  const legacy = loadBundle({ fetch: legacyClient.fetchStub })
  legacy.exports.apply(legacyClient.ctx)
  await settle()
  legacyClient.overlayProps().onOpenAnnotation('a1', SEGMENT)
  const legacyMarkup = renderOverlay(legacyClient.registered)
  assert.doesNotMatch(legacyMarkup, /↑/, 'nothing reported, nothing shown')
})

test('the usage line arrives with the round it belongs to', async () => {
  const client = createClient({ annotations: [storedAnnotation()] })
  // The poll carries the usage the registry captured from the stream.
  client.fetchStub = (() => {
    const original = client.fetchStub
    return async (url, init) => {
      const body = JSON.parse(init.body)
      if (body.method !== 'poll') return original(url, init)
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { sessionId: 'session-1', jobId: body.payload.jobId, status: 'done', text: '第二轮回答', error: null, truncated: false, usage: { inputTokens: 900, outputTokens: 100, cacheReadTokens: 800 }, annotationId: 'a1', roundSeq: 1 } }) }
    }
  })()
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', SEGMENT)
  const key = props.store.get().windows[0].key
  props.onInput(key, '第二问')
  await props.onSend(key)
  await until(() => props.store.get().windows[0].status === 'idle', 'the round to settle')

  const markup = renderOverlay(client.registered)
  assert.match(markup, /↑900/, 'the round that just committed carries its own cost')
  assert.match(markup, /缓存 800/)
})

// ── size, and what a resize does and does not affect ────────────────────────

test('resizing is clamped on both axes, whatever the drag asks for', async () => {
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', SEGMENT)
  const key = props.store.get().windows[0].key
  assert.equal(props.store.get().windows[0].height, null, 'a fresh popup is content-sized')

  props.onResize(key, 500, 420)
  assert.deepEqual([props.store.get().windows[0].width, props.store.get().windows[0].height], [500, 420])

  // Below the floor, and above the ceiling for a 1280x800 viewport.
  props.onResize(key, 10, 10)
  assert.deepEqual([props.store.get().windows[0].width, props.store.get().windows[0].height], [320, 240])
  props.onResize(key, 9999, 9999)
  assert.deepEqual([props.store.get().windows[0].width, props.store.get().windows[0].height], [760, 640],
    '760 is the absolute width cap; height is 80% of an 800px viewport')
})

test('a resize belongs to the window it was made on, and is never persisted', async () => {
  const { bundle, props, store } = await engine({
    annotations: [storedAnnotation(), storedAnnotation({ id: 'a2', rounds: [] })],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onResize(key, 520, 460)
  props.onMove(key, 300, 200)
  assert.deepEqual([store.get().windows[0].width, store.get().windows[0].height], [520, 460])
  assert.deepEqual([store.get().windows[0].x, store.get().windows[0].y], [300, 200])
  assert.equal(bundle.localStorage.size, 0, 'window geometry is view state and never goes to storage')

  // The next popup is a different window: default size, and placed beside the span it
  // was opened from rather than where the last one happened to be dragged to. A drawn
  // segment carries `left`/`top`/`width`, so the popup opens just under its line
  // (`top + 10`), offset by the 26px step for the popup already open.
  props.onOpenAnnotation('a2', { left: 10, top: 20, width: 30, layer: 0 })
  const second = store.get().windows[1]
  assert.deepEqual([second.width, second.height], [380, null],
    'the default width, with content-driven height')
  assert.deepEqual([second.x, second.y], [8, 56], 'default placement next to the anchor')
})

test('closing a window and opening the thread again starts from the default size', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onResize(key, 600, 500)
  assert.deepEqual([store.get().windows[0].width, store.get().windows[0].height], [600, 500])

  await props.onClose(key)
  assert.deepEqual(store.get().windows, [], 'closing forgets the window, size included')

  props.onOpenAnnotation('a1', SEGMENT)
  const reopened = store.get().windows[0]
  assert.deepEqual([reopened.width, reopened.height], [380, null], 'a new window starts at the default size')
})

test('a minimized window is the same window, so summoning it again keeps its size', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onResize(key, 600, 500)

  props.onToggleMinimize(key)
  assert.equal(store.get().windows[0].minimized, true)
  assert.deepEqual([store.get().windows[0].width, store.get().windows[0].height], [600, 500],
    'minimizing collapses the window, it does not replace it')

  props.onOpenAnnotation('a1', SEGMENT)
  assert.equal(store.get().windows.length, 1,
    'summoning a minimized thread un-minimizes it instead of opening a second one')
  const entry = store.get().windows[0]
  assert.equal(entry.minimized, false)
  assert.deepEqual([entry.width, entry.height], [600, 500], 'and it comes back at the size it had')
})

// ── the whole window has to stay reachable ──────────────────────────────────

test('a popup that would hang off the bottom is pulled up once its height is known', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onMove(key, 300, 700)
  assert.equal(store.get().windows[0].y, 700, 'nothing is corrected before a height is known')

  // The viewport is 1280x800 and the popup rendered 300px tall, so at y=700 its input
  // box and its resize corner sat 200px below the bottom edge where nothing is clickable.
  props.onMeasured(key, 300)
  const corrected = store.get().windows[0]
  assert.equal(corrected.measuredHeight, 300)
  assert.equal(corrected.y, 800 - 300 - 8, 'the bottom edge lands one margin above the floor')

  // Re-reporting the same height must not re-render: the popup reports after every
  // frame while streaming, so an unstable report would be a render loop.
  const before = store.get().windows[0]
  props.onMeasured(key, 300)
  assert.equal(store.get().windows[0], before, 'a repeat report changes nothing')
})

test('enlarging a popup pulls it up rather than letting its bottom edge leave the screen', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onMove(key, 300, 500)

  props.onResize(key, 520, 640)
  const entry = store.get().windows[0]
  assert.equal(entry.height, 640, '640 is the 80% cap for an 800px viewport')
  assert.equal(entry.y, 800 - 640 - 8, 'and the corner being dragged stays on screen')
})

test('a tall popup cannot be dragged down past the bottom edge', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onMeasured(key, 500)
  props.onMove(key, 300, 740)
  assert.equal(store.get().windows[0].y, 800 - 500 - 8,
    'the title bar alone is not enough: the input box has to come along')
})

test('a popup taller than the viewport keeps its header at the top', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onMove(key, 300, 600)
  props.onMeasured(key, 2000)
  assert.equal(store.get().windows[0].y, 8, 'nothing can fit, so the reachable part wins')
})

test('a minimized popup can still be widened, and keeps the height it was given', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onToggleMinimize(key)

  props.onResizeWidth(key, 520)
  assert.equal(store.get().windows[0].width, 520)
  assert.equal(store.get().windows[0].height, null, 'width only: there is no body to set a height on')

  props.onToggleMinimize(key)
  props.onResize(key, 520, 460)
  props.onToggleMinimize(key)
  props.onResizeWidth(key, 9999)
  assert.equal(store.get().windows[0].width, 760, 'still clamped to the width cap')
  assert.equal(store.get().windows[0].height, 460, 'the height the reader chose survives')
})

test('the resize corner is drawn, and its target is larger than the drawing', async () => {
  const { client, props } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const markup = renderOverlay(client.registered)

  assert.match(markup, /nwse-resize/, 'the corner still says what it does')
  assert.match(markup, /拖动改变大小/, 'and what it is, on hover')
  // The visible grip: 135° strokes in the corner. Without a drawn mark the whole
  // handle was invisible until the cursor happened to land on it.
  assert.match(markup, /repeating-linear-gradient\(135deg/, 'the grip is drawn, not implied')
  // A 26px target around a 12px mark: the reader aims at the corner, not at a pixel.
  assert.match(markup, /width:26px;height:26px/, 'the target is bigger than the mark')
})

test('a minimized popup offers a width handle and no height handle', async () => {
  const { client, props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  props.onToggleMinimize(store.get().windows[0].key)
  const markup = renderOverlay(client.registered)

  assert.match(markup, /ew-resize/, 'width stays adjustable')
  assert.match(markup, /拖动改变宽度/)
  assert.doesNotMatch(markup, /nwse-resize/, 'height is not offered while there is no body to give it to')
})

// ── where a window was left, for as long as the page lives ──────────────────

test('a closed thread reopens where the reader left it, and only that thread does', async () => {
  const { bundle, props, store } = await engine({
    annotations: [storedAnnotation(), storedAnnotation({ id: 'a2', rounds: [] })],
  })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  props.onMove(key, 300, 200)
  await props.onClose(key)
  assert.deepEqual(store.get().windows, [])

  props.onOpenAnnotation('a1', SEGMENT)
  const again = store.get().windows[0]
  assert.deepEqual([again.x, again.y], [300, 200], 'the same thread comes back where it was put')
  assert.deepEqual([again.width, again.height], [380, null], 'and still at the default size')

  // A different annotation is a different window, so it opens beside its own words
  // rather than inheriting where the last thread was dragged.
  await props.onClose(again.key)
  props.onOpenAnnotation('a2', SEGMENT)
  const other = store.get().windows[0]
  assert.deepEqual([other.x, other.y], [8, 30], 'not where a1 was left')
  assert.equal(bundle.localStorage.size, 0, 'and none of it is persisted')
})

test('a remembered position is clamped, never replayed blindly', async () => {
  const { props, store } = await engine({ annotations: [storedAnnotation()] })
  props.onOpenAnnotation('a1', SEGMENT)
  const key = store.get().windows[0].key
  // Dragged far past every edge: what gets remembered is the clamped spot actually used.
  props.onMove(key, 99999, 99999)
  assert.deepEqual(
    [store.get().windows[0].x, store.get().windows[0].y],
    [1280 - 380 - 8, 800 - 48 - 8],
  )

  await props.onClose(key)
  props.onOpenAnnotation('a1', SEGMENT)
  assert.deepEqual(
    [store.get().windows[0].x, store.get().windows[0].y],
    [1280 - 380 - 8, 800 - 48 - 8],
    'the remembered value is clamped on the way back in too',
  )
})

// ── stacked annotations ─────────────────────────────────────────────────────

test('clicking one of several stacked annotations asks which, then opens it', async () => {
  // Overlapping but DIFFERENT spans, which is the case that actually occurs: two
  // annotations on the exact same span cannot both be live, because creating one is
  // idempotent for its span.
  const second = storedAnnotation({
    id: 'a2',
    rounds: [],
    anchor: { ...storedAnnotation().anchor, quote: '两个独立端点', start: 28, end: 34 },
  })
  const client = createClient({ annotations: [storedAnnotation(), second] })
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  // `stack` is what `measure` attaches to a segment; passing it directly is the same
  // input the overlay hands over on a click.
  props.onOpenAnnotation('a1', { left: 10, width: 30, top: 20, layer: 0, stack: ['a1', 'a2'] })
  assert.equal(props.store.get().windows.length, 0, 'nothing opens before the reader chooses')

  const chooser = props.store.get().chooser
  assert.deepEqual(chooser.ids, ['a1', 'a2'])
  const markup = renderOverlay(client.registered)
  assert.match(markup, /这里有 2 条批注/)
  // Each entry names its own thread by the text it is anchored to, plus its rounds.
  assert.match(markup, /“示例锚点” · 1 轮/)
  assert.match(markup, /“两个独立端点” · 0 轮/)

  props.onChoose('a2')
  assert.equal(props.store.get().chooser, null, 'the chooser dismisses itself')
  const opened = props.store.get().windows
  assert.equal(opened.length, 1)
  assert.equal(opened[0].annotationId, 'a2', 'the one that was picked')
})

test('a single underline still opens in one click, with no chooser', async () => {
  const client = createClient({ annotations: [storedAnnotation()] })
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', { left: 10, width: 30, top: 20, layer: 0, stack: ['a1'] })
  assert.equal(props.store.get().chooser, null, 'the common path must not gain a step')
  assert.equal(props.store.get().windows.length, 1)
})

test('dismissing the chooser leaves no thread open', async () => {
  const second = storedAnnotation({ id: 'a2', rounds: [] })
  const client = createClient({ annotations: [storedAnnotation(), second] })
  const bundle = loadBundle({ fetch: client.fetchStub })
  bundle.exports.apply(client.ctx)
  await settle()

  const props = client.overlayProps()
  props.onOpenAnnotation('a1', { left: 10, width: 30, top: 20, layer: 0, stack: ['a1', 'a2'] })
  props.onDismissChooser()
  assert.equal(props.store.get().chooser, null)
  assert.equal(props.store.get().windows.length, 0)
})
