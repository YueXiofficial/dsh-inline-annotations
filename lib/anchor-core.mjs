// Anchor core — the pure half of the anchor solution.
//
// Two coordinate spaces have to be reconciled, and keeping them separate is what
// makes the whole feature survive:
//
//   * source space  — offsets into the immutable `assistant/message` text block.
//                     Stable by contract: history is append-only and the human
//                     transcript never projects replacements, so this text is
//                     never rewritten.
//   * DOM space     — the visible text the reader actually selected, which is
//                     NOT the same string: markdown markers, link targets, list
//                     bullets and table pipes are consumed by the renderer.
//
// A character offset measured in the DOM is meaningless in the source (the
// string "锚点稳定性依赖 msgId" can exist on screen while the source reads
// "**锚点**稳定性依赖 \`msgId\`"). So offsets are computed HERE, in source
// space, by normalizing the source and recording where every surviving
// character came from.
//
// The matching key is deliberately aggressive: markdown punctuation is dropped
// and ALL whitespace is removed. The same function is applied to the selection
// the browser reports, so any rule that is imperfect is imperfect on both sides
// symmetrically, instead of silently shifting one of them.
//
// This module is host-only, and deliberately so: the browser side never needs
// it. The browser compares the stored raw quote against DOM text, and both of
// those are already visible text in the same space — only the *host* has to
// bridge markdown source into visible text, which is exactly what the folding
// below does. Keeping the bridge on one side is what stops the two
// implementations from drifting apart.

/** Characters dropped wherever they appear: markdown syntax with no visible glyph. */
const STRIPPED_CHARS = new Set('`*_~[]{}#><|\\^!')

/** Extensions that mark a flush-left fenced code block. */
const FENCE = /^\s*(?:```|~~~)/

/** Horizontal rule, or a setext heading underline: rendered as nothing. */
const RULE_LINE = /^\s*(?:-{2,}|\*{2,}|_{2,}|={2,})\s*$/

/** Table alignment row: rendered as nothing. */
const TABLE_SEPARATOR = /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/

/** Bullet or ordered-list marker plus its following space: glyph comes from CSS. */
const LIST_MARKER = /^(\s*)(?:[-*+]|\d+[.)])\s+/

/** How much surrounding context is required before we call a match contextual. */
export const MIN_CONTEXT = 8

/** Default context length requested from the browser when building a fingerprint. */
export const CONTEXT_LENGTH = 24

/**
 * Fold text into the matching key: drop markdown punctuation, drop all
 * whitespace. Applied to BOTH the normalized source and the browser-reported
 * selection, so the two are always compared in the same terms.
 *
 * @param text - raw text from either side.
 * @returns the folded key.
 */
export function foldForMatch(text) {
  let out = ''
  for (const char of text) {
    if (STRIPPED_CHARS.has(char)) continue
    if (/\s/.test(char)) continue
    out += char
  }
  return out
}

/**
 * Normalize one markdown source string into a matching key plus an offset map.
 *
 * The map is the point of this function: `map[i]` is the source index of the
 * `i`-th character of `key`, so a match found in key space converts back to
 * exact source offsets.
 *
 * @param source - the message's raw markdown text block.
 * @returns `{ key, map }`.
 */
export function markdownToKey(source) {
  const key = []
  const map = []

  const emit = (char, sourceIndex) => {
    if (STRIPPED_CHARS.has(char)) return
    if (/\s/.test(char)) return
    key.push(char)
    map.push(sourceIndex)
  }

  let i = 0
  let inFence = false

  while (i < source.length) {
    const newline = source.indexOf('\n', i)
    const lineEnd = newline === -1 ? source.length : newline
    const line = source.slice(i, lineEnd)

    if (FENCE.test(line)) {
      // The fence line itself renders as nothing; its content lines do render.
      inFence = !inFence
      i = newline === -1 ? source.length : newline + 1
      continue
    }

    if (!inFence && (RULE_LINE.test(line) || TABLE_SEPARATOR.test(line))) {
      i = newline === -1 ? source.length : newline + 1
      continue
    }

    let contentStart = i
    if (!inFence) {
      const marker = LIST_MARKER.exec(line)
      if (marker !== null) contentStart = i + marker[0].length
    }

    for (let j = contentStart; j < lineEnd; j += 1) {
      const char = source[j]

      // Images render as an element with no text content; drop the construct.
      if (char === '!' && source[j + 1] === '[') {
        const close = matchBracket(source, j + 1)
        if (close !== -1) {
          j = skipDestination(source, close) - 1
          continue
        }
      }

      // Links render their label only; the destination is invisible.
      if (char === '[') {
        const close = matchBracket(source, j)
        if (close !== -1) {
          for (let k = j + 1; k < close; k += 1) emit(source[k], k)
          j = skipDestination(source, close) - 1
          continue
        }
      }

      // Autolinks show the URL; HTML tags show nothing.
      if (char === '<') {
        const close = source.indexOf('>', j + 1)
        if (close !== -1) {
          const inner = source.slice(j + 1, close)
          if (/[:@]/.test(inner) && !/\s/.test(inner)) {
            for (let k = j + 1; k < close; k += 1) emit(source[k], k)
          }
          j = close
          continue
        }
      }

      emit(char, j)
    }

    i = newline === -1 ? source.length : newline + 1
  }

  return { key: key.join(''), map }
}

/**
 * Index of the `]` matching the `[` at `open`, or -1.
 *
 * @param source - the text being scanned.
 * @param open - index of the opening bracket.
 * @returns the matching index, or -1 when unbalanced.
 */
function matchBracket(source, open) {
  let depth = 1
  for (let i = open + 1; i < source.length; i += 1) {
    if (source[i] === '\\') {
      i += 1
      continue
    }
    if (source[i] === '[') depth += 1
    else if (source[i] === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * End index (exclusive) just past a link destination that may follow `close`.
 *
 * @param source - the text being scanned.
 * @param close - index of the `]` that ends a label.
 * @returns index just past the destination, or `close + 1` when there is none.
 */
function skipDestination(source, close) {
  const next = source[close + 1]
  if (next === '(') {
    let depth = 0
    for (let i = close + 1; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1
      else if (source[i] === ')') {
        depth -= 1
        if (depth === 0) return i + 1
      }
    }
    return source.length
  }
  if (next === '[') {
    const end = matchBracket(source, close + 1)
    if (end !== -1) return end + 1
  }
  return close + 1
}

/**
 * Every occurrence of `needle` in `haystack`.
 *
 * @param haystack - folded text to search.
 * @param needle - folded text to find.
 * @returns ascending start indices.
 */
export function allIndicesOf(haystack, needle) {
  const found = []
  if (needle === '') return found
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return found
    found.push(at)
    from = at + 1
  }
}

/**
 * How many chars of `wanted` are present immediately before `at`, matching
 * right-to-left. Used to score how well a candidate agrees with the captured
 * context, rather than to accept or reject it outright.
 *
 * @param haystack - folded text containing the candidate.
 * @param at - candidate start index.
 * @param wanted - folded preceding context.
 * @returns number of matching characters.
 */
function matchPrefix(haystack, at, wanted) {
  let matched = 0
  const limit = Math.min(wanted.length, at)
  while (matched < limit && haystack[at - 1 - matched] === wanted[wanted.length - 1 - matched]) matched += 1
  return matched
}

/**
 * How many chars of `wanted` follow immediately after `at`, left-to-right.
 *
 * @param haystack - folded text containing the candidate.
 * @param at - index just past the candidate.
 * @param wanted - folded following context.
 * @returns number of matching characters.
 */
function matchSuffix(haystack, at, wanted) {
  let matched = 0
  const limit = Math.min(wanted.length, haystack.length - at)
  while (matched < limit && haystack[at + matched] === wanted[matched]) matched += 1
  return matched
}

/**
 * Resolve a browser fingerprint against a session's assistant messages.
 *
 * @param options - resolution input.
 * @param options.messages - assistant text blocks in transcript order, each `{ msgId, text }`.
 * @param options.fingerprint - `{ quote, prefix?, suffix?, occurrenceFromEnd? }`, all raw (unfolded).
 * @returns a resolution result; see `status` below.
 *
 * Statuses:
 *   - `resolved`   — one candidate, context agreed, source offsets known.
 *   - `degraded`   — one candidate found, but context did not agree (or was
 *                    absent), so the anchor is accepted with lower confidence.
 *   - `ambiguous`  — several candidates and no defensible tiebreak. Nothing is
 *                    drawn rather than drawn in the wrong place.
 *   - `notfound`   — the quote does not occur in any message.
 */
export function resolveAnchor({ messages, fingerprint }) {
  const quote = foldForMatch(fingerprint.quote ?? '')
  const prefix = foldForMatch(fingerprint.prefix ?? '')
  const suffix = foldForMatch(fingerprint.suffix ?? '')

  if (quote === '') return { status: 'notfound', reason: 'empty quote' }

  const candidates = []
  for (const message of messages) {
    const { key, map } = markdownToKey(message.text)
    if (key === '') continue
    for (const at of allIndicesOf(key, quote)) {
      const end = at + quote.length
      const before = prefix === '' ? 0 : matchPrefix(key, at, prefix)
      const after = suffix === '' ? 0 : matchSuffix(key, end, suffix)
      const contextual = before >= Math.min(MIN_CONTEXT, prefix.length) && after >= Math.min(MIN_CONTEXT, suffix.length)
      candidates.push({
        msgId: message.msgId,
        keyStart: at,
        keyEnd: end,
        before,
        after,
        contextual,
        sourceStart: map[at],
        sourceEnd: map[end - 1] + 1,
      })
    }
  }

  if (candidates.length === 0) return { status: 'notfound', reason: 'quote not present in any message' }

  const describe = (candidate) => ({
    msgId: candidate.msgId,
    start: candidate.sourceStart,
    end: candidate.sourceEnd,
    quote,
    contextMatched: { before: candidate.before, after: candidate.after },
  })

  const contextual = candidates.filter((candidate) => candidate.contextual)
  if (contextual.length === 1) return { status: 'resolved', anchor: describe(contextual[0]), candidates: candidates.length }

  if (contextual.length === 0) {
    // No candidate agrees with the captured context. A single candidate is still
    // the right answer far more often than not — the reader may simply have
    // selected across a construct whose rendering we do not fold identically —
    // so accept it, but say so.
    if (candidates.length === 1) {
      return { status: 'degraded', reason: 'context did not agree, single occurrence', anchor: describe(candidates[0]) }
    }
    // Otherwise fall back to a positional tiebreak, which is stable under
    // history being prepended (older pages load above) but not under a later
    // reply happening to contain the same phrase.
    const fromEnd = fingerprint.occurrenceFromEnd
    if (typeof fromEnd === 'number' && fromEnd >= 0 && fromEnd < candidates.length) {
      const picked = candidates[candidates.length - 1 - fromEnd]
      return { status: 'degraded', reason: 'context did not agree, resolved by position from transcript end', anchor: describe(picked) }
    }
    return { status: 'ambiguous', reason: `${candidates.length} occurrences, none contextual`, candidates: candidates.length }
  }

  // Several candidates agreed with the context; prefer the best-scoring one when
  // it is strictly best, otherwise refuse rather than guess.
  const ranked = [...contextual].sort((a, b) => (b.before + b.after) - (a.before + a.after))
  const best = ranked[0]
  const runnerUp = ranked[1]
  if (best.before + best.after > runnerUp.before + runnerUp.after) {
    return { status: 'degraded', reason: 'several contextual matches, best score won', anchor: describe(best), candidates: candidates.length }
  }
  return { status: 'ambiguous', reason: `${contextual.length} equally contextual occurrences`, candidates: candidates.length }
}

/**
 * FNV-1a (32-bit) as 8 hex chars. Used for the block fingerprint and for
 * diagnostics only — never as a security primitive.
 *
 * @param text - the text to hash.
 * @returns a stable short hash.
 */
export function hashText(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
