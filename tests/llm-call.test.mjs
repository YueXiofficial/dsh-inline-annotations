// Tests for the popup's model call: route resolution, request assembly, finish.
//
// Run: node tests/llm-call.test.mjs
//
// The message constructors used here are the harness's own, resolved the same
// way the host half resolves them. That is the point: whether a `Message` this
// plugin builds is a `Message` the harness accepts is not a question a stand-in
// can answer, and getting it wrong throws inside a live request.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { MAX_ANSWER_TOKENS, PLUGIN_ID, createLlmCall, readFinish, readUsage, resolveRoute } from '../lib/llm-call.mjs'
import { buildTurns } from '../lib/prompt.mjs'
import { createHostLoader } from '../lib/resolve-package.mjs'

const loader = createHostLoader()
const llmRecord = loader.load('@deepseek-ai/dsh-llm')

test('the harness llm package resolves, so the real message constructors are available', () => {
  assert.deepEqual(llmRecord.failures ?? [], [], `dsh-llm unresolved: ${JSON.stringify(llmRecord.failures)}`)
  assert.equal(typeof llmRecord.value.createUserMessage, 'function')
  assert.equal(typeof llmRecord.value.createAssistantMessage, 'function')
})

const { createUserMessage, createAssistantMessage } = llmRecord.value
const call = createLlmCall({ createUserMessage, createAssistantMessage })

test('the session route wins, and reasoningEffort rides along only when it exists', () => {
  const header = { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high', maxTokens: 99999, stop: ['X'] } }
  const fallback = { provider: 'other', model: 'other-model' }

  const route = resolveRoute({ header, fallback })
  assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' })
})

test('a blank session falls back to the deployment default', () => {
  const route = resolveRoute({ header: undefined, fallback: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } })
  assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
  assert.equal('reasoningEffort' in route, false, 'an absent effort must not become an undefined field')
})

test('no route at all is reported as null rather than guessed', () => {
  assert.equal(resolveRoute({}), null)
  assert.equal(resolveRoute({ header: { config: { provider: '', model: 'm' } } }), null)
  assert.equal(resolveRoute({ header: { config: { provider: 'p' } }, fallback: null }), null)
  // A malformed header must not shadow a usable fallback.
  assert.deepEqual(resolveRoute({ header: { config: {} }, fallback: { provider: 'p', model: 'm' } }), { provider: 'p', model: 'm' })
})

test('the system turn becomes the system slot, not a message', () => {
  const turns = buildTurns({ context: '锚点段落', history: [], question: '这是什么' })
  const options = call.buildOptions({ turns, route: { provider: 'p', model: 'm' }, sessionId: 'session-1' })

  assert.equal(options.system, turns[0].text)
  assert.equal(options.messages.length, 1, 'the system prompt must not also be a message')
  assert.equal(options.messages[0].role, 'user')
  assert.equal(options.messages[0].content[0].type, 'text')
  assert.match(options.messages[0].content[0].text, /【上下文】\n锚点段落/)
})

test('a multi-round conversation produces real user/assistant messages in order', () => {
  const history = [{ userText: '第一问', assistantText: '第一答' }]
  const turns = buildTurns({ context: '段落', history, question: '第二问' })
  const options = call.buildOptions({ turns, route: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, sessionId: 'session-1' })

  assert.deepEqual(options.messages.map((message) => message.role), ['user', 'assistant', 'user'])
  assert.equal(options.messages[1].content[0].text, '第一答')
  assert.equal(options.messages[2].content[0].text, '第二问', 'only the new question rides in the last turn, not the paragraph again')
})

test('the harness mints an identity for every message and freezes it', () => {
  const turns = buildTurns({ context: '段落', history: [{ userText: 'a', assistantText: 'b' }], question: 'q' })
  const options = call.buildOptions({ turns, route: { provider: 'p', model: 'm' }, sessionId: 'session-1' })

  const ids = options.messages.map((message) => message.id)
  assert.equal(new Set(ids).size, ids.length, 'each message needs its own identity')
  for (const message of options.messages) {
    assert.equal(typeof message.id, 'string')
    assert.ok(message.id.length > 0)
    assert.ok(Object.isFrozen(message), 'published messages are frozen by the harness')
  }
})

test('an assistant turn carries the real provenance the harness requires', () => {
  const turns = buildTurns({ context: '段落', history: [{ userText: 'a', assistantText: 'b' }], question: 'q' })
  const options = call.buildOptions({ turns, route: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, sessionId: 'session-1' })

  const assistant = options.messages.find((message) => message.role === 'assistant')
  assert.deepEqual(assistant.source, { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' })
  // A user turn uses the merge-extensible plugin source kind, which is how the
  // harness records content a plugin contributed.
  assert.deepEqual(options.messages[0].source, { kind: 'plugin', plugin: PLUGIN_ID })
})

test('the request carries no `purpose`, because that union is closed', () => {
  const turns = buildTurns({ context: '段落', history: [], question: 'q' })
  const options = call.buildOptions({ turns, route: { provider: 'p', model: 'm' }, sessionId: 'session-1' })
  // `GenerateOptions.purpose` accepts only 'compaction' | 'session-title'. An
  // auxiliary call that is neither must leave it unset.
  assert.equal('purpose' in options, false)
})

test('the round is bounded by this plugin output cap, not the session one', () => {
  const turns = buildTurns({ context: '段落', history: [], question: 'q' })
  const options = call.buildOptions({
    turns,
    route: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    sessionId: 'session-1',
    maxTokens: undefined,
  })
  assert.equal(options.maxTokens, MAX_ANSWER_TOKENS)
  assert.equal(options.maxTokens, 2000, 'the cap is the per-round cost ceiling')
})

test('a missing route is refused before any call is made', () => {
  const turns = buildTurns({ context: '段落', history: [], question: 'q' })
  assert.throws(() => call.buildOptions({ turns, route: null, sessionId: 'session-1' }), (error) => {
    assert.equal(error.code, 'NO_ROUTE')
    return true
  })
})

test('the abort signal reaches the request, which is what cancels a live call', () => {
  const turns = buildTurns({ context: '段落', history: [], question: 'q' })
  const controller = new AbortController()
  const options = call.buildOptions({ turns, route: { provider: 'p', model: 'm' }, sessionId: 'session-1', signal: controller.signal })
  assert.equal(options.signal, controller.signal)
  assert.equal(options.sessionId, 'session-1')
})

test('every finish reason maps to an outcome the registry can act on', () => {
  assert.deepEqual(readFinish({ kind: 'stop' }), { ok: true, truncated: false })
  assert.deepEqual(readFinish({ kind: 'max-tokens' }), { ok: true, truncated: true })

  const aborted = readFinish({ kind: 'aborted' })
  assert.equal(aborted.ok, false)
  assert.equal(aborted.aborted, true, 'an abort must be distinguishable from a failure')

  const errored = readFinish({ kind: 'error', failure: { message: 'quota exceeded', code: 'QUOTA_EXCEEDED' } })
  assert.deepEqual(errored, { ok: false, aborted: false, message: 'quota exceeded' })

  const tooled = readFinish({ kind: 'tool-calls' })
  assert.equal(tooled.ok, false)
  assert.match(tooled.message, /tool/)

  // A stream that stops without saying why is not a finished answer.
  assert.match(readFinish(undefined).message, /finish reason/)
  assert.match(readFinish({ kind: 'something-new' }).message, /something-new/)
})

test('an error finish without a message still produces a usable failure', () => {
  const outcome = readFinish({ kind: 'error' })
  assert.equal(outcome.ok, false)
  assert.equal(typeof outcome.message, 'string')
  assert.ok(outcome.message.length > 0)
})

// Usage: disjoint counts, and "not reported" must never become zero.

test('usage keeps the reported counts apart rather than summing them', () => {
  const usage = readUsage({ inputTokens: 1234, outputTokens: 456, cacheReadTokens: 890, reasoningTokens: 210 })
  assert.deepEqual(usage, { inputTokens: 1234, outputTokens: 456, cacheReadTokens: 890, reasoningTokens: 210 })
  // The provider already subtracted the cached share out of `inputTokens`, so the
  // prompt really was 1234 + 890. Showing them apart is the point: the cache line is
  // what proves the prefix is actually being reused.
  assert.equal(usage.inputTokens + usage.cacheReadTokens, 2124)
})

test('an optional count that was not reported is absent, not zero', () => {
  const minimal = readUsage({ inputTokens: 10, outputTokens: 2 })
  assert.deepEqual(minimal, { inputTokens: 10, outputTokens: 2 })
  assert.equal('cacheReadTokens' in minimal, false, 'absent and zero are different answers')

  const zeroed = readUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 })
  assert.equal(zeroed.cacheReadTokens, 0, 'a reported zero is kept: a first round genuinely reuses nothing')
})

test('a usage chunk that cannot be read yields nothing rather than a fake', () => {
  for (const raw of [null, undefined, 'usage', 42, [], {}, { inputTokens: 10 }, { outputTokens: 2 }]) {
    assert.equal(readUsage(raw), null, JSON.stringify(raw))
  }
  // Malformed optional counts are dropped while a readable pair survives.
  assert.deepEqual(readUsage({ inputTokens: 5, outputTokens: 1, cacheReadTokens: -3, reasoningTokens: 1.5 }), { inputTokens: 5, outputTokens: 1 })
  assert.equal(readUsage({ inputTokens: -1, outputTokens: 1 }), null)
  assert.deepEqual(JSON.parse(JSON.stringify(readUsage({ inputTokens: 1, outputTokens: 2 }))), { inputTokens: 1, outputTokens: 2 },
    'the counts must survive the JSON medium, because they are stored with the round')
})
