// The plugin's own HTTP RPC surface.
//
// Why this exists instead of the harness's Typert Remote services: those cannot
// reach a browser from an out-of-tree plugin. `dsh-api-gateway`'s client face
// mounts only *strict generated* contributions — "only strict generated
// contributions can mount on the Client face", and a descriptor "without strict
// generated codecs" fails before its method becomes callable — while
// `dsh-api-remotes` fixes its capability set by build-time value imports inside
// the harness repository. A generated `/remote` artifact for this package cannot
// be produced without that repository, so `ctx.remote.inlineAnnotations` would
// never exist in the page.
//
// `ctx.webServer.register(route)` is the seam that does work for a plugin: it is
// how the harness registers `/api` (dsh-client-connection), `/plugins`
// (dsh-client-modules) and the HMR stream. This module supplies the two pieces of
// that route that must not be improvised — the trust fence and the wire envelope.
//
// The fence below is not invented. It mirrors `isTrustedApiRequest` from
// dsh-client-connection, which guards every `/api` call, with one deliberate
// tightening: that function also accepts deployment-configured `trustedHosts`,
// and this plugin serves loopback only, because nothing about annotations needs
// LAN access. The rule that a JSON content type is required on writes likewise
// mirrors `/api`'s 415 refusal, which exists so a cross-site "simple" request —
// the kind a browser sends without a CORS preflight — can never execute a
// side-effectful method blind.

/** Path this plugin owns. Unique by construction: a duplicate throws at registration. */
export const RPC_PATH = '/inline-annotations/rpc'

/** Body cap for one RPC request. Far above any legitimate payload, far below a memory risk. */
export const MAX_BODY_BYTES = 262144

/** Media type every write must declare. */
export const REQUIRED_CONTENT_TYPE = 'application/json'

/**
 * Whether a hostname names this machine.
 *
 * @param hostname - a WHATWG-parsed hostname.
 * @returns true for loopback names and literals.
 */
export function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost'
}

/**
 * Decide whether one request may reach the plugin's business logic.
 *
 * @param headers - the request's header map, lower-cased keys.
 * @returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function isTrustedLocalRequest(headers) {
  const host = headers?.host
  if (typeof host !== 'string' || host === '') return { ok: false, reason: 'no-host' }

  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return { ok: false, reason: 'unparsable-host' }
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return { ok: false, reason: 'not-loopback' }

  // Sent by browsers on every request; a cross-site value is unambiguous.
  if (headers['sec-fetch-site'] === 'cross-site') return { ok: false, reason: 'cross-site' }

  const origin = headers.origin
  if (origin === undefined || origin === '') return { ok: true }
  try {
    return new URL(origin).host === hostUrl.host ? { ok: true } : { ok: false, reason: 'origin-mismatch' }
  } catch {
    return { ok: false, reason: 'unparsable-origin' }
  }
}

/**
 * Whether a request declares the JSON media type the fence requires.
 *
 * @param headers - the request's header map.
 * @returns true when the content type is JSON, ignoring parameters like charset.
 */
export function declaresJson(headers) {
  const value = headers?.['content-type']
  if (typeof value !== 'string') return false
  return value.split(';')[0].trim().toLowerCase() === REQUIRED_CONTENT_TYPE
}

/**
 * Read and parse one JSON request body, refusing anything oversized.
 *
 * @param request - an async iterable of Buffers (a node:http request).
 * @param maxBytes - the cap.
 * @returns `{ ok: true, value }` or `{ ok: false, reason }`.
 */
export async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of request) {
      size += chunk.length
      if (size > maxBytes) return { ok: false, reason: 'too-large' }
      chunks.push(chunk)
    }
  } catch {
    return { ok: false, reason: 'read-failed' }
  }
  if (size === 0) return { ok: false, reason: 'empty' }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { ok: false, reason: 'malformed-json' }
  }
}

/**
 * Build the request envelope this surface accepts.
 *
 * @param value - the parsed body.
 * @returns `{ ok: true, method, payload }` or `{ ok: false, reason }`.
 */
export function readEnvelope(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'malformed-envelope' }
  if (typeof value.method !== 'string' || value.method === '') return { ok: false, reason: 'malformed-envelope' }
  const payload = value.payload === undefined ? {} : value.payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: 'malformed-payload' }
  return { ok: true, method: value.method, payload }
}

/**
 * Write one JSON response.
 *
 * No CORS header is sent, deliberately: without one a browser refuses to hand a
 * cross-origin response to the page that asked, which is the second half of the
 * fence — the first being that a cross-origin JSON POST needs a preflight this
 * server never approves.
 *
 * @param response - a node:http response.
 * @param status - the HTTP status.
 * @param value - the JSON-serializable body.
 */
export function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * The status an envelope-level refusal maps to.
 *
 * @param reason - a refusal reason from this module.
 * @returns the HTTP status.
 */
export function statusForRefusal(reason) {
  switch (reason) {
    case 'too-large':
      return 413
    case 'read-failed':
      return 400
    default:
      return 400
  }
}
