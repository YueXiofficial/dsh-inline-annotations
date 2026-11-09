// Unit tests for the anchor core.
//
// Run: node --test tests/
//
// The load-bearing assertion is `assertRoundTrip`: a resolved anchor must map
// back onto source text that folds to the same key as the quote the reader
// selected. That is the whole promise of the two-coordinate design, and it is
// checked against real source strings rather than against hand-computed numbers
// (which would only re-state the implementation).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { allIndicesOf, foldForMatch, hashText, markdownToKey, resolveAnchor } from '../lib/anchor-core.mjs'

/** The invariant: the anchored source slice folds to the selected quote. */
const assertRoundTrip = (messages, anchor, quote) => {
  const message = messages.find((m) => m.msgId === anchor.msgId)
  assert.ok(message, `anchor points at unknown message ${anchor.msgId}`)
  const slice = message.text.slice(anchor.start, anchor.end)
  assert.equal(foldForMatch(slice), foldForMatch(quote), `source slice ${JSON.stringify(slice)} does not fold to the quote`)
}

test('foldForMatch drops markdown punctuation and every whitespace character', () => {
  assert.equal(foldForMatch('示例_锚 点'), '示例锚点')
  assert.equal(foldForMatch('a*b*c `d` [e]'), 'abcde')
  assert.equal(foldForMatch('  多\n行\t文本  '), '多行文本')
  assert.equal(foldForMatch(''), '')
})

test('foldForMatch keeps parentheses: they are visible in prose', () => {
  // Link *destinations* are dropped structurally by markdownToKey, so round
  // brackets never need to be stripped by character class. Round brackets in
  // ordinary prose are on screen and must survive, or a selection containing
  // them would stop matching the source it came from.
  assert.equal(foldForMatch('(see above)'), '(seeabove)')
  assert.equal(foldForMatch('（注：仅此一处）'), '（注：仅此一处）')
  assert.equal(markdownToKey('见[文档](https://x.y/z)一节').key, '见文档一节')
})

test('markdownToKey removes constructs that render as nothing', () => {
  const source = [
    '## 标题',
    '',
    '- 第一项',
    '- 第二项',
    '',
    '参见[文档](https://x.y/z)与 `msgId`。',
    '',
    '| a | b |',
    '| --- | --- |',
    '| c | d |',
    '',
    '```js',
    'const x = 1',
    '```',
    '',
    '> 引用',
    '',
    '---',
    '',
    '结尾',
  ].join('\n')

  assert.equal(
    markdownToKey(source).key,
    '标题第一项第二项参见文档与msgId。abcdconstx=1引用结尾',
  )
})

test('markdownToKey drops ordered-list markers, setext underlines and images', () => {
  const source = ['1. 甲', '2. 乙', '', '标题', '===', '', '![图注](img.png)之后'].join('\n')
  assert.equal(markdownToKey(source).key, '甲乙标题之后')
})

test('markdownToKey keeps every source offset addressable', () => {
  const source = 'a**b**c'
  const { key, map } = markdownToKey(source)
  assert.equal(key, 'abc')
  assert.deepEqual(map, [0, 3, 6])
})

test('a quote that exists only on screen still anchors onto the source', () => {
  const messages = [
    {
      msgId: 'm1',
      text: '这个方案里，**示例锚点**依赖两个独立端点：源文本偏移与 DOM 指纹。\n\n具体来说，`msgId` 加上字符区间构成身份。',
    },
  ]

  // Neither of these strings occurs verbatim in the source.
  for (const quote of ['示例锚点', 'msgId 加上字符区间']) {
    const result = resolveAnchor({ messages, fingerprint: { quote } })
    assert.equal(result.status, 'resolved', `expected ${quote} to resolve, got ${result.status}`)
    assert.equal(result.anchor.msgId, 'm1')
    assertRoundTrip(messages, result.anchor, quote)
  }
})

test('link labels anchor, link destinations do not', () => {
  const messages = [{ msgId: 'm1', text: '详见[锚点设计](https://example.com/a/b)一节。' }]
  const result = resolveAnchor({ messages, fingerprint: { quote: '锚点设计' } })
  assert.equal(result.status, 'resolved')
  assertRoundTrip(messages, result.anchor, '锚点设计')

  const hidden = resolveAnchor({ messages, fingerprint: { quote: 'example.com' } })
  assert.equal(hidden.status, 'notfound', 'a link destination renders as nothing and must not anchor')
})

test('context disambiguates a phrase that occurs in two messages', () => {
  const messages = [
    { msgId: 'm1', text: '第一段里说到示例锚点时，强调的是源文本坐标。' },
    { msgId: 'm2', text: '第二段里说到示例锚点时，强调的是 DOM 坐标。' },
  ]

  const first = resolveAnchor({
    messages,
    fingerprint: { quote: '示例锚点', prefix: '第一段里说到', suffix: '时，强调的是源文本' },
  })
  assert.equal(first.status, 'resolved')
  assert.equal(first.anchor.msgId, 'm1')
  assertRoundTrip(messages, first.anchor, '示例锚点')

  const second = resolveAnchor({
    messages,
    fingerprint: { quote: '示例锚点', prefix: '第二段里说到', suffix: '时，强调的是' },
  })
  assert.equal(second.status, 'resolved')
  assert.equal(second.anchor.msgId, 'm2')
})

test('identical context in two places is reported ambiguous, never guessed', () => {
  const messages = [
    { msgId: 'm1', text: '完全相同的上下文里，示例锚点这个词出现了。' },
    { msgId: 'm2', text: '完全相同的上下文里，示例锚点这个词出现了。' },
  ]
  const result = resolveAnchor({
    messages,
    fingerprint: { quote: '示例锚点', prefix: '完全相同的上下文里，', suffix: '这个词出现了' },
  })
  assert.equal(result.status, 'ambiguous')
  assert.equal(result.anchor, undefined)
})

test('higher-scoring context wins when contexts differ in strength', () => {
  const messages = [
    { msgId: 'm1', text: '甲。示例锚点这个词的上下文只对上一半。' },
    { msgId: 'm2', text: '乙。这里的示例锚点这个词的上下文完全吻合。' },
  ]
  const result = resolveAnchor({
    messages,
    fingerprint: { quote: '示例锚点', prefix: '这里的', suffix: '这个词的上下文完全吻合' },
  })
  assert.equal(result.status, 'resolved')
  assert.equal(result.anchor.msgId, 'm2')
})

test('a single occurrence with disagreeing context degrades instead of failing', () => {
  const messages = [{ msgId: 'm1', text: '整条消息里只有一次示例锚点。' }]
  const result = resolveAnchor({
    messages,
    fingerprint: { quote: '示例锚点', prefix: '完全不相干的前文内容', suffix: '也完全不相干' },
  })
  assert.equal(result.status, 'degraded')
  assert.equal(result.anchor.msgId, 'm1')
  assertRoundTrip(messages, result.anchor, '示例锚点')
})

test('occurrenceFromEnd breaks a positional tie, counting back from the newest', () => {
  const messages = [
    { msgId: 'm1', text: '示例锚点。' },
    { msgId: 'm2', text: '示例锚点。' },
  ]
  const fingerprint = { quote: '示例锚点', prefix: '不相干', suffix: '不相干' }

  const newest = resolveAnchor({ messages, fingerprint: { ...fingerprint, occurrenceFromEnd: 0 } })
  assert.equal(newest.status, 'degraded')
  assert.equal(newest.anchor.msgId, 'm2', 'index 0 from the end must be the newest occurrence')

  const older = resolveAnchor({ messages, fingerprint: { ...fingerprint, occurrenceFromEnd: 1 } })
  assert.equal(older.anchor.msgId, 'm1')

  const outOfRange = resolveAnchor({ messages, fingerprint })
  assert.equal(outOfRange.status, 'ambiguous', 'without a usable index, refuse rather than guess')
})

test('unresolvable input is reported as notfound, not thrown', () => {
  const messages = [{ msgId: 'm1', text: '与查询无关的内容。' }]
  assert.equal(resolveAnchor({ messages, fingerprint: { quote: '不存在的词' } }).status, 'notfound')
  assert.equal(resolveAnchor({ messages, fingerprint: { quote: '' } }).status, 'notfound')
  assert.equal(resolveAnchor({ messages: [], fingerprint: { quote: '任意' } }).status, 'notfound')
})

test('allIndicesOf finds overlapping-free ascending occurrences', () => {
  assert.deepEqual(allIndicesOf('ababab', 'ab'), [0, 2, 4])
  assert.deepEqual(allIndicesOf('abc', 'z'), [])
  assert.deepEqual(allIndicesOf('abc', ''), [])
})

test('hashText is stable, distinct and fixed-width', () => {
  assert.equal(hashText('锚点'), hashText('锚点'))
  assert.notEqual(hashText('锚点'), hashText('锚点 '))
  assert.match(hashText('anything'), /^[0-9a-f]{8}$/)
})
