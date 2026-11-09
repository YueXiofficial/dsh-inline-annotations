// Tests for prompt assembly.
//
// Run: node tests/prompt.test.mjs
//
// The load-bearing assertion is the prefix one. The settled design keeps the
// anchored paragraph in the first user message so that each round is a strict
// extension of the last, which is what lets the provider reuse its cached prefix.
// A refactor that re-sent the paragraph, or reordered the turns, would still look
// right on screen and quietly cost money on every round — so it is checked here.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  CONTEXT_LABEL,
  CONTEXT_LIMIT,
  QUESTION_LABEL,
  SYSTEM_PROMPT,
  buildTurns,
  clampContext,
  isPrefixOf,
} from '../lib/prompt.mjs'

const context = '这个方案里，示例锚点依赖两个独立端点：源文本偏移与 DOM 指纹。'

test('the system prompt is the settled text, with its constraints intact', () => {
  assert.match(SYSTEM_PROMPT, /不要无原则附和/, 'the anti-sycophancy rule is deliberate')
  assert.match(SYSTEM_PROMPT, /100–400 字/, 'the length contract is deliberate')
  assert.match(SYSTEM_PROMPT, /不要重复上一轮已经讲过的内容/, 'the multi-turn discipline is deliberate')
  assert.match(SYSTEM_PROMPT, /不要把【上下文】每轮重述一遍/)
  // The one-shot wording of the earlier draft must be gone: it would make the
  // model refuse to clarify anything in a conversation.
  assert.doesNotMatch(SYSTEM_PROMPT, /一次性查询/)
  assert.doesNotMatch(SYSTEM_PROMPT, /不要反问/)
})

test('the prompt forbids inventing code details it cannot see', () => {
  // Added after the first live run, with the evidence still in the transcript:
  // asked about a paragraph describing this probe's use of `buildFingerprint`,
  // the model wrote `buildFingerprint(navigator, canvas, webgl)` returning
  // `{ nav, canvas, webgl }` — a confident, wholly invented signature for a
  // real function whose actual shape is `{ blockText, start, end, contextLength }`
  // in and `{ quote, prefix, suffix, blockHash, occurrenceInBlock }` out.
  //
  // Rule 9 does not cover that: the paragraph WAS sufficient to discuss the idea,
  // just not to know the code. A fabricated signature is worse than no example,
  // because the reader is in a coding session and will trust it.
  assert.match(SYSTEM_PROMPT, /代码、仓库和其他文件你都看不到/)
  assert.match(SYSTEM_PROMPT, /不要凭印象写出具体的函数签名、字段名或返回结构/)
  assert.match(SYSTEM_PROMPT, /要么不写，要么明确说明是推测/)
})

test('the first turn carries the paragraph and the question', () => {
  const turns = buildTurns({ context, question: '示例锚点' })
  assert.equal(turns.length, 2)
  assert.equal(turns[0].role, 'system')
  assert.equal(turns[0].text, SYSTEM_PROMPT)
  assert.equal(turns[1].role, 'user')
  assert.ok(turns[1].text.includes(CONTEXT_LABEL))
  assert.ok(turns[1].text.includes(context))
  assert.ok(turns[1].text.includes(QUESTION_LABEL))
  assert.ok(turns[1].text.endsWith('示例锚点'))
})

test('later turns append, and the paragraph is not repeated', () => {
  const history = [{ userText: '示例锚点', assistantText: '它指的是……' }]
  const turns = buildTurns({ context, history, question: '那 DOM 指纹呢？' })

  assert.deepEqual(turns.map((turn) => turn.role), ['system', 'user', 'assistant', 'user'])
  assert.ok(turns[1].text.includes(context), 'the paragraph stays in the first user turn')
  assert.ok(!turns[3].text.includes(context), 'a later turn must not re-send it')
  assert.equal(turns[3].text, '那 DOM 指纹呢？')
  assert.equal(turns[2].text, '它指的是……')
})

test('round N extends round N-1 without changing an earlier turn', () => {
  // The property the whole prefix-cache decision rests on.
  const round1 = buildTurns({ context, history: [], question: '第一问' })
  const round2 = buildTurns({ context, history: [{ userText: '第一问', assistantText: '第一答' }], question: '第二问' })
  const round3 = buildTurns({
    context,
    history: [{ userText: '第一问', assistantText: '第一答' }, { userText: '第二问', assistantText: '第二答' }],
    question: '第三问',
  })

  assert.equal(isPrefixOf(round1, round2), true, 'round 2 must extend round 1')
  assert.equal(isPrefixOf(round2, round3), true, 'round 3 must extend round 2')
  assert.equal(isPrefixOf(round3, round1), false, 'the extension is one-directional')
  // Round 2's list without its last turn is exactly round 1 plus the answer.
  assert.deepEqual(round2.slice(0, round1.length), round1)
})

test('the attached paragraph is capped at the boundary that costs tokens', () => {
  assert.equal(clampContext('短文本').length, 3)
  const long = 'x'.repeat(CONTEXT_LIMIT + 500)
  assert.equal(clampContext(long).length, CONTEXT_LIMIT)
  assert.equal(clampContext('', 10), '')
  assert.equal(clampContext(undefined), '', 'a missing paragraph is empty, not a crash')
  assert.equal(clampContext(null), '')

  const turns = buildTurns({ context: long, question: 'q' })
  assert.equal(turns[1].text.includes('x'.repeat(CONTEXT_LIMIT)), true)
  assert.equal(turns[1].text.includes('x'.repeat(CONTEXT_LIMIT + 1)), false)
})

test('an empty paragraph still produces a well-formed request', () => {
  const turns = buildTurns({ context: '', question: '只有问题' })
  assert.equal(turns.length, 2)
  assert.ok(turns[1].text.includes(CONTEXT_LABEL))
  assert.ok(turns[1].text.endsWith('只有问题'))
})

test('isPrefixOf compares roles as well as text', () => {
  const a = [{ role: 'system', text: 'x' }]
  assert.equal(isPrefixOf(a, [{ role: 'system', text: 'x' }, { role: 'user', text: 'y' }]), true)
  assert.equal(isPrefixOf(a, [{ role: 'user', text: 'x' }]), false)
  assert.equal(isPrefixOf([], []), true)
  assert.equal(isPrefixOf(a, []), false)
})
