// Tests for the side thread's pure state algebra.
//
// Run: node tests/popup-model.test.mjs
//
// Lifted out of the shipped bundle the same way `client-core.test.mjs` lifts the
// anchor logic — a copy could pass while the artifact is broken.
//
// The invariant under test is the one the whole batch-2 flow rests on: what a
// popup RENDERS must equal the rounds that are actually STORED. A round exists
// only once it completed, so an unfinished or failed attempt must never look like
// part of the thread, or the reader is shown a conversation the model never saw.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/**
 * Lift one marked region out of the shipped bundle, asserting self-containment.
 *
 * @param name - the region name, matching the `#region` markers.
 * @returns the region body.
 */
function readRegion(name) {
  const startMarker = `// #region ${name}`
  const endMarker = `// #endregion ${name}`
  const from = source.indexOf(startMarker)
  const to = source.indexOf(endMarker)
  assert.notEqual(from, -1, `the region ${name} must exist in lib/client.js`)
  assert.ok(to > from, `the region ${name} must be terminated`)
  const body = source.slice(from + startMarker.length, to)
  const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  for (const forbidden of [/\brequire\s*\(/, /\bwindow\b/, /\bdocument\b/, /\bmodule\b/]) {
    assert.equal(forbidden.test(code), false, `the region ${name} must not reference ${forbidden}`)
  }
  return body
}

test('the shipped bundle carries a self-contained popup-model region', () => {
  assert.ok(readRegion('popup-model').length > 0)
})

const model = new Function(`${readRegion('popup-model')}\nreturn {
  POPUP_WIDTH, POPUP_MARGIN, POPUP_HEADER_KEEP,
  POPUP_MIN_WIDTH, POPUP_MAX_WIDTH, POPUP_MIN_HEIGHT, POPUP_MAX_HEIGHT_RATIO,
  messagesFromRounds, beginRound, withAnswerText, settleRound,
  dropUncommitted, isTerminalStatus, clampPopupPosition, popupOrigin, roundCount,
  isComponentType, chooseRenderers, formatCount, formatUsage, clampPopupSize, keepOnScreen, overlappingAt,
}`)()

const round = (userText, assistantText) => ({ seq: 0, userText, assistantText, provider: 'p', model: 'm', at: 1 })

test('stored rounds render as alternating user and assistant messages', () => {
  const messages = model.messagesFromRounds([round('第一问', '第一答'), round('第二问', '第二答')])
  assert.deepEqual(messages.map((message) => [message.role, message.text]), [
    ['user', '第一问'],
    ['assistant', '第一答'],
    ['user', '第二问'],
    ['assistant', '第二答'],
  ])
  assert.deepEqual(messages.map((message) => message.status), ['done', 'done', 'done', 'done'])
})

test('an annotation with no rounds renders as an empty thread, not a broken one', () => {
  assert.deepEqual(model.messagesFromRounds([]), [])
  assert.deepEqual(model.messagesFromRounds(undefined), [])
})

test('a started round ends in an empty streaming answer and does not mutate its input', () => {
  const before = model.messagesFromRounds([round('第一问', '第一答')])
  const frozen = JSON.parse(JSON.stringify(before))
  const after = model.beginRound(before, '第二问')

  assert.deepEqual(before, frozen, 'the committed list must be left untouched')
  assert.equal(after.length, 4)
  assert.deepEqual(after[2], { role: 'user', text: '第二问', status: 'done', error: null, usage: null })
  assert.deepEqual(after[3], { role: 'assistant', text: '', status: 'streaming', error: null, usage: null })
})

test('the streamed text replaces the answer rather than appending to it', () => {
  // The Host returns the whole answer on every poll, so assignment is what keeps
  // a repeated or out-of-order response from duplicating a fragment.
  const started = model.beginRound([], '问')
  const first = model.withAnswerText(started, '锚点')
  assert.equal(first[1].text, '锚点')

  const repeated = model.withAnswerText(first, '锚点')
  assert.equal(repeated, first, 'an unchanged answer must return the same array so React skips the render')

  const grown = model.withAnswerText(first, '锚点是源文本空间的坐标')
  assert.equal(grown[1].text, '锚点是源文本空间的坐标', 'the text is what the Host last reported, not a concatenation')
  assert.equal(grown.length, 2)
})

test('only a trailing streaming answer is updated', () => {
  const settled = model.messagesFromRounds([round('问', '答')])
  assert.equal(model.withAnswerText(settled, '别的东西'), settled, 'a committed answer is never rewritten')
  assert.deepEqual(model.withAnswerText([], 'x'), [])
})

test('settling marks the answer and keeps its text', () => {
  const streaming = model.withAnswerText(model.beginRound(model.messagesFromRounds([round('a', 'b')]), 'c'), 'd')

  const done = model.settleRound(streaming, 'done', null)
  assert.equal(done[3].text, 'd')
  assert.equal(done[3].status, 'done')
  assert.equal(done[3].error, null)

  const failed = model.settleRound(streaming, 'failed', 'quota exceeded')
  assert.equal(failed[3].text, 'd', 'a failed round keeps the text it produced')
  assert.equal(failed[3].status, 'failed')
  assert.equal(failed[3].error, 'quota exceeded')

  assert.equal(model.settleRound([], 'done', null).length, 0)
})

test('a streamed round settles into exactly what a stored round renders as', () => {
  // This is the invariant: what was streamed and committed must be
  // indistinguishable from what a reload of the same record produces. If it ever
  // drifts, a reader sees a different thread before and after a refresh.
  const committed = model.messagesFromRounds([round('第一问', '第一答')])
  const settled = model.settleRound(model.withAnswerText(model.beginRound(committed, '第二问'), '第二答'), 'done', null)
  const reloaded = model.messagesFromRounds([round('第一问', '第一答'), round('第二问', '第二答')])
  assert.deepEqual(settled, reloaded)
})

test('an uncommitted round is dropped, with the question that produced it', () => {
  const committed = model.messagesFromRounds([round('第一问', '第一答')])

  const streaming = model.beginRound(committed, '第二问')
  assert.deepEqual(model.dropUncommitted(streaming), committed)

  const failed = model.settleRound(streaming, 'failed', 'nope')
  assert.deepEqual(model.dropUncommitted(failed), committed, 'a failed answer is not part of the thread either')

  assert.deepEqual(model.dropUncommitted(committed), committed, 'a committed round is never dropped')
  assert.deepEqual(model.dropUncommitted([]), [])
})

test('dropping an uncommitted round tolerates a lone answer with no question', () => {
  const orphan = [{ role: 'assistant', text: '半句', status: 'streaming', error: null }]
  assert.deepEqual(model.dropUncommitted(orphan), [])
})

test('terminal statuses are exactly the ones polling can stop on', () => {
  assert.equal(model.isTerminalStatus('done'), true)
  assert.equal(model.isTerminalStatus('failed'), true)
  assert.equal(model.isTerminalStatus('aborted'), true)
  assert.equal(model.isTerminalStatus('running'), false)
  assert.equal(model.isTerminalStatus('idle'), false)
  assert.equal(model.isTerminalStatus(undefined), false)
})

test('a popup is clamped so its header always stays reachable', () => {
  const viewport = { width: 1280, height: 800 }
  assert.deepEqual(model.clampPopupPosition(100, 200, null, viewport), { x: 100, y: 200 })

  assert.deepEqual(model.clampPopupPosition(-50, -50, null, viewport), { x: model.POPUP_MARGIN, y: model.POPUP_MARGIN })
  assert.deepEqual(model.clampPopupPosition(99999, 99999, null, viewport), {
    x: 1280 - model.POPUP_WIDTH - model.POPUP_MARGIN,
    // The body may run past the bottom; the header may not, or there is no handle.
    y: 800 - model.POPUP_HEADER_KEEP - model.POPUP_MARGIN,
  })
})

test('a viewport too small to hold a popup produces a sensible corner, not an inverted one', () => {
  const tiny = { width: 200, height: 100 }
  const placed = model.clampPopupPosition(500, 500, null, tiny)
  assert.ok(placed.x >= model.POPUP_MARGIN, 'the left edge never goes negative')
  assert.ok(placed.y >= model.POPUP_MARGIN)
  assert.equal(Number.isFinite(placed.x), true)
  // A viewport of zero size must not produce NaN.
  const empty = model.clampPopupPosition(10, 10, null, {})
  assert.deepEqual(empty, { x: model.POPUP_MARGIN, y: model.POPUP_MARGIN })
})

test('a new popup opens near its selection and steps away from the ones already open', () => {
  const viewport = { width: 1280, height: 800 }
  const rect = { left: 100, top: 200, right: 140, bottom: 220 }

  assert.deepEqual(model.popupOrigin(rect, 0, viewport), { x: 100, y: 230 })
  assert.deepEqual(model.popupOrigin(rect, 1, viewport), { x: 100, y: 256 })
  // With no selection to sit near, it opens in a readable place instead.
  assert.deepEqual(model.popupOrigin(null, 0, viewport), { x: 72, y: 96 })
  assert.deepEqual(model.popupOrigin(undefined, 0, viewport), { x: 72, y: 96 })
})

test('the round count is the number of committed rounds, not of messages', () => {
  assert.equal(model.roundCount([]), 0)
  assert.equal(model.roundCount(model.messagesFromRounds([round('a', 'b')])), 1)
  assert.equal(model.roundCount(model.messagesFromRounds([round('a', 'b'), round('c', 'd')])), 2)
  assert.equal(model.roundCount(undefined), 0)
})

// Batch 3 (A1): choosing what renders an answer.

const fallback = { Answer: 'fallback-answer', Question: 'fallback-question' }

test('a memo component is a component, not a rejected object', () => {
  // The trap this rule exists for: the shell's `MarkdownText` is `React.memo(...)`,
  // which is an OBJECT carrying a `$$typeof` symbol rather than a function. A
  // `typeof === 'function'` check would reject the real renderer and fall back to
  // plain text while everything looked healthy — the feature would silently not
  // exist rather than fail.
  const memoised = { $$typeof: Symbol.for('react.memo'), type: () => null, compare: null }
  assert.equal(model.isComponentType(memoised), true, 'a memo object is renderable')
  assert.equal(model.isComponentType(Symbol.for('react.forward_ref') && { $$typeof: Symbol.for('react.forward_ref') }), true)

  assert.equal(model.isComponentType(function named() {}), true)
  assert.equal(model.isComponentType(() => null), true)
  assert.equal(model.isComponentType(null), false)
  assert.equal(model.isComponentType(undefined), false)
  assert.equal(model.isComponentType({}), false, 'a plain object is not a component')
  assert.equal(model.isComponentType('div'), false, 'a host tag string is not accepted here')
  assert.equal(model.isComponentType(42), false)
  assert.equal(model.isComponentType([]), false)
})

test('the shell atoms are used when present, and the fallbacks only when they are not', () => {
  const MarkdownText = { $$typeof: Symbol.for('react.memo'), type: () => null }
  const MessageText = () => null

  const both = model.chooseRenderers({ MarkdownText, MessageText }, fallback)
  assert.equal(both.markdown, true)
  assert.equal(both.Answer, MarkdownText)
  assert.equal(both.Question, MessageText)

  // No atoms at all: plain text, and the diagnostics line says so.
  for (const empty of [null, undefined, {}]) {
    const none = model.chooseRenderers(empty, fallback)
    assert.equal(none.markdown, false, `primitives=${JSON.stringify(empty)}`)
    assert.equal(none.Answer, fallback.Answer)
    assert.equal(none.Question, fallback.Question)
  }

  // One atom missing is a partial upgrade, not a reason to lose the other.
  const partial = model.chooseRenderers({ MarkdownText }, fallback)
  assert.equal(partial.markdown, true)
  assert.equal(partial.Answer, MarkdownText)
  assert.equal(partial.Question, fallback.Question, 'a question still renders literally')

  // A field that exists but is not renderable counts as missing.
  for (const junk of ['MarkdownText', 7, {}, []]) {
    const broken = model.chooseRenderers({ MarkdownText: junk, MessageText }, fallback)
    assert.equal(broken.markdown, false, `MarkdownText=${JSON.stringify(junk)}`)
    assert.equal(broken.Answer, fallback.Answer)
    assert.equal(broken.Question, MessageText, 'the still-valid atom is kept')
  }
})

// What a round cost.

test('counts are grouped so four digits stay readable', () => {
  assert.equal(model.formatCount(0), '0')
  assert.equal(model.formatCount(7), '7')
  assert.equal(model.formatCount(999), '999')
  assert.equal(model.formatCount(1000), '1,000')
  assert.equal(model.formatCount(1234), '1,234')
  assert.equal(model.formatCount(1234567), '1,234,567')
  // Never render a negative or fractional count as if it were a measurement.
  assert.equal(model.formatCount(-5), '0')
  assert.equal(model.formatCount(12.6), '13')
})

test('usage keeps the cached share as its own line', () => {
  const line = model.formatUsage({ inputTokens: 1234, outputTokens: 456, cacheReadTokens: 890, reasoningTokens: 210 })
  assert.equal(line, '↑1,234 · ↓456 · 缓存 890 · 思考 210')
  // The cache share is what proves the prefix is being reused, so it must be visible
  // rather than folded into the prompt size.
  assert.match(line, /缓存 890/)
})

test('an unreported count is omitted, and a reported zero is shown', () => {
  assert.equal(model.formatUsage({ inputTokens: 10, outputTokens: 2 }), '↑10 · ↓2')
  assert.equal(model.formatUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }), '↑10 · ↓2 · 缓存 0',
    'the first round genuinely reuses nothing, which is worth showing')
})

test('nothing trustworthy yields no line at all', () => {
  for (const value of [null, undefined, {}, { inputTokens: 10 }, { outputTokens: 2 }, 'usage', 42]) {
    assert.equal(model.formatUsage(value), null, JSON.stringify(value))
  }
})

// Geometry: bounded on both axes.

test('a popup size is clamped into the usable range', () => {
  const desktop = { width: 1400, height: 900 }
  assert.deepEqual(model.clampPopupSize({ width: 380, height: 500 }, desktop), { width: 380, height: 500 })
  // Too small in either axis.
  assert.deepEqual(model.clampPopupSize({ width: 10, height: 10 }, desktop), { width: model.POPUP_MIN_WIDTH, height: model.POPUP_MIN_HEIGHT })
  // Too large: the height cap is a share of the viewport, the width cap is absolute.
  const huge = model.clampPopupSize({ width: 5000, height: 5000 }, desktop)
  assert.equal(huge.width, model.POPUP_MAX_WIDTH)
  assert.equal(huge.height, Math.round(900 * model.POPUP_MAX_HEIGHT_RATIO))
})

test('a viewport smaller than the minimum cannot invert the clamp', () => {
  // A popup left at its 760px width cap, seen in a narrower window, must not overflow it.
  const narrow = { width: 400, height: 300 }
  const clamped = model.clampPopupSize({ width: 760, height: 900 }, narrow)
  assert.equal(clamped.width, 400 - 2 * model.POPUP_MARGIN)
  assert.ok(clamped.height >= model.POPUP_MIN_HEIGHT, 'the height floor wins over the ratio on a short viewport')
  assert.equal(clamped.height, model.POPUP_MIN_HEIGHT)

  const degenerate = model.clampPopupSize({ width: 500, height: 500 }, {})
  assert.equal(degenerate.width, model.POPUP_MIN_WIDTH)
  assert.equal(degenerate.height, model.POPUP_MIN_HEIGHT)
  assert.equal(Number.isFinite(degenerate.width) && Number.isFinite(degenerate.height), true)
})

test('a popup is pulled up until its whole height fits', () => {
  const viewport = { width: 1280, height: 800 }
  // 300px tall, opened low: its bottom edge would land 200px below the viewport.
  assert.equal(model.keepOnScreen(700, 300, viewport), 800 - 300 - model.POPUP_MARGIN)
  // Already fits: nothing is moved.
  assert.equal(model.keepOnScreen(100, 300, viewport), 100)
  // Above the top margin: pushed down to it.
  assert.equal(model.keepOnScreen(-40, 300, viewport), model.POPUP_MARGIN)
})

test('an unmeasured height constrains nothing', () => {
  const viewport = { width: 1280, height: 800 }
  // 0 is the "not measured yet" value, and the others are what a missing or broken
  // measurement can look like. All of them must leave the requested top alone rather
  // than snap the popup somewhere on their own.
  for (const height of [0, null, undefined, -5, NaN, Infinity, '300']) {
    assert.equal(model.keepOnScreen(700, height, viewport), 700, String(height))
  }
})

test('a popup taller than the screen keeps its header at the top margin', () => {
  // 2000px of popup cannot fit an 800px viewport. Fitting is impossible, so the rule
  // degrades to the one thing that still matters: the header stays reachable.
  assert.equal(model.keepOnScreen(500, 2000, { width: 1280, height: 800 }), model.POPUP_MARGIN)
  // Same for a viewport that reports no height at all.
  assert.equal(model.keepOnScreen(500, 300, {}), model.POPUP_MARGIN)
})

// Telling stacked annotations apart.
const segment = (annotationId, left, width, top) => ({ annotationId, left, width, top })

test('a click with nothing stacked returns just the clicked annotation', () => {
  const segments = [segment('a', 100, 60, 200), segment('b', 400, 60, 200)]
  assert.deepEqual(model.overlappingAt({ segments, clicked: segments[0] }), ['a'])
})

test('two annotations on the same words are both offered, clicked first', () => {
  const clicked = segment('lower', 100, 60, 203)
  const segments = [segment('upper', 100, 60, 200), clicked]
  assert.deepEqual(model.overlappingAt({ segments, clicked }), ['lower', 'upper'])
  // Order follows the clicked one, not the array, so the popover always lists the
  // line the reader actually hit first.
  const fromUpper = model.overlappingAt({ segments, clicked: segments[0] })
  assert.deepEqual(fromUpper, ['upper', 'lower'])
})

test('side-by-side on one line is not a stack', () => {
  const clicked = segment('a', 100, 40, 200)
  const segments = [clicked, segment('b', 141, 40, 200)]
  assert.deepEqual(model.overlappingAt({ segments, clicked }), ['a'],
    'an underline ending where the next begins is not an overlap')
})

test('a wrapped underline is one annotation, not several', () => {
  const clicked = segment('a', 100, 40, 300)
  const segments = [segment('a', 0, 200, 283), clicked, segment('b', 120, 50, 303)]
  // `a` appears three times across its line wraps; it must be listed once, and `b`
  // must still be found because its line is genuinely stacked.
  assert.deepEqual(model.overlappingAt({ segments, clicked }), ['a', 'b'])
})

test('a line far below is not stacked even at the same x', () => {
  const clicked = segment('a', 100, 60, 200)
  const segments = [clicked, segment('b', 100, 60, 240)]
  assert.deepEqual(model.overlappingAt({ segments, clicked }), ['a'])
  // And a wider tolerance finds it, which is what the parameter is for.
  assert.deepEqual(model.overlappingAt({ segments, clicked, tolerance: 40 }), ['a', 'b'])
})
