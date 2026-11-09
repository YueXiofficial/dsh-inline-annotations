// Tests for the storage-domain declaration and record algebra.
//
// Run: node tests/domain-spec.test.mjs
//
// These exercise the REAL zod and the REAL storage-domain helpers, resolved the
// same way the host half resolves them. Using stand-ins here would leave the
// only interesting question unanswered — whether the records this plugin writes
// are records the facility can parse back on the next boot.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DOMAIN_NAME, DOMAIN_VERSION, SESSIONS_TABLE, TOMBSTONE_TTL_MS, createDomainSpec, describeRowProblems } from '../lib/domain-spec.mjs'
import { createHostLoader } from '../lib/resolve-package.mjs'

const loader = createHostLoader()

const zodRecord = loader.load('zod')
const storageDomain = loader.load('@deepseek-ai/dsh-storage-domain')
const storageHub = loader.load('@deepseek-ai/dsh-storage')

test('the host loader resolves shared packages through an explicit anchor', () => {
  assert.deepEqual(zodRecord.failures ?? [], [], `zod unresolved from every anchor: ${JSON.stringify(zodRecord.failures)}`)
  assert.ok(zodRecord.value, 'zod must resolve')
  assert.ok(zodRecord.resolved, 'the resolved path must be reported for diagnostics')
  assert.deepEqual(storageDomain.failures ?? [], [], `storage-domain unresolved: ${JSON.stringify(storageDomain.failures)}`)
  assert.equal(typeof storageDomain.value.defineDomain, 'function')
  assert.equal(typeof storageDomain.value.domainTable, 'function')
  assert.equal(typeof storageHub.value.UNIT_NAME_RE?.test, 'function', 'the hub must expose the unit-name rule')
})

const z = zodRecord.value.z ?? zodRecord.value
const { defineDomain, domainTable } = storageDomain.value
const { UNIT_NAME_RE } = storageHub.value

const domain = createDomainSpec({ z, defineDomain, domainTable })

test('the declared names satisfy the storage hub rule, so the domain loads', () => {
  assert.ok(UNIT_NAME_RE.test(DOMAIN_NAME), `domain name "${DOMAIN_NAME}" must match ${UNIT_NAME_RE}`)
  assert.ok(UNIT_NAME_RE.test(SESSIONS_TABLE), `table name "${SESSIONS_TABLE}" must match ${UNIT_NAME_RE}`)
  assert.equal(domain.spec.name, DOMAIN_NAME)
  assert.equal(domain.spec.version, DOMAIN_VERSION)
  assert.deepEqual(Object.keys(domain.spec.tables), [SESSIONS_TABLE])
  assert.ok(domain.spec.tables[SESSIONS_TABLE].valueSchema, 'the table must carry a value schema')
})

const anchor = (overrides = {}) => ({
  quote: '示例锚点',
  prefix: '依赖',
  suffix: '与两个坐标',
  blockHash: 'deadbeef',
  msgId: 'msg-1',
  start: 10,
  end: 25,
  occurrenceFromEnd: 0,
  resolution: 'resolved',
  ...overrides,
})

const round = (overrides = {}) => ({
  seq: 0,
  userText: '示例锚点',
  assistantText: '指…',
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  at: 1_700_000_000_000,
  ...overrides,
})

const annotation = (overrides = {}) => ({
  id: 'a1',
  anchor: anchor(),
  createdAt: 1_700_000_000_000,
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  seenRounds: 0,
  revokedAt: null,
  rounds: [round()],
  ...overrides,
})

const row = (overrides = {}) => ({
  session: { createdAt: 1_700_000_000_000, cwd: 'D:\\work' },
  annotations: [annotation()],
  ...overrides,
})

test('a well-formed row validates and survives the JSON medium unchanged', () => {
  const stored = domain.validateRow(row())
  assert.deepEqual(describeRowProblems(stored), [])
  // The medium is JSON. Anything that does not survive a round trip must never
  // be written, or the domain refuses to open on the next boot.
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored)
})

test('an empty session row is valid', () => {
  const empty = domain.emptyRow({ createdAt: 1 })
  assert.deepEqual(empty.annotations, [])
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), empty)
})

test('unknown fields are stripped rather than stored', () => {
  const stored = domain.validateRow(row({ sneaky: true }))
  assert.equal('sneaky' in stored, false)
})

test('cross-field rules are enforced before anything reaches the medium', () => {
  const cases = [
    ['duplicate annotation ids', row({ annotations: [annotation(), annotation()] }), /duplicate annotation id/],
    ['seenRounds beyond the round list', row({ annotations: [annotation({ seenRounds: 3 })] }), /beyond its 1 round/],
    ['round seq out of position', row({ annotations: [annotation({ rounds: [round({ seq: 7 })] })] }), /seq must equal its position/],
    ['inverted offset range', row({ annotations: [annotation({ anchor: anchor({ start: 30, end: 20 }) })] }), /empty or inverted range/],
    ['half an offset range', row({ annotations: [annotation({ anchor: anchor({ end: null }) })] }), /half an offset range/],
  ]
  for (const [label, candidate, expected] of cases) {
    assert.throws(() => domain.validateRow(candidate), expected, `expected ${label} to be refused`)
  }
})

test('shape violations are refused with the offending field named', () => {
  assert.throws(() => domain.validateRow(row({ session: { createdAt: -1 } })), /createdAt|too_small|invalid/i)
  assert.throws(() => domain.validateRow(row({ annotations: [annotation({ id: '' })] })), /id|too_small/i)
  assert.throws(() => domain.validateRow(row({ annotations: [annotation({ anchor: anchor({ quote: '' }) })] })), /quote|too_small/i)
  assert.throws(() => domain.validateRow(row({ annotations: [annotation({ anchor: anchor({ resolution: 'maybe' }) })] })), /resolution|invalid/i)
  assert.throws(() => domain.validateRow(row({ annotations: [annotation({ createdAt: 1.5 })] })), /createdAt|int/i)
})

test('null offsets are legal: a degraded anchor keeps its quote and context', () => {
  const degraded = row({ annotations: [annotation({ anchor: anchor({ start: null, end: null, msgId: null, resolution: 'degraded' }) })] })
  const stored = domain.validateRow(degraded)
  assert.equal(stored.annotations[0].anchor.start, null)
  assert.equal(stored.annotations[0].anchor.resolution, 'degraded')
})

test('upsertAnnotation replaces by id and never leaves a duplicate behind', () => {
  const first = domain.validateRow(row())
  const updated = domain.upsertAnnotation(first, annotation({ seenRounds: 1 }))
  assert.equal(updated.annotations.length, 1)
  assert.equal(updated.annotations[0].seenRounds, 1)

  const second = domain.upsertAnnotation(updated, annotation({ id: 'a2' }))
  assert.deepEqual(second.annotations.map((a) => a.id), ['a1', 'a2'])
})

test('appendRound assigns seq from the existing round count', () => {
  const first = domain.validateRow(row())
  const withSecond = domain.appendRound(first, 'a1', { ...round(), seq: 99, userText: '追问' })
  assert.deepEqual(withSecond.annotations[0].rounds.map((r) => r.seq), [0, 1])
  assert.equal(withSecond.annotations[0].rounds[1].userText, '追问')
  // Appending must not disturb the annotation's own progress marker.
  assert.equal(withSecond.annotations[0].seenRounds, 0)
})

test('appendRound to an unknown id is a no-op rather than a corruption', () => {
  const first = domain.validateRow(row())
  const after = domain.appendRound(first, 'nope', round())
  assert.deepEqual(after.annotations, first.annotations)
})

test('updateAnnotation clamps seenRounds and records revocation', () => {
  const first = domain.validateRow(row())
  const clamped = domain.updateAnnotation(first, 'a1', { seenRounds: 99 })
  assert.equal(clamped.annotations[0].seenRounds, 1)

  const revoked = domain.updateAnnotation(first, 'a1', { revokedAt: 1_700_000_000_001 })
  assert.equal(revoked.annotations[0].revokedAt, 1_700_000_000_001)
  assert.deepEqual(JSON.parse(JSON.stringify(revoked)), revoked)
})

test('transitions never mutate the row they were given', () => {
  const first = domain.validateRow(row())
  const frozen = JSON.parse(JSON.stringify(first))
  domain.appendRound(first, 'a1', round())
  domain.updateAnnotation(first, 'a1', { seenRounds: 1, revokedAt: 5 })
  domain.upsertAnnotation(first, annotation({ id: 'a9' }))
  assert.deepEqual(first, frozen, 'the source row must be left untouched')
})

// Batch 2 added `context` to the annotation. The field is optional, and that is
// the difference between an upgrade and an outage: `DomainFacility.open` parses
// every stored row with this schema, so a REQUIRED field would make every row
// written by batch 1 unparseable and take the whole domain down on the next boot.
test('a row written before `context` existed still loads', () => {
  const legacy = row()
  assert.equal('context' in legacy.annotations[0], false, 'the fixture must really lack the field')
  const stored = domain.validateRow(legacy)
  assert.equal('context' in stored.annotations[0], false, 'an absent optional field must stay absent, not become undefined-valued')
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored)
})

test('a row carrying `context` round-trips and keeps its paragraph verbatim', () => {
  const paragraph = '锚点是**源文本空间**的坐标，不是 DOM 坐标。\n\n第二段。'
  const stored = domain.validateRow(row({ annotations: [annotation({ context: paragraph })] }))
  assert.equal(stored.annotations[0].context, paragraph)
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored)
})

test('a context that is not a string is refused at write time, not at the next boot', () => {
  assert.throws(() => domain.validateRow(row({ annotations: [annotation({ context: 42 })] })))
})

test('newAnnotation mints an id from the span and the row it joins', () => {
  const base = domain.validateRow(row({ annotations: [] }))
  const first = domain.newAnnotation({ row: base, anchor: anchor(), context: 'p', createdAt: 1_700_000_000_000, provider: 'p', model: 'm' })
  assert.match(first.id, /^a-deadbeef-[0-9a-z]+-0$/)
  const grown = domain.upsertAnnotation(base, first)
  const second = domain.newAnnotation({ row: grown, anchor: anchor(), context: 'p', createdAt: 1_700_000_000_000, provider: 'p', model: 'm' })
  assert.notEqual(second.id, first.id, 'a second annotation in the same millisecond must still get its own id')
  assert.match(second.id, /-1$/)
})

test('an omitted context is left out of the record entirely', () => {
  const base = domain.validateRow(row({ annotations: [] }))
  const created = domain.newAnnotation({ row: base, anchor: anchor(), context: null, createdAt: 1, provider: null, model: null })
  assert.equal('context' in created, false)
})

test('appendRound with markSeen records the reader as having seen the new round', () => {
  const first = domain.validateRow(row())
  const after = domain.appendRound(first, 'a1', round({ userText: '追问' }), { markSeen: true })
  assert.equal(after.annotations[0].seenRounds, 2, 'the round just committed is never the unread one')
  // Default stays as it was: the reader is not always looking.
  const silent = domain.appendRound(first, 'a1', round({ userText: '追问' }))
  assert.equal(silent.annotations[0].seenRounds, 0)
})

test('seenRounds can never exceed the number of rounds after an append', () => {
  const first = domain.validateRow(row({ annotations: [annotation({ seenRounds: 1 })] }))
  const after = domain.appendRound(first, 'a1', round({ userText: '追问' }), { markSeen: true })
  assert.equal(after.annotations[0].seenRounds, after.annotations[0].rounds.length)
  assert.deepEqual(describeRowProblems(after), [])
})

// Tombstone retention. The window is the point: too eager and a reader loses a record
// they meant to keep, too lazy and the file never shrinks. Measured before it existed:
// 42 tombstones held 64% of the live store.
const TTL = TOMBSTONE_TTL_MS
const NOW = 1_700_000_000_000
const revoked = (revokedAt) => annotation({ revokedAt })

test('the retention window is the 24 hours that were asked for', () => {
  assert.equal(TTL, 24 * 60 * 60 * 1000)
})

test('a tombstone is kept until it expires and removed after', () => {
  const base = (revokedAt) => domain.validateRow(row({ annotations: [revoked(revokedAt)] }))

  const fresh = domain.purgeTombstones(base(NOW - TTL + 1), { now: NOW })
  assert.equal(fresh.annotations.length, 1, 'a tombstone inside the window stays')

  // Exactly at the boundary it goes. Stated once, here, so a refactor cannot quietly
  // flip the comparison from `<` to `<=`.
  const boundary = domain.purgeTombstones(base(NOW - TTL), { now: NOW })
  assert.equal(boundary.annotations.length, 0, 'exactly 24h old is expired')

  const old = domain.purgeTombstones(base(NOW - TTL * 3), { now: NOW })
  assert.equal(old.annotations.length, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(old)), old, 'the purged row still survives the JSON medium')
})

test('purging never touches a live annotation, however old it is', () => {
  const ancient = annotation({ createdAt: 1, revokedAt: null })
  const purged = domain.purgeTombstones(domain.validateRow(row({ annotations: [ancient] })), { now: NOW })
  assert.equal(purged.annotations.length, 1, 'only tombstones expire')
})

test('only the expired tombstones go, and nothing else about the row changes', () => {
  const live = annotation({ id: 'live', revokedAt: null, rounds: [round()] })
  const recent = annotation({ id: 'recent', revokedAt: NOW - 1000 })
  const ancient = annotation({ id: 'ancient', revokedAt: NOW - TTL - 1000 })
  const before = domain.validateRow(row({ annotations: [live, recent, ancient] }))

  const after = domain.purgeTombstones(before, { now: NOW })
  assert.deepEqual(after.annotations.map((entry) => entry.id), ['live', 'recent'], 'order is preserved')
  assert.deepEqual(after.session, before.session, 'the session fence is untouched')
  assert.deepEqual(after.annotations[0], live, 'a live annotation is copied through unchanged')
  assert.deepEqual(describeRowProblems(after), [])
})

test('a row with nothing to purge comes back as the same object', () => {
  // Identity matters: `store` validates whatever this returns, and a fresh object per
  // write would make an untouched row indistinguishable from a changed one.
  const clean = domain.validateRow(row({ annotations: [annotation({ revokedAt: null })] }))
  assert.equal(domain.purgeTombstones(clean, { now: NOW }), clean)
})

test('a tombstone stamped in the future survives a clock step backwards', () => {
  // Purging it would be deleting a record on the strength of a wrong clock.
  const skewed = domain.validateRow(row({ annotations: [revoked(NOW + 60_000)] }))
  assert.equal(domain.purgeTombstones(skewed, { now: NOW }).annotations.length, 1)
})

test('an empty session row purges to itself', () => {
  const empty = domain.emptyRow({ createdAt: 1 })
  assert.equal(domain.purgeTombstones(empty, { now: NOW }), empty)
})

// Usage on a round: optional, disjoint counts, and absent means absent.

test('a round written before usage existed still loads', () => {
  // Same load-path rule as `context`: the facility parses every stored row with this
  // schema on open, so a required field here would make every earlier round
  // unparseable and stop the domain from opening at all.
  const legacy = row()
  assert.equal('usage' in legacy.annotations[0].rounds[0], false, 'the fixture must really lack it')
  const stored = domain.validateRow(legacy)
  assert.equal('usage' in stored.annotations[0].rounds[0], false, 'an absent optional field stays absent')
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored)
})

test('a round carries its usage and survives the JSON medium', () => {
  const withUsage = row({ annotations: [annotation({ rounds: [round({ usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900, reasoningTokens: 120 } })] })] })
  const stored = domain.validateRow(withUsage)
  assert.deepEqual(stored.annotations[0].rounds[0].usage, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900, reasoningTokens: 120 })
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored)
})

test('usage counts must be non-negative integers', () => {
  const build = (usage) => () => domain.validateRow(row({ annotations: [annotation({ rounds: [round({ usage })] })] }))
  // Absent optional counts are legal; a count that is present must be a real count.
  assert.doesNotThrow(build({ inputTokens: 1, outputTokens: 2 }))
  assert.doesNotThrow(build({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }))
  assert.throws(build({ inputTokens: -1, outputTokens: 2 }), /inputTokens/)
  assert.throws(build({ inputTokens: 1.5, outputTokens: 2 }), /inputTokens/)
  assert.throws(build({ inputTokens: '12', outputTokens: 2 }), /inputTokens/)
  assert.throws(build({ outputTokens: 2 }), /inputTokens/)
  assert.throws(build({ inputTokens: 1 }), /outputTokens/)
})
