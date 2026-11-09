// Tests for the plugin's HTTP fence and wire envelope.
//
// Run: node tests/local-rpc.test.mjs
//
// This route is a write surface on the host, so the fence is the one piece of
// this plugin that must not be improvised. It is tested against the cases the
// harness's own `/api` fence is designed for: a missing or unparsable Host, a
// non-loopback Host, a cross-site request, and a mismatched Origin — plus the
// content-type rule that stops a cross-site "simple" POST from reaching a
// side-effectful method.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  MAX_BODY_BYTES,
  RPC_PATH,
  declaresJson,
  isLoopbackHostname,
  isTrustedLocalRequest,
  readEnvelope,
  readJsonBody,
  sendJson,
  statusForRefusal,
} from '../lib/local-rpc.mjs'

const trusted = (extra = {}) => ({ host: '127.0.0.1:3080', ...extra })

test('the route path is namespaced so it cannot collide with a harness route', () => {
  assert.equal(RPC_PATH, '/inline-annotations/rpc')
  assert.ok(RPC_PATH.startsWith('/inline-annotations/'), 'a collision throws at registration, so the prefix matters')
})

test('loopback names are recognised, everything else is not', () => {
  for (const name of ['127.0.0.1', '::1', 'localhost']) assert.equal(isLoopbackHostname(name), true, name)
  for (const name of ['0.0.0.0', '192.168.1.10', 'example.com', '127.0.0.1.evil.com', '']) {
    assert.equal(isLoopbackHostname(name), false, name)
  }
})

test('a plain same-origin request from the page is accepted', () => {
  assert.deepEqual(isTrustedLocalRequest(trusted()), { ok: true })
  assert.deepEqual(isTrustedLocalRequest(trusted({ origin: 'http://127.0.0.1:3080' })), { ok: true })
  assert.deepEqual(isTrustedLocalRequest(trusted({ 'sec-fetch-site': 'same-origin' })), { ok: true })
  // localhost and 127.0.0.1 are distinct authorities, so an origin naming the
  // other one is a mismatch — the harness's fence compares hosts exactly.
  assert.deepEqual(isTrustedLocalRequest({ host: 'localhost:3080', origin: 'http://localhost:3080' }), { ok: true })
})

test('the fence refuses what it cannot vouch for', () => {
  assert.deepEqual(isTrustedLocalRequest({}), { ok: false, reason: 'no-host' })
  assert.deepEqual(isTrustedLocalRequest({ host: '' }), { ok: false, reason: 'no-host' })
  assert.deepEqual(isTrustedLocalRequest({ host: 'not a host' }), { ok: false, reason: 'unparsable-host' })
  assert.deepEqual(isTrustedLocalRequest({ host: '192.168.1.10:3080' }), { ok: false, reason: 'not-loopback' })
  assert.deepEqual(isTrustedLocalRequest({ host: 'evil.example:3080' }), { ok: false, reason: 'not-loopback' })
  assert.deepEqual(isTrustedLocalRequest(trusted({ 'sec-fetch-site': 'cross-site' })), { ok: false, reason: 'cross-site' })
  assert.deepEqual(isTrustedLocalRequest(trusted({ origin: 'http://evil.example' })), { ok: false, reason: 'origin-mismatch' })
  assert.deepEqual(isTrustedLocalRequest(trusted({ origin: 'http://127.0.0.1:9999' })), { ok: false, reason: 'origin-mismatch' })
  assert.deepEqual(isTrustedLocalRequest(trusted({ origin: 'not a url' })), { ok: false, reason: 'unparsable-origin' })
})

test('a lookalike hostname is not mistaken for loopback', () => {
  // The classic bypass: a name that merely starts with a loopback literal.
  assert.deepEqual(isTrustedLocalRequest({ host: '127.0.0.1.evil.example:3080' }), { ok: false, reason: 'not-loopback' })
  assert.deepEqual(isTrustedLocalRequest({ host: 'localhost.evil.example:3080' }), { ok: false, reason: 'not-loopback' })
})

test('writes must declare JSON, which is what makes a cross-site POST preflight', () => {
  assert.equal(declaresJson({ 'content-type': 'application/json' }), true)
  assert.equal(declaresJson({ 'content-type': 'application/json; charset=utf-8' }), true)
  assert.equal(declaresJson({ 'content-type': 'Application/JSON' }), true)
  for (const value of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/json-ish', undefined]) {
    assert.equal(declaresJson({ 'content-type': value }), false, String(value))
  }
})

/** A fake node:http request over fixed chunks. */
const bodyOf = (...chunks) => ({
  async *[Symbol.asyncIterator]() {
    for (const chunk of chunks) yield Buffer.from(chunk)
  },
})

test('a JSON body is read and parsed', async () => {
  const result = await readJsonBody(bodyOf('{"method":"list",', '"payload":{"sessionId":"s"}}'))
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { method: 'list', payload: { sessionId: 's' } })
})

test('a body is refused rather than buffered when it is oversize, empty or malformed', async () => {
  const oversize = await readJsonBody(bodyOf('x'.repeat(MAX_BODY_BYTES + 1)))
  assert.deepEqual(oversize, { ok: false, reason: 'too-large' })

  assert.deepEqual(await readJsonBody(bodyOf()), { ok: false, reason: 'empty' })
  assert.deepEqual(await readJsonBody(bodyOf('{not json')), { ok: false, reason: 'malformed-json' })
})

test('the envelope requires a method and an object payload', () => {
  assert.deepEqual(readEnvelope({ method: 'list', payload: { a: 1 } }), { ok: true, method: 'list', payload: { a: 1 } })
  assert.deepEqual(readEnvelope({ method: 'ping' }), { ok: true, method: 'ping', payload: {} }, 'a payload is optional')

  assert.deepEqual(readEnvelope(null), { ok: false, reason: 'malformed-envelope' })
  assert.deepEqual(readEnvelope([]), { ok: false, reason: 'malformed-envelope' })
  assert.deepEqual(readEnvelope({}), { ok: false, reason: 'malformed-envelope' })
  assert.deepEqual(readEnvelope({ method: '' }), { ok: false, reason: 'malformed-envelope' })
  assert.deepEqual(readEnvelope({ method: 7 }), { ok: false, reason: 'malformed-envelope' })
  assert.deepEqual(readEnvelope({ method: 'list', payload: [] }), { ok: false, reason: 'malformed-payload' })
  assert.deepEqual(readEnvelope({ method: 'list', payload: null }), { ok: false, reason: 'malformed-payload' })
})

test('responses are typed, sized and uncacheable', () => {
  const written = []
  const response = {
    writeHead: (status, headers) => written.push({ status, headers }),
    end: (body) => written.push({ body }),
  }
  sendJson(response, 200, { ok: true })

  assert.equal(written[0].status, 200)
  assert.match(written[0].headers['content-type'], /application\/json/)
  assert.equal(written[0].headers['content-length'], String(Buffer.byteLength('{"ok":true}')))
  assert.equal(written[0].headers['cache-control'], 'no-store')
  assert.equal(written[0].headers['access-control-allow-origin'], undefined, 'no CORS header: a cross-origin page must not read this')
  assert.equal(written[1].body.toString('utf8'), '{"ok":true}')
})

test('refusal statuses distinguish an oversize body from a bad request', () => {
  assert.equal(statusForRefusal('too-large'), 413)
  assert.equal(statusForRefusal('malformed-json'), 400)
  assert.equal(statusForRefusal('no-host'), 400)
})
