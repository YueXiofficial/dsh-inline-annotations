// Turning the URL `dsh web` prints into an authenticated request.
//
// DSH 0.2 put the GUI and every plugin asset behind a signed session cookie. An
// unauthenticated `GET /` now answers `401 dsh web authentication required`, and
// `/plugins/<id>/client.js` answers `404` rather than naming a file the caller may not
// have. Both are the server working correctly, and both used to look exactly like "the
// plugin stopped being served" to every probe in this directory.
//
// The cookie is minted by redeeming the launch token the printed URL carries as
// `?token=…`: `GET /?token=…` answers `303` with a `set-cookie` and a redirect back to
// `/`, which is what a browser does on its first visit. So the supported way for a
// script to authenticate is to open the same URL once and keep the cookie.
//
// Deliberately NOT implemented here: minting that cookie ourselves. The signing secret
// belongs to the running process, lives in a credential record, and changes when it
// restarts; a local copy of the encoding would work today and rot silently. Redeeming
// the token needs nothing but the URL the reader already has open in their browser.
//
// Every helper degrades honestly: with no token they report `tokenPresent: false` and
// let the caller say "this is gated, not broken" instead of guessing.

/**
 * The launch token carried by a URL, or null.
 *
 * @param value - any URL string, including one without a query.
 * @returns the token, or null when absent or unparsable.
 */
export function tokenOf(value) {
  try {
    return new URL(value).searchParams.get('token')
  } catch (error) {
    return null
  }
}

/**
 * The origin of a URL, without its query or path.
 *
 * Scripts need both halves and must keep them apart: the page is opened WITH the token,
 * while RPC calls go to `${origin}/<path>` and would break if a query were appended.
 *
 * @param value - any URL string.
 * @returns the `scheme://host:port` prefix, or the input when it cannot be parsed.
 */
export function originOf(value) {
  try {
    return new URL(value).origin
  } catch (error) {
    return value
  }
}

/**
 * Redeem a launch token for a session cookie.
 *
 * @param value - the URL `dsh web` printed.
 * @param timeoutMs - how long to wait for the redemption round trip.
 * @returns `{ tokenPresent, cookie, status }`; `cookie` is null when there was no token
 *   or the redemption was refused (a stale token from a previous process looks like this).
 */
export async function redeem(value, timeoutMs = 8000) {
  const token = tokenOf(value)
  if (token === null || token === '') return { tokenPresent: false, cookie: null, status: null }
  const target = new URL('/', originOf(value))
  target.searchParams.set('token', token)
  const response = await fetch(target, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  })
  // `getSetCookie` is the standard accessor; the single-value form is the fallback.
  const header = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter((item) => item !== null && item !== undefined)
  // Only the `name=value` pair travels back: attributes are for the browser's jar.
  const cookie = header.length > 0 ? String(header[0]).split(';')[0] : null
  return { tokenPresent: true, cookie, status: response.status }
}

/**
 * Fetch the GUI's index with whatever authentication the URL allows.
 *
 * @param value - the URL `dsh web` printed, or a bare origin.
 * @param timeoutMs - how long to wait for each request.
 * @returns `{ response, url, tokenPresent, cookie }` so the caller can tell "no token was
 *   supplied" from "a token was supplied and refused" — different advice for the reader.
 */
export async function fetchGui(value, timeoutMs = 8000) {
  const { tokenPresent, cookie } = await redeem(value, timeoutMs)
  const url = `${originOf(value)}/`
  const response = await fetch(url, {
    headers: cookie === null ? {} : { cookie },
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { response, url, tokenPresent, cookie }
}

/** One sentence every script can print when the GUI refuses an unauthenticated read. */
export const AUTH_HINT = 'open the URL `dsh web` printed (it carries ?token=…) and pass that URL here'
