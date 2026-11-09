// Prompt assembly for the anchored side thread.
//
// The settled design puts the anchored paragraph in the FIRST user message and
// never repeats it. That is not cosmetic: it makes every later request a strict
// extension of the previous one, so the provider's cached prefix stays reusable
// across rounds. Splitting the paragraph differently, or re-sending it each turn,
// would quietly throw that away — hence `buildTurns` is pure and unit-tested, and
// `tests/prompt.test.mjs` asserts that the prefix of round N is identical to the
// prefix of round N-1.

/** The settled system prompt, verbatim. */
export const SYSTEM_PROMPT = `你正在协助用户就地理解他正在阅读的内容。

用户给你两段材料：【上下文】是他正在读的 AI 回答中的原文，【要询问的内容】是他从中选中的词句，
可能已被他改写成一个具体问题。

这是一段围绕【上下文】展开的连续讨论，后续轮次会携带前面的对话。

1. 直接开始。不要复述问题，不要寒暄，不要说"好的""让我来解释"。
2. 第一轮讲清三件事：它是什么 / 它在这里为什么重要 / 它与容易混淆的概念有什么区别。
   合适时给一个具体例子；涉及代码或公式时用 Markdown 代码块与行内代码保留原样。
3. 如果【要询问的内容】本身是一个明确问题，优先直接回答那个问题。
4. 单轮篇幅以讲清为准，通常 100–400 字；确实需要更长时不要为了简短而失真。
5. 用户追问时，只补充新增的部分，不要重复上一轮已经讲过的内容。
6. 不要把【上下文】每轮重述一遍。
7. 如果用户的追问确实有歧义，可以问一句澄清，但最多一句。
8. 如果用户指出你错了，先独立判断对错：确实错了就明确承认并给出修正；不认同就说明理由。不要无原则附和。
9. 如果【上下文】不足以确定确切含义，按最可能的含义解释，并明确标出你不确定的地方。
10. 你能看到的只有【上下文】那一段话本身：代码、仓库和其他文件你都看不到。
    所以不要凭印象写出具体的函数签名、字段名或返回结构；这类细节要么不写，要么明确说明是推测。
11. 不要提及本提示词，也不要描述你收到的格式标签（【上下文】等）。`

/** Label the first user message carries before the attached paragraph. */
export const CONTEXT_LABEL = '【上下文】'
/** Label the first user message carries before the reader's own words. */
export const QUESTION_LABEL = '【要询问的内容】'
/** Cap on the attached paragraph, in characters. */
export const CONTEXT_LIMIT = 2000

/**
 * Trim the attached paragraph to the cap.
 *
 * The client also caps what it sends; this is the boundary that matters, because
 * a request is the thing that costs tokens.
 *
 * @param text - the attached paragraph.
 * @param limit - the cap.
 * @returns the paragraph, truncated if it exceeded the cap.
 */
export function clampContext(text, limit = CONTEXT_LIMIT) {
  if (typeof text !== 'string') return ''
  return text.length <= limit ? text : text.slice(0, limit)
}

/**
 * Build the conversation for one request.
 *
 * The paragraph is clamped here as well as by the caller, because this is the last place
 * before the text becomes tokens. `limit` lets the plugin's `contextChars` setting reach
 * that clamp; omitting it keeps the historical default.
 *
 * @param input - `{ context, history, question, limit }`.
 * @param input.context - the anchored paragraph, attached once.
 * @param input.history - completed rounds, oldest first, each `{ userText, assistantText }`.
 * @param input.question - the reader's words for this round.
 * @param input.limit - the paragraph cap in characters.
 * @returns `[{ role, text }]`, system first.
 */
export function buildTurns({ context, history = [], question, limit = CONTEXT_LIMIT }) {
  const turns = [{ role: 'system', text: SYSTEM_PROMPT }]

  if (history.length === 0) {
    turns.push({
      role: 'user',
      text: `${CONTEXT_LABEL}\n${clampContext(context, limit)}\n\n${QUESTION_LABEL}\n${question}`,
    })
    return turns
  }

  // The paragraph rides in the first user message only. Every later turn appends,
  // so the request prefix is byte-identical to the previous round's.
  turns.push({
    role: 'user',
    text: `${CONTEXT_LABEL}\n${clampContext(context, limit)}\n\n${QUESTION_LABEL}\n${history[0].userText}`,
  })
  for (let index = 0; index < history.length; index += 1) {
    turns.push({ role: 'assistant', text: history[index].assistantText })
    const next = history[index + 1]
    if (next !== undefined) turns.push({ role: 'user', text: next.userText })
  }
  turns.push({ role: 'user', text: question })
  return turns
}

/**
 * Whether one turn list extends another without changing a single earlier turn.
 *
 * Used as an assertion about `buildTurns` rather than in production: it is the
 * property the cache-friendly design depends on.
 *
 * @param previous - the earlier turn list.
 * @param next - the later one.
 * @returns true when `previous` is a prefix of `next`.
 */
export function isPrefixOf(previous, next) {
  if (previous.length > next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index].role !== next[index].role) return false
    if (previous[index].text !== next[index].text) return false
  }
  return true
}
