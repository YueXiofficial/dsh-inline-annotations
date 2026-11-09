// Reading assistant text out of session messages.
//
// The anchor's `msgId` and offsets must mean exactly one thing, so the rule that
// turns a message into "the text an offset refers to" lives here alone. If the
// read path and the annotation path ever built that string differently, every
// stored offset would silently refer to the wrong characters.
//
// Shape comes from the harness, read rather than assumed:
//   * `assistant/message` events wrap `{ data: { message } }`, and
//     `deriveEventMessage` returns that message unchanged;
//   * a Message is `{ id, role, content, source }` with
//     `source = { kind: 'model', provider, model }` for assistant messages;
//   * content blocks are `text` | `reasoning` | `tool-call` | `tool-result`,
//     and only `text` blocks carry `text`.
//
// Messages with no text at all are skipped rather than producing an empty
// string: an empty-content assistant event exists only to host a max-tokens
// step's usage, and anchoring into it is meaningless.

/** Separator used when one message contributes several text blocks. */
export const TEXT_BLOCK_SEPARATOR = '\n\n'

/**
 * The text an anchor's offsets refer to, for one message.
 *
 * @param message - a message-shaped value.
 * @returns the joined text, or null when the message contributes none.
 */
export function assistantTextOf(message) {
  if (message === null || typeof message !== 'object') return null
  if (message.role !== 'assistant') return null
  if (!Array.isArray(message.content)) return null

  const parts = []
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text') continue
    if (typeof block.text !== 'string') continue
    parts.push(block.text)
  }
  if (parts.length === 0) return null

  const text = parts.join(TEXT_BLOCK_SEPARATOR)
  return text.trim() === '' ? null : text
}

/**
 * Project a session's messages into the resolvable form the anchor core takes.
 *
 * Order is preserved, because a positional tiebreak counts occurrences from the
 * end of the transcript and that ordering must match what the reader sees.
 *
 * @param messages - the messages from `Session.deriveMessages()`.
 * @returns `{ msgId, text, provider, model }[]`, assistant messages only.
 */
export function resolvableMessages(messages) {
  const out = []
  for (const message of messages ?? []) {
    const text = assistantTextOf(message)
    if (text === null) continue
    const msgId = message.id
    if (typeof msgId !== 'string' || msgId === '') continue
    out.push({
      msgId,
      text,
      provider: typeof message.source?.provider === 'string' ? message.source.provider : null,
      model: typeof message.source?.model === 'string' ? message.source.model : null,
    })
  }
  return out
}
