// Tests for the wire contract and its dispatch allowlist.
//
// Run: node tests/rpc-methods.test.mjs
//
// The method name arrives from the network, so `isDispatchableMethod` is the one
// place a name turns into a call. Both halves of its check matter: the contract
// allowlist keeps prototype names out, and `Object.hasOwn` keeps a lookup from
// walking the prototype chain even if the allowlist were ever loosened.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createHostLoader } from '../lib/resolve-package.mjs'
import { RPC_METHODS, createRpcMethods, isDispatchableMethod } from '../lib/rpc-methods.mjs'

const z = createHostLoader().load('zod').value.z
const { requests } = createRpcMethods({ z })

const fingerprint = { quote: '锚点', prefix: '依赖', suffix: '与坐标', blockHash: 'abc', occurrenceFromEnd: 0 }
const anchor = {
  quote: '锚点',
  prefix: '依赖',
  suffix: '与坐标',
  blockHash: 'abc',
  msgId: 'm1',
  start: 4,
  end: 6,
  occurrenceFromEnd: 0,
  resolution: 'resolved',
}

test('the contract names every endpoint exactly once', () => {
  assert.deepEqual([...RPC_METHODS], ['ping', 'list', 'resolve', 'create', 'revoke', 'markSeen', 'ask', 'poll', 'abort'])
  assert.equal(new Set(RPC_METHODS).size, RPC_METHODS.length)
  assert.deepEqual(Object.keys(requests).sort(), [...RPC_METHODS].sort(), 'a validator must exist for every endpoint')
})

test('validators accept the intended payloads', () => {
  assert.doesNotThrow(() => requests.ping.parse({ sessionId: 's', at: 1 }))
  assert.doesNotThrow(() => requests.ping.parse({ sessionId: null, at: 1 }))
  assert.doesNotThrow(() => requests.list.parse({ sessionId: 's' }))
  assert.doesNotThrow(() => requests.resolve.parse({ sessionId: 's', fingerprint }))
  assert.doesNotThrow(() => requests.create.parse({ sessionId: 's', anchor, provider: null, model: 'm', createdAt: 1 }))
  assert.doesNotThrow(() => requests.revoke.parse({ sessionId: 's', id: 'a1', revokedAt: 2 }))
  assert.doesNotThrow(() => requests.markSeen.parse({ sessionId: 's', id: 'a1', seenRounds: 0 }))
})

test('validators refuse the shapes that would corrupt a row', () => {
  assert.throws(() => requests.list.parse({}), /sessionId/)
  assert.throws(() => requests.list.parse({ sessionId: '' }), /sessionId/)
  assert.throws(() => requests.resolve.parse({ sessionId: 's', fingerprint: { quote: '' } }), /quote/)
  assert.throws(() => requests.create.parse({ sessionId: 's', anchor: { quote: 'q' }, provider: null, model: null, createdAt: 1 }), /anchor|prefix|blockHash/)
  assert.throws(() => requests.create.parse({ sessionId: 's', anchor: { ...anchor, resolution: 'maybe' }, provider: null, model: null, createdAt: 1 }), /resolution/)
  assert.throws(() => requests.markSeen.parse({ sessionId: 's', id: 'a', seenRounds: -1 }), /seenRounds/)
  assert.throws(() => requests.revoke.parse({ sessionId: 's', id: 'a', revokedAt: 1.5 }), /revokedAt|int/)
})

test('unknown fields are stripped rather than carried into a record', () => {
  const parsed = requests.create.parse({ sessionId: 's', anchor, provider: null, model: null, createdAt: 1, sneaky: 'x' })
  assert.equal('sneaky' in parsed, false)
  // Nested objects are stripped too, which is what keeps a browser from padding
  // a stored anchor with fields the domain schema would later reject on load.
  const nested = requests.create.parse({
    sessionId: 's',
    anchor: { ...anchor, extra: 'y' },
    provider: null,
    model: null,
    createdAt: 1,
  })
  assert.equal('extra' in nested.anchor, false)
})

test('only contract methods present on the handler table are dispatchable', () => {
  const handlers = {
    ping: () => {},
    list: () => {},
    resolve: () => {},
    create: () => {},
    revoke: () => {},
    markSeen: () => {},
    ask: () => {},
    poll: () => {},
    abort: () => {},
  }
  for (const method of RPC_METHODS) assert.equal(isDispatchableMethod(handlers, method), true, method)
})

test('prototype and unknown names never reach a handler', () => {
  const handlers = { list: () => {} }
  for (const name of ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf', 'nope', '', 'LIST', 'list ']) {
    assert.equal(isDispatchableMethod(handlers, name), false, JSON.stringify(name))
  }
  assert.equal(isDispatchableMethod(handlers, undefined), false)
  assert.equal(isDispatchableMethod(handlers, 7), false)
  assert.equal(isDispatchableMethod(null, 'list'), false)
  assert.equal(isDispatchableMethod({}, 'list'), false, 'a contract method absent from the table is not dispatchable')
  assert.equal(isDispatchableMethod({ list: 'not a function' }, 'list'), false)
})

test('a handler table that inherits a contract method is still refused', () => {
  // `Object.hasOwn` is what makes this safe: an inherited `list` must not be
  // dispatchable, because the table decides what the surface exposes.
  const inherited = Object.create({ list: () => 'from the prototype' })
  assert.equal(isDispatchableMethod(inherited, 'list'), false)
})

// Batch 2: the popup's own conversation.

test('every batch-2 endpoint is dispatchable once the handler table has it', () => {
  const handlers = { ask: () => {}, poll: () => {}, abort: () => {} }
  for (const method of ['ask', 'poll', 'abort']) assert.equal(isDispatchableMethod(handlers, method), true, method)
})

test('ask accepts a question about a stored annotation, a fresh span, or both', () => {
  const base = { sessionId: 's', question: '这是什么', at: 1, context: '段落' }
  assert.doesNotThrow(() => requests.ask.parse({ ...base, id: 'a1', anchor: null }))
  assert.doesNotThrow(() => requests.ask.parse({ ...base, id: null, anchor }))
  assert.doesNotThrow(() => requests.ask.parse({ ...base, id: 'a1', anchor }), 'sending both is redundant, not wrong')
  assert.doesNotThrow(() => requests.ask.parse({ ...base, id: null, anchor: null }), 'the handler refuses neither-present, not the schema')
  assert.doesNotThrow(() => requests.ask.parse({ ...base, id: 'a1', anchor: null, context: null }))
  assert.doesNotThrow(() => requests.ask.parse({ sessionId: 's', id: 'a1', anchor: null, question: 'q', at: 1 }), 'context is optional')
  // Saying nothing at all is structurally fine; which way it is wrong is a
  // sentence the handler can write better than a schema path can.
  assert.doesNotThrow(() => requests.ask.parse({ sessionId: 's', question: 'q', at: 1 }))
})

test('ask refuses an empty question rather than paying for an answer to nothing', () => {
  const base = { sessionId: 's', id: 'a1', anchor: null, context: '段落', at: 1 }
  assert.throws(() => requests.ask.parse({ ...base, question: '' }), /question/)
  assert.throws(() => requests.ask.parse({ ...base, question: '   \n\t ' }), /question/)
  assert.throws(() => requests.ask.parse({ ...base }), /question/)
})

test('ask refuses an unusable id at the boundary and leaves the anchor quality to the handler', () => {
  assert.throws(() => requests.ask.parse({ sessionId: 's', id: '', anchor: null, question: 'q', at: 1 }), /id/)
  assert.throws(() => requests.ask.parse({ sessionId: 's', id: 'a1', anchor: null, question: 'q', at: -1 }), /at/)
  // `anchorRef` describes an anchor, so all four resolutions are structurally
  // valid; which of them may be stored is `STORABLE_RESOLUTIONS`, enforced by the
  // handler where the refusal can say which resolution it was.
  const ambiguous = requests.ask.parse({ sessionId: 's', id: null, anchor: { ...anchor, resolution: 'ambiguous' }, question: 'q', at: 1 })
  assert.equal(ambiguous.anchor.resolution, 'ambiguous', 'the handler is what refuses this, and it needs to see it')
  assert.throws(() => requests.ask.parse({ sessionId: 's', id: null, anchor: { ...anchor, resolution: 'maybe' }, question: 'q', at: 1 }), /resolution/)
})

test('poll and abort require a job id', () => {
  assert.doesNotThrow(() => requests.poll.parse({ sessionId: 's', jobId: 'g1' }))
  assert.throws(() => requests.poll.parse({ sessionId: 's' }), /jobId/)
  assert.throws(() => requests.poll.parse({ sessionId: 's', jobId: '' }), /jobId/)

  assert.doesNotThrow(() => requests.abort.parse({ sessionId: 's', jobId: 'g1' }))
  assert.throws(() => requests.abort.parse({ sessionId: 's', jobId: '' }), /jobId/)
})

test('batch-2 payloads are stripped the same way, so nothing extra reaches storage', () => {
  const parsed = requests.ask.parse({ sessionId: 's', id: 'a1', anchor: null, context: 'p', question: 'q', at: 1, sneaky: 'x' })
  assert.equal('sneaky' in parsed, false)
  const created = requests.create.parse({ sessionId: 's', anchor, context: '段落', provider: null, model: null, createdAt: 1 })
  assert.equal(created.context, '段落')
})
