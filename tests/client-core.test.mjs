// Tests for the browser half's pure anchor logic.
//
// Run: node tests/client-core.test.mjs
//
// The functions under test are lifted out of `lib/client.js` — the shipped
// bundle — rather than duplicated into a testable module, because a copy could
// pass while the artifact is broken. The extraction is what makes a hand-written
// bundle testable with no build step, and it is why the region's self-containment
// is asserted first.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { foldForMatch, resolveAnchor } from '../lib/anchor-core.mjs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/**
 * Lift one marked region out of the shipped bundle.
 *
 * The region must be self-contained — a stray `require`, `window`, `document` or
 * `module` reference would only fail at runtime in the browser, so it is asserted
 * here. Whole-line comments are stripped before that check, or the prose
 * describing the rule would trip it.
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
  // Strip BOTH comment forms before scanning for forbidden references. Stripping
  // only `//` lines left the check weaker than it looked: a JSDoc block saying
  // "in document order" would trip the `document` rule, which is exactly how the
  // gap in this check was found.
  const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  for (const forbidden of [/\brequire\s*\(/, /\bwindow\b/, /\bdocument\b/, /\bmodule\b/]) {
    assert.equal(forbidden.test(code), false, `the region ${name} must not reference ${forbidden}`)
  }
  return body
}

test('the shipped bundle carries self-contained pure regions', () => {
  assert.ok(readRegion('client-core').length > 0)
  assert.ok(readRegion('dom-text-math').length > 0)
})

const core = new Function(
  `${readRegion('client-core')}\nreturn { hashText, collapseWhitespace, buildFingerprint, locateInBlock, assignLayers, chooseLocation, dedupeSegments }`,
)()

const math = new Function(
  `${readRegion('dom-text-math')}\nreturn { nodeAtOffset, offsetsForRange }`,
)()

test('collapseWhitespace collapses runs and keeps raw offsets addressable', () => {
  const raw = 'a  b\n\nc'
  const { text, map } = core.collapseWhitespace(raw)
  assert.equal(text, 'a b c')
  // 'a'=0, the run starts at 1, 'b'=3, the run starts at 4, 'c'=6
  assert.deepEqual(map, [0, 1, 3, 4, 6])
  for (const [index, rawIndex] of map.entries()) {
    if (text[index] === ' ') {
      // A collapsed space points at the start of the run it replaced, and that
      // raw character is whitespace of some kind — newline included.
      assert.match(raw[rawIndex], /\s/, `map[${index}] must point at whitespace`)
    } else {
      assert.equal(text[index], raw[rawIndex], `map[${index}] must point at its own character`)
    }
  }
})

test('hashText is stable and fixed width', () => {
  assert.equal(core.hashText('锚点'), core.hashText('锚点'))
  assert.notEqual(core.hashText('a b'), core.hashText('ab'))
  assert.match(core.hashText('anything'), /^[0-9a-f]{8}$/)
})

const block = '这个方案里，示例锚点依赖两个独立端点：源文本偏移与 DOM 指纹。'
const selectionStart = block.indexOf('示例锚点')
const selectionEnd = selectionStart + '示例锚点'.length

test('buildFingerprint takes quote and context from raw text', () => {
  const fingerprint = core.buildFingerprint({ blockText: block, start: selectionStart, end: selectionEnd })
  assert.equal(fingerprint.quote, '示例锚点')
  assert.equal(fingerprint.prefix, '这个方案里，')
  // The tail after the selection is shorter than the context window, so the
  // suffix is the remainder rather than a truncated 24 characters.
  assert.equal(fingerprint.suffix, block.slice(selectionEnd, selectionEnd + 24))
  assert.equal(fingerprint.occurrenceInBlock, 0)
  assert.match(fingerprint.blockHash, /^[0-9a-f]{8}$/)

  // A block long enough to need truncation does truncate.
  const long = '前'.repeat(40) + '目标' + '后'.repeat(40)
  const start = 40
  const wide = core.buildFingerprint({ blockText: long, start, end: start + 2, contextLength: 10 })
  assert.equal(wide.prefix.length, 10)
  assert.equal(wide.suffix.length, 10)
})

test('buildFingerprint refuses a selection outside the block', () => {
  assert.throws(() => core.buildFingerprint({ blockText: block, start: -1, end: 2 }), RangeError)
  assert.throws(() => core.buildFingerprint({ blockText: block, start: 5, end: 5 }), RangeError)
  assert.throws(() => core.buildFingerprint({ blockText: block, start: 0, end: block.length + 1 }), RangeError)
  assert.throws(() => core.buildFingerprint({ blockText: null, start: 0, end: 1 }), TypeError)
})

test('occurrenceInBlock counts later repeats, so lookups count back from the end', () => {
  // The offsets are derived from the quote, not written as `+ 5`: the literal length was
  // baked in once and only worked while the fixture phrase happened to be five characters.
  const quote = '示例锚点'
  const text = `${quote} 与 ${quote}`
  const first = text.indexOf(quote)
  const second = text.lastIndexOf(quote)
  assert.equal(core.buildFingerprint({ blockText: text, start: first, end: first + quote.length }).occurrenceInBlock, 1)
  assert.equal(core.buildFingerprint({ blockText: text, start: second, end: second + quote.length }).occurrenceInBlock, 0)
})

test('a fingerprint locates back to the same offsets', () => {
  const fingerprint = core.buildFingerprint({ blockText: block, start: selectionStart, end: selectionEnd })
  const located = core.locateInBlock({ blockText: block, quote: fingerprint.quote, occurrenceInBlock: fingerprint.occurrenceInBlock })
  assert.deepEqual(located, { start: selectionStart, end: selectionEnd })
  assert.equal(block.slice(located.start, located.end), '示例锚点')
})

test('locating survives the whitespace shifts a re-render can introduce', () => {
  const fingerprint = core.buildFingerprint({ blockText: block, start: selectionStart, end: selectionEnd })
  // Same content, re-wrapped and with a nested block boundary inside the context.
  const rerendered = block.replace('这个方案里，', '这个方案里，\n\n  ').replace('：', '：\n')
  const located = core.locateInBlock({ blockText: rerendered, quote: fingerprint.quote, occurrenceInBlock: 0 })
  assert.ok(located, 'the quote must still be found after re-wrapping')
  assert.equal(rerendered.slice(located.start, located.end), '示例锚点')
})

test('locating picks the right repeat, counting back from the newest', () => {
  const text = '示例锚点 与 示例锚点'
  const first = text.indexOf('示例锚点')
  const locatedFirst = core.locateInBlock({ blockText: text, quote: '示例锚点', occurrenceInBlock: 1 })
  assert.equal(locatedFirst.start, first)
  const locatedLast = core.locateInBlock({ blockText: text, quote: '示例锚点', occurrenceInBlock: 0 })
  assert.equal(locatedLast.start, text.lastIndexOf('示例锚点'))
})

test('locating reports absence instead of guessing near a match', () => {
  assert.equal(core.locateInBlock({ blockText: block, quote: '完全不存在的内容', occurrenceInBlock: 0 }), null)
  assert.equal(core.locateInBlock({ blockText: block, quote: '', occurrenceInBlock: 0 }), null)
})

test('assignLayers stacks overlapping underlines and leaves the rest at zero', () => {
  const disjoint = core.assignLayers([
    { id: 'a', start: 0, end: 5 },
    { id: 'b', start: 10, end: 15 },
  ])
  assert.deepEqual(disjoint.map((entry) => entry.layer), [0, 0])

  const nested = core.assignLayers([
    { id: 'outer', start: 0, end: 20 },
    { id: 'inner', start: 5, end: 10 },
  ])
  assert.deepEqual(nested.map((entry) => [entry.id, entry.layer]), [['outer', 0], ['inner', 1]])

  const partial = core.assignLayers([
    { id: 'a', start: 0, end: 10 },
    { id: 'b', start: 5, end: 15 },
    { id: 'c', start: 12, end: 20 },
  ])
  assert.deepEqual(partial.map((entry) => entry.layer), [0, 1, 1])

  const touching = core.assignLayers([
    { id: 'a', start: 0, end: 5 },
    { id: 'b', start: 5, end: 10 },
  ])
  assert.deepEqual(touching.map((entry) => entry.layer), [0, 0], 'abutting ranges do not overlap')
})

test('relocation refuses an ambiguous answer instead of picking the first', () => {
  const a = { element: 'A', offsets: { start: 0, end: 1 } }
  const b = { element: 'B', offsets: { start: 5, end: 6 } }

  assert.deepEqual(core.chooseLocation([a], []), a, 'one block-hash match wins')
  assert.equal(core.chooseLocation([a, b], []), null, 'two identical blocks are ambiguous: draw nothing')
  assert.deepEqual(core.chooseLocation([], [a]), a, 'the quote fallback is used when the hash found nothing')
  assert.equal(core.chooseLocation([], [a, b]), null, 'a quote in two blocks is ambiguous: draw nothing')
  assert.equal(core.chooseLocation([], []), null, 'no candidate means no underline')
  // The hash path is authoritative: a single hash match is preferred even when
  // the quote alone would have matched elsewhere.
  assert.deepEqual(core.chooseLocation([a], [b]), a)
  assert.equal(core.chooseLocation([a, b], [a]), null, 'a hash ambiguity is never resolved by the fallback')
})

test('identical underline segments collapse to one', () => {
  // A range spanning inline elements can report the same line twice; drawing it
  // twice is what made the underline read as a thick bar.
  const line = { annotationId: 'a1', left: 10, top: 20, width: 100, layer: 0 }
  const deduped = core.dedupeSegments([
    line,
    { ...line },
    { ...line, top: 21 },
    { ...line, width: 101 },
    { ...line, annotationId: 'a2' },
  ])
  assert.equal(deduped.length, 4, 'only the exact repeat is dropped')
  assert.deepEqual(deduped[0], line)

  // Different annotations on the same line are a genuine stack, not a repeat:
  // they must survive so the layering can separate them.
  assert.equal(core.dedupeSegments([line, { ...line, annotationId: 'a2' }]).length, 2)
  assert.deepEqual(core.dedupeSegments([]), [])
})

test('the two halves agree: a browser fingerprint resolves against markdown source', () => {
  // What the reader sees, and the immutable source it came from.
  const rendered = '这个方案里，示例锚点依赖两个独立端点。'
  const markdown = '这个方案里，**示例锚点**依赖两个独立端点。'

  const start = rendered.indexOf('示例锚点')
  const fingerprint = core.buildFingerprint({ blockText: rendered, start, end: start + '示例锚点'.length })

  const result = resolveAnchor({
    messages: [{ msgId: 'm1', text: markdown }],
    fingerprint: { quote: fingerprint.quote, prefix: fingerprint.prefix, suffix: fingerprint.suffix },
  })

  assert.equal(result.status, 'resolved', 'a quote that exists only on screen must still anchor')
  assert.equal(result.anchor.msgId, 'm1')
  const slice = markdown.slice(result.anchor.start, result.anchor.end)
  assert.equal(foldForMatch(slice), foldForMatch('示例锚点'))
})

// ── offset arithmetic over an element's text nodes ──────────────────────────

test('nodeAtOffset puts a boundary on the following node, and the end on the last', () => {
  assert.deepEqual(math.nodeAtOffset([3, 2], 0), { index: 0, local: 0 })
  assert.deepEqual(math.nodeAtOffset([3, 2], 2), { index: 0, local: 2 })
  assert.deepEqual(math.nodeAtOffset([3, 2], 3), { index: 1, local: 0 }, 'a boundary belongs to the next node')
  assert.deepEqual(math.nodeAtOffset([3, 2], 5), { index: 1, local: 2 }, 'the very end belongs to the last node')
  assert.deepEqual(math.nodeAtOffset([3], 3), { index: 0, local: 3 })
})

test('nodeAtOffset steps over empty text nodes', () => {
  assert.deepEqual(math.nodeAtOffset([0, 3], 0), { index: 1, local: 0 }, 'a leading empty node is skipped')
  assert.deepEqual(math.nodeAtOffset([3, 0], 3), { index: 1, local: 0 }, 'a trailing empty node still receives the end')
  assert.deepEqual(math.nodeAtOffset([], 0), { index: -1, local: 0 })
})

test('offsetsForRange refuses what cannot be addressed', () => {
  assert.equal(math.offsetsForRange([], 0, 1), null)
  assert.equal(math.offsetsForRange([0, 0], 0, 1), null)
  assert.equal(math.offsetsForRange([5], -1, 2), null)
  assert.equal(math.offsetsForRange([5], 2, 2), null)
  assert.equal(math.offsetsForRange([5], 3, 2), null)
  assert.equal(math.offsetsForRange([5], 0, 6), null)
})

test('every range over a multi-node text reconstructs exactly the right characters', () => {
  // The strongest available check on the fiddly part: a Range built from these
  // pairs must select precisely text.slice(start, end), for every range.
  const lengths = [3, 2, 4]
  const text = 'abcdefghi'
  assert.equal(lengths.reduce((sum, n) => sum + n, 0), text.length)

  const parts = []
  let cursor = 0
  for (const length of lengths) {
    parts.push(text.slice(cursor, cursor + length))
    cursor += length
  }

  const covered = (target) => {
    let out = ''
    for (let index = target.start.index; index <= target.end.index; index += 1) {
      const from = index === target.start.index ? target.start.local : 0
      const to = index === target.end.index ? target.end.local : parts[index].length
      out += parts[index].slice(from, to)
    }
    return out
  }

  for (let start = 0; start < text.length; start += 1) {
    for (let end = start + 1; end <= text.length; end += 1) {
      const target = math.offsetsForRange(lengths, start, end)
      assert.ok(target, `[${start}, ${end}) must be addressable`)
      assert.equal(covered(target), text.slice(start, end), `[${start}, ${end}) selected the wrong characters`)
    }
  }
})

test('the region no longer carries a hand-rolled offset accumulator', () => {
  // `lengthBeforeChild` used to sum child text lengths to place a boundary that
  // sat on an element rather than inside a text node. It only handled a boundary
  // whose container was the block itself, so a nested element produced a wrong
  // offset silently. `offsetWithin` now asks the browser with a probe Range, so
  // the hand-rolled accumulator is gone rather than merely unused.
  const body = readRegion('dom-text-math')
  assert.equal(body.includes('lengthBeforeChild'), false)
})
