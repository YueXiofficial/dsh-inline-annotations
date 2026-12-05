// dsh-inline-annotations — browser half.
//
// Batch 0 (pipeline smoke test) only. Written by hand, exactly like a shipped
// bundle: no bundler, no JSX, no TypeScript. The client module system adopts
// `window.__ModuleLoader__.load({ id, factory })`, where `factory(require)`
// returns the module exports, and the kernel reads `{ apply, inject }` off those
// exports as a client plugin.
//
// What this proves: the package's `exports["./client"]` is served, the bundle
// materializes in the browser, the client fiber gets `slots`, and a registration
// into `sidebar.footer.action` (a `list` slot, `root` scope) actually renders.
//
// It also probes the one client dependency batch 3 needs — the shared UI
// primitives package — and reports which path it took in the panel, so a
// failure there is discovered now instead of three batches later.
//
// Batch 1+ replaces this with the anchor engine (selection capture, anchor
// resolution, overlay underlines, diagnostics card) and drops the smoke panel.

window.__ModuleLoader__.load({
  id: 'dsh-inline-annotations',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    const PACKAGE_ID = 'dsh-inline-annotations'
    const SLOT = 'sidebar.footer.action'
    /**
     * Pasted material above this size gets an honest note about cost.
     *
     * A warning, not a limit: the reader chose the text and saw its size, so the plugin says what
     * it will cost instead of quietly deciding for them.
     */
    const CUSTOM_COSTLY_CHARS = 20000
    /**
     * Section labels inside composed material.
     *
     * They are part of the text the model reads, not decoration: they are how it knows which
     * paragraph sits above the reader's position, which one they are reading, and which follows.
     * Written in the language of the prompt for the same reason.
     */
    const CONTEXT_UP = '——上文——'
    const CONTEXT_HERE = '——此段（读者正在读的）——'
    const CONTEXT_DOWN = '——下文——'

    // #region i18n
    /**
     * Copy for the reader-facing surface, in the two languages the harness ships.
     *
     * Why a dictionary here instead of `ctx.locale.bind()` alone: `locale` is another
     * plugin's service, and a bundle that cannot find it must still work — with Chinese,
     * which is what it has always shown. So the Chinese table is the fallback AS WELL AS a
     * registered locale, and `translate` prefers the live locale when there is one.
     *
     * Scope is deliberate. Everything a reader sees and acts on is here: the create button,
     * the badge, the thread chrome, the chooser, the usage line and the code-block labels.
     * The diagnostics card is NOT translated: it is a debug surface for whoever reports a
     * bug, its strings are entangled with shapes like `block a1b2c3d4`, and an English
     * translation there would be churn without a reader.
     *
     * `{name}` placeholders are interpolated by the locale service and by the fallback alike,
     * so a key reads the same in both paths.
     */
    const I18N_NS = 'inline-annotations'

    /** Chinese copy. Doubles as the fallback when no locale service is available. */
    const I18N_ZH = Object.freeze({
      'create.ask': '就此追问',
      'badge.count': '批注 {count}',
      'thread.rounds': '{count} 轮',
      'thread.expand': '展开',
      'thread.minimize': '最小化',
      'thread.close': '关闭',
      'thread.closeRunning': '关闭并丢弃这一轮（尚未落盘）',
      'thread.resize': '拖动改变大小',
      'thread.resizeWidth': '拖动改变宽度',
      'thread.contextLabel': '上下文',
      'thread.contextFrozen': '上下文（首轮已固定）',
      'thread.contextChars': '{count} 字',
      'thread.kind.sentence': '仅这句',
      'thread.kind.block': '整段',
      'thread.kind.none': '不带',
      'thread.kind.custom': '自定义',
      'thread.customCount': '{count} 字',
      'thread.customCostly': '这会显著增加本次花费',
      'thread.region.up': '上文',
      'thread.region.here': '此段',
      'thread.region.down': '下文',
      'thread.region.noNeighbour': '没有更多段落',
      'thread.region.none': '不含',
      'thread.region.pick': '点一段：从那里到「此段」都算上文',
      'thread.region.thisTurn': '本轮',
      'thread.region.wholeThread': '全文',
      'thread.generating': '正在生成…',
      'thread.generatingJoined': '正在生成…（已复用同一条提问）',
      'thread.send': '发送',
      'thread.stop': '停止',
      'thread.retry': '重试',
      'thread.delete': '删除批注',
      'thread.deleteConfirm': '确认删除？',
      'thread.deleteUnavailable': '这一轮还没落盘，没有可删除的批注',
      'thread.deleteHint': '删除整条批注及其全部轮次',
      'thread.saved': '已保存 {count} 轮',
      'thread.truncated': '上一轮达到长度上限，可能被截断',
      'thread.unsaved': '未保存到会话{reason}',
      'thread.renderFailed': '这段回答渲染失败：{detail}',
      'thread.placeholder': '就这段内容追问（Enter 发送，Shift+Enter 换行）',
      'thread.placeholderRunning': '可以先写下下一个问题…',
      'thread.usageHint': '输入未含缓存命中；缓存一行是复用上一轮前缀的部分',
      'chooser.title': '这里有 {count} 条批注',
      'chooser.item': '“{quote}” · {rounds} 轮',
      'chooser.stacked': '此处 {count} 条',
      'usage.input': '↑{count}',
      'usage.output': '↓{count}',
      'usage.cached': '缓存 {count}',
      'usage.reasoning': '思考 {count}',
      'code.copy': '复制',
      'code.copied': '已复制',
      'code.block': '代码',
      'code.wrap': '自动换行',
      'code.unwrap': '取消换行',
      'code.footnotes': '脚注',
      // Index panel, sidebar entry, and the Settings section.
      'badge.idle': '批注',
      'badge.hint': '打开批注索引',
      'index.title': '本会话 {count} 条批注',
      'index.rounds': '{count} 轮',
      'index.empty': '在这个会话里，选中回答中的一句话，就会出现「就此追问」。',
      'index.notLocated': '页面无此段',
      'index.notLocatedHint': '这段内容通常已被上下文压缩，页面不再渲染它，所以下划线画不出来。批注本身没有丢：点这一条仍会打开它的讨论（引文在小窗标题里），也可以直接删除。',
      'index.delete': '删除',
      'index.deleteConfirm': '确认删除？',
      'index.deleteHint': '删除整条批注及其全部轮次（需要再点一次确认）',
      'index.close': '关闭',
      'time.now': '刚刚',
      'time.minutes': '{count} 分钟前',
      'time.hours': '{count} 小时前',
      'time.days': '{count} 天前',
      'settings.label': '批注',
      'settings.intro': '本插件在当前会话的运行状态，以及批注数据的实际位置。',
      'settings.session': '会话',
      'settings.none': '（无）',
      'settings.renderer': '渲染器',
      'settings.rendererMarkdown': 'Markdown 渲染（回答用正文渲染器，提问按设计保持纯文本）',
      'settings.rendererPlain': '回落为纯文本（没取到 MarkdownText）',
      'settings.annotations': '已存批注',
      'settings.segments': '下划线段',
      'settings.windows': '小窗',
      'settings.storage': '存储',
      'settings.notReported': '（等待 Host 报告）',
      'settings.resolution': '解析',
      'settings.notRequested': '（未请求）',
      'settings.rereadSelection': '重新读取选区',
      'settings.copyReport': '复制诊断信息',
      'settings.copied': '已复制',
      'settings.anchors': '锚点明细',
      'settings.noAnchors': '当前会话还没有批注。',
      'settings.rangeMissing': '偏移缺失',
      'settings.noMsgId': '无 msgId',
      'settings.drawn': '已画线',
      'settings.notDrawn': '未定位',
    })

    /** English copy, registered under the same keys. */
    const I18N_EN = Object.freeze({
      'create.ask': 'Ask about this',
      'badge.count': 'Notes {count}',
      'thread.rounds': '{count} rounds',
      'thread.expand': 'Expand',
      'thread.minimize': 'Minimize',
      'thread.close': 'Close',
      'thread.closeRunning': 'Close and discard this round (not saved yet)',
      'thread.resize': 'Drag to resize',
      'thread.resizeWidth': 'Drag to change width',
      'thread.contextLabel': 'Context',
      'thread.contextFrozen': 'Context (fixed after round one)',
      'thread.contextChars': '{count} chars',
      'thread.kind.sentence': 'This sentence',
      'thread.kind.block': 'The paragraph',
      'thread.kind.none': 'None',
      'thread.kind.custom': 'Custom',
      'thread.customCount': '{count} chars',
      'thread.customCostly': 'this will noticeably increase the cost of this round',
      'thread.region.up': 'Above',
      'thread.region.here': 'Here',
      'thread.region.down': 'Below',
      'thread.region.noNeighbour': 'no more blocks',
      'thread.region.none': 'none',
      'thread.region.pick': 'Click a block: everything from it down to “Here” is above',
      'thread.region.thisTurn': 'this turn',
      'thread.region.wholeThread': 'whole thread',
      'thread.generating': 'Generating…',
      'thread.generatingJoined': 'Generating… (reusing the same question)',
      'thread.send': 'Send',
      'thread.stop': 'Stop',
      'thread.retry': 'Retry',
      'thread.delete': 'Delete note',
      'thread.deleteConfirm': 'Confirm delete?',
      'thread.deleteUnavailable': 'This round is not saved yet, so there is no note to delete',
      'thread.deleteHint': 'Delete the whole note and every round in it',
      'thread.saved': '{count} rounds saved',
      'thread.truncated': 'The last round hit the length limit and may be truncated',
      'thread.unsaved': 'Not saved to the session{reason}',
      'thread.renderFailed': 'This answer failed to render: {detail}',
      'thread.placeholder': 'Ask about this text (Enter sends, Shift+Enter adds a line)',
      'thread.placeholderRunning': 'You can write the next question already…',
      'thread.usageHint': 'Input excludes cache hits; the cache row is the prefix reused from the previous round',
      'chooser.title': '{count} notes here',
      'chooser.item': '“{quote}” · {rounds} rounds',
      'chooser.stacked': '{count} here',
      'usage.input': '↑{count}',
      'usage.output': '↓{count}',
      'usage.cached': 'cache {count}',
      'usage.reasoning': 'thinking {count}',
      'code.copy': 'Copy',
      'code.copied': 'Copied',
      'code.block': 'Code',
      'code.wrap': 'Wrap',
      'code.unwrap': 'No wrap',
      'code.footnotes': 'Footnotes',
      // Index panel, sidebar entry, and the Settings section.
      'badge.idle': 'Notes',
      'badge.hint': 'Open the annotation index',
      'index.title': '{count} notes in this session',
      'index.rounds': '{count} rounds',
      'index.empty': 'Select a sentence inside an answer and “Ask about this” appears.',
      'index.notLocated': 'not rendered',
      'index.notLocatedHint': 'This text is usually gone from the page because the context was compacted, so the underline cannot be drawn. The annotation itself is intact: clicking it still opens the discussion (the quote is in the popup header), and it can be deleted here.',
      'index.delete': 'delete',
      'index.deleteConfirm': 'really?',
      'index.deleteHint': 'Delete the whole note and every round in it (asks again to confirm)',
      'index.close': 'Close',
      'time.now': 'just now',
      'time.minutes': '{count}m ago',
      'time.hours': '{count}h ago',
      'time.days': '{count}d ago',
      'settings.label': 'Annotations',
      'settings.intro': 'How this plugin is doing in the current session, and where its data lives.',
      'settings.session': 'Session',
      'settings.none': '(none)',
      'settings.renderer': 'Renderer',
      'settings.rendererMarkdown': 'Markdown (answers use the transcript renderer; questions stay literal by design)',
      'settings.rendererPlain': 'Plain text (MarkdownText not available)',
      'settings.annotations': 'Annotations',
      'settings.segments': 'Underlines',
      'settings.windows': 'Threads',
      'settings.storage': 'Storage',
      'settings.notReported': '(not reported yet)',
      'settings.resolution': 'Resolution',
      'settings.notRequested': '(not requested)',
      'settings.rereadSelection': 'Re-read selection',
      'settings.copyReport': 'Copy diagnostics',
      'settings.copied': 'Copied',
      'settings.anchors': 'Anchors',
      'settings.noAnchors': 'No annotations in this session yet.',
      'settings.rangeMissing': '(no offsets)',
      'settings.noMsgId': '(no msgId)',
      'settings.drawn': 'drawn',
      'settings.notDrawn': 'not located',
    })

    /**
     * Fill `{name}` placeholders.
     *
     * Mirrors the locale service's own interpolation so a key behaves identically whether it
     * came from the service or from the fallback table — a difference there would only show up
     * on harnesses where the service is missing, i.e. exactly where it is hardest to notice.
     *
     * @param template - the copy.
     * @param params - values by name.
     * @returns the filled copy, or the template when no params were given.
     */
    function fillPlaceholders(template, params) {
      if (params === undefined || params === null) return template
      return String(template).replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ))
    }

    /**
     * Build a `t(key, params)` for one locale service, or the Chinese fallback without one.
     *
     * @param locale - the harness locale service, or undefined.
     * @returns `(key, params) => string`.
     */
    function translatorFor(locale) {
      if (locale !== undefined && locale !== null && typeof locale.bind === 'function') {
        const bound = locale.bind(I18N_NS)
        return (key, params) => fillPlaceholders(bound(key, params), undefined)
      }
      return (key, params) => fillPlaceholders(I18N_ZH[key] ?? key, params)
    }

    /**
     * The translator the rendered components use.
     *
     * Module-level because the components are module-level and receive props from a runtime
     * that may be re-created; a bundle is a singleton per page, so one binding is the honest
     * shape. `apply` points it at the harness locale service, and a locale switch re-points it
     * and bumps `copyRevision` so React re-renders with the new copy.
     */
    let T = translatorFor(undefined)
    // #endregion i18n

    /**
     * The Host's RPC route.
     *
     * Kept as a literal because a classic-script bundle cannot import the module
     * that owns it; `tests/client-bundle.test.mjs` asserts the two agree, so the
     * duplication cannot drift silently.
     */
    const RPC_PATH = '/inline-annotations/rpc'

    // #region client-core
    // Pure anchor logic for the browser half. Everything here is free of DOM and
    // module references so that `tests/client-core.test.mjs` can lift this exact
    // text out of the shipped bundle and exercise it — the test runs the artifact
    // rather than a copy of it. Keep it self-contained: no require, no window, no
    // document, no references to anything declared outside the region.

    /** FNV-1a (32-bit) as 8 hex chars; a block fingerprint, never a security primitive. */
    function hashText(text) {
      var hash = 0x811c9dc5
      for (var i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      return hash.toString(16).padStart(8, '0')
    }

    /**
     * Collapse every whitespace run to a single space, keeping an index map back
     * to the raw string. Whitespace is the one thing that shifts between renders
     * (block boundaries, wrapping, streamed appends), so comparisons happen in
     * collapsed space while the map keeps real offsets addressable.
     */
    function collapseWhitespace(text) {
      var out = ''
      var map = []
      var inRun = false
      for (var i = 0; i < text.length; i += 1) {
        var ch = text[i]
        if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\v') {
          if (!inRun) {
            out += ' '
            map.push(i)
            inRun = true
          }
          continue
        }
        inRun = false
        out += ch
        map.push(i)
      }
      return { text: out, map: map }
    }

    /** Ascending start indices of every occurrence of `needle` in `haystack`. */
    function allIndicesOf(haystack, needle) {
      var found = []
      if (needle === '') return found
      var from = 0
      for (;;) {
        var at = haystack.indexOf(needle, from)
        if (at === -1) return found
        found.push(at)
        from = at + 1
      }
    }

    /**
     * Split the transcript's prose blocks around the anchor's block.
     *
     * Empty blocks are dropped. A rendered transcript contains spacer paragraphs and formatting
     * nodes whose text is nothing; leaving them in fills the onion list with blank rows, so the
     * reader sees a scrollable void and cannot tell what they are selecting — which defeats the
     * point of showing the blocks at all.
     *
     * `up` is returned nearest-first (the list reverses it for display), `down` is already in
     * document order because that is the order it is shown in.
     *
     * @param texts - every prose block's text, in document order.
     * @param blockHash - the anchor's block hash.
     * @param hashOf - how a block's text becomes its hash; injectable so this is testable without
     *   a DOM.
     * @param inScope - optional predicate over a block's index; blocks it rejects are not
     *   candidates. Used to keep the onion inside the current turn: a list puffed up with earlier
     *   conversations is one nobody scrolls.
     * @returns `{ up, down, scoped }`; both arrays empty when the anchor's block is not listed,
     *   and `scoped` reports whether the predicate actually excluded something.
     */
    function blocksAround(texts, blockHash, hashOf, inScope) {
      var hash = typeof hashOf === 'function' ? hashOf : function (text) {
        return hashText(collapseWhitespace(text).text)
      }
      var index = texts.findIndex(function (text) { return hash(text) === blockHash })
      if (index === -1) return { up: [], down: [], scoped: false }
      // Visible characters only. Rendering inserts zero-width spaces and BOMs into otherwise empty
      // nodes, and those are not `\s` — they pass a whitespace check and become rows of text the
      // reader cannot see.
      var isMaterial = function (text) {
        return String(text).replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '') !== ''
      }
      var scoped = false
      var keep = function (text, at) {
        if (!isMaterial(text)) return false
        if (typeof inScope !== 'function') return true
        if (inScope(at)) return true
        scoped = true
        return false
      }
      var before = []
      for (var back = index - 1; back >= 0; back -= 1) {
        if (keep(texts[back], back)) before.push(texts[back])
      }
      var after = []
      for (var forward = index + 1; forward < texts.length; forward += 1) {
        if (keep(texts[forward], forward)) after.push(texts[forward])
      }
      return { up: before, down: after, scoped: scoped }
    }

    /**
     * Build the fingerprint the Host resolves.
     *
     * `quote`, `prefix` and `suffix` are raw visible text; the Host folds them
     * (markdown markers and all whitespace removed) before matching, so raw text
     * is the right thing to send. `blockHash` covers the collapsed block text, so
     * it survives whitespace changes. `occurrenceInBlock` counts occurrences of
     * the quote after this one within the same block, which is what disambiguates
     * a repeated phrase when the anchor is looked up again in the DOM.
     */
    function buildFingerprint(input) {
      var blockText = input.blockText
      var start = input.start
      var end = input.end
      var contextLength = input.contextLength === undefined ? 24 : input.contextLength
      if (typeof blockText !== 'string') throw new TypeError('buildFingerprint: blockText must be a string')
      if (!(start >= 0) || !(end > start) || end > blockText.length) throw new RangeError('buildFingerprint: selection is outside the block')

      var quote = blockText.slice(start, end)
      var occurrences = allIndicesOf(blockText, quote)
      var after = 0
      for (var i = 0; i < occurrences.length; i += 1) if (occurrences[i] > start) after += 1

      return {
        quote: quote,
        prefix: blockText.slice(Math.max(0, start - contextLength), start),
        suffix: blockText.slice(end, Math.min(blockText.length, end + contextLength)),
        blockHash: hashText(collapseWhitespace(blockText).text),
        occurrenceInBlock: after,
      }
    }

    /**
     * Find a stored quote in a block's current text; raw offsets, or null.
     *
     * Occurrences are counted from the end, because text is only ever appended:
     * counting back from the newest occurrence keeps the index stable when
     * earlier content is added above, which is what happens when older history
     * loads in.
     */
    function locateInBlock(input) {
      var collapsed = collapseWhitespace(input.blockText)
      var needle = collapseWhitespace(input.quote).text
      if (needle === '') return null
      var occurrences = allIndicesOf(collapsed.text, needle)
      if (occurrences.length === 0) return null
      var backwards = input.occurrenceInBlock === undefined ? 0 : input.occurrenceInBlock
      var index = occurrences.length - 1 - backwards
      if (index < 0) index = 0
      var at = occurrences[index]
      return { start: collapsed.map[at], end: collapsed.map[at + needle.length - 1] + 1 }
    }

    /**
     * Give each annotation a stacking layer so overlapping underlines stay
     * distinguishable instead of merging into one line.
     *
     * A layer is the number of earlier placed entries the entry overlaps, so a
     * nested annotation sits one line lower than the phrase containing it.
     */
    function assignLayers(entries) {
      var ordered = entries.slice().sort(function (left, right) {
        return left.start - right.start || left.end - right.end
      })
      var placed = []
      for (var i = 0; i < ordered.length; i += 1) {
        var entry = ordered[i]
        var layer = 0
        for (var j = 0; j < placed.length; j += 1) {
          if (placed[j].start < entry.end && entry.start < placed[j].end) layer += 1
        }
        placed.push({ id: entry.id, start: entry.start, end: entry.end, layer: layer })
      }
      return placed
    }

    /**
     * Drop duplicate underline segments.
     *
     * `Range.getClientRects()` can report more than one rect for a single visual
     * line when the selection spans inline elements, and a repeated rect draws the
     * same pixel row twice — which reads as a thicker, darker line rather than as
     * a duplicate.
     *
     * @param segments - the candidate segments.
     * @returns the segments with identical geometry collapsed to one.
     */
    function dedupeSegments(segments) {
      var seen = {}
      var kept = []
      for (var index = 0; index < segments.length; index += 1) {
        var segment = segments[index]
        var key = segment.left + '|' + segment.top + '|' + segment.width + '|' + segment.annotationId
        if (seen[key] === true) continue
        seen[key] = true
        kept.push(segment)
      }
      return kept
    }

    /**
     * Decide where an annotation belongs, or refuse.
     *
     * The rule is "draw nothing rather than draw in the wrong place". A block hash
     * matching two blocks, or a quote present in several blocks, is a real
     * ambiguity: picking the first would put the underline under the wrong
     * sentence with nothing anywhere to show for it. `byHash` is consulted first
     * because block identity is the stronger signal; `byQuote` is only populated
     * when the hash found nothing at all.
     *
     * @param byHash - locations whose block hash matched.
     * @param byQuote - locations found by quote alone.
     * @returns the single location, or null when the answer is ambiguous or absent.
     */
    function chooseLocation(byHash, byQuote) {
      if (byHash.length === 1) return byHash[0]
      if (byHash.length > 1) return null
      if (byQuote.length === 1) return byQuote[0]
      return null
    }
    // #endregion client-core

    // #region dom-helpers
    // The one product hook this plugin relies on is the documented scrollport
    // attribute. Everything else is standard HTML: prose blocks are found by tag
    // name (`p`, `li`, `pre`, …) rather than by any class name, and a block is
    // only ever reached by walking up from the selection's own node.

    var SCROLLPORT_SELECTOR = '[data-conversation-scroll]'
    var BLOCK_TAGS = ['P', 'LI', 'PRE', 'BLOCKQUOTE', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']

    /** @returns the conversation scrollport, or null when no session is shown. */
    function scrollport() {
      return document.querySelector(SCROLLPORT_SELECTOR)
    }

    /**
     * Nearest enclosing prose block for a node.
     *
     * @param node - any node inside the transcript.
     * @returns the block element, or null when the node is not inside one.
     */
    function enclosingBlock(node) {
      var element = node && node.nodeType === 1 ? node : node ? node.parentElement : null
      var limit = scrollport()
      while (element && element !== limit && element !== document.body) {
        if (BLOCK_TAGS.indexOf(element.tagName) !== -1) return element
        element = element.parentElement
      }
      return null
    }

    /**
     * Concatenated text of an element's text nodes, in document order.
     *
     * This is the string an anchor's offsets refer to, so it must be built the
     * same way here as when the fingerprint was captured.
     *
     * @param element - the block element.
     * @returns its visible text.
     */
    function textOfElement(element) {
      var walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null)
      var text = ''
      var node
      while ((node = walker.nextNode())) text += node.nodeValue
      return text
    }

    // #region dom-text-math
    // Offset arithmetic over an element's text nodes, expressed as pure
    // functions over an array of node lengths. This is where off-by-one bugs
    // live, and it is the one part of the DOM work that can be tested without a
    // browser — `tests/client-core.test.mjs` lifts this region out of the bundle.
    // Keep it free of DOM and module references.

    /**
     * Which text node holds a character offset, and at what local offset.
     *
     * An offset exactly on a boundary belongs to the following node, except at
     * the very end of the text, where it belongs to the last node — that is what
     * lets a range end at the end of the block.
     *
     * @param lengths - text-node lengths, in document order.
     * @param offset - the character offset.
     * @returns `{ index, local }`, or `{ index: -1, local: 0 }` for empty input.
     */
    function nodeAtOffset(lengths, offset) {
      if (lengths.length === 0) return { index: -1, local: 0 }
      var total = 0
      for (var index = 0; index < lengths.length; index += 1) {
        var end = total + lengths[index]
        if (offset < end) return { index: index, local: offset - total }
        if (offset === end && index === lengths.length - 1) return { index: index, local: lengths[index] }
        total = end
      }
      var last = lengths.length - 1
      return { index: last, local: lengths[last] }
    }

    /**
     * The node/local pairs a `[start, end)` range needs.
     *
     * @param lengths - text-node lengths, in document order.
     * @param start - raw start offset.
     * @param end - raw end offset (exclusive).
     * @returns `{ start, end }`, or null when the range cannot be addressed.
     */
    function offsetsForRange(lengths, start, end) {
      var total = 0
      for (var index = 0; index < lengths.length; index += 1) total += lengths[index]
      if (total === 0) return null
      if (!(start >= 0) || !(end > start) || end > total) return null
      return { start: nodeAtOffset(lengths, start), end: nodeAtOffset(lengths, end) }
    }
    // #endregion dom-text-math

    /**
     * An element's text nodes and their lengths, in document order.
     *
     * @param element - the block element.
     * @returns `{ nodes, lengths }`.
     */
    function textNodesOf(element) {
      var walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null)
      var nodes = []
      var lengths = []
      var node
      while ((node = walker.nextNode())) {
        nodes.push(node)
        lengths.push(node.nodeValue.length)
      }
      return { nodes: nodes, lengths: lengths }
    }

    /**
     * Character offset of a selection boundary within an element's text.
     *
     * Measured by the browser rather than by hand: a range running from the
     * block's start to the boundary IS "the text before this point", for every
     * kind of container.
     *
     * The hand-rolled version this replaces summed text-node lengths and only
     * handled a boundary whose container was a text node or the block itself.
     * A boundary sitting on a *nested element* — selecting a whole `<code>`, or a
     * triple-click that anchors on an element — fell through to returning the
     * block's entire length: a wrong anchor, silently, with no error anywhere.
     *
     * @param element - the block element.
     * @param container - the range's start or end container.
     * @param offset - the range's offset inside that container.
     * @returns the offset in the element's text, or null when unaddressable.
     */
    function offsetWithin(element, container, offset) {
      if (container !== element && !element.contains(container)) return null
      var probe = document.createRange()
      probe.selectNodeContents(element)
      try {
        probe.setEnd(container, offset)
      } catch (error) {
        // A container the block does not contain, or an offset past its end.
        return null
      }
      return probe.toString().length
    }

    /**
     * A DOM Range covering `[start, end)` of an element's text.
     *
     * @param element - the block element.
     * @param start - raw start offset.
     * @param end - raw end offset (exclusive).
     * @returns the range, or null when the offsets cannot be addressed.
     */
    function rangeForOffsets(element, start, end) {
      var found = textNodesOf(element)
      var target = offsetsForRange(found.lengths, start, end)
      if (target === null || target.start.index < 0 || target.end.index < 0) return null
      var range = document.createRange()
      range.setStart(found.nodes[target.start.index], target.start.local)
      range.setEnd(found.nodes[target.end.index], target.end.local)
      return range
    }
    // #endregion dom-helpers

    // #region selection-engine
    /** Minimal external store; the overlay view subscribes to it. */
    function createStore(initial) {
      var value = initial
      var listeners = []
      return {
        get: function () {
          return value
        },
        set: function (next) {
          value = next
          var current = listeners.slice()
          for (var i = 0; i < current.length; i += 1) current[i]()
        },
        subscribe: function (listener) {
          listeners.push(listener)
          return function () {
            listeners = listeners.filter(function (candidate) {
              return candidate !== listener
            })
          }
        },
      }
    }

    /**
     * Capture the current selection as a fingerprint, or null when there is
     * nothing anchorable.
     *
     * A selection only qualifies when it lies inside the transcript scrollport and
     * inside one prose block of it. Anything else — the composer, a tool card's
     * body, a selection spanning two blocks — is refused rather than guessed at,
     * because an anchor that cannot be re-found is worse than no anchor.
     *
     * @returns `{ fingerprint, anchorRect }` or null.
     */
    function captureSelection() {
      var selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
      var range = selection.getRangeAt(0)
      var host = scrollport()
      if (!host) return null
      if (!host.contains(range.startContainer) || !host.contains(range.endContainer)) return null

      var block = enclosingBlock(range.startContainer)
      if (!block || !block.contains(range.endContainer)) return null

      var blockText = textOfElement(block)
      if (blockText.trim() === '') return null

      var start = offsetWithin(block, range.startContainer, range.startOffset)
      var end = offsetWithin(block, range.endContainer, range.endOffset)
      // Either boundary being unaddressable means the anchor cannot be trusted;
      // refusing is what keeps a wrong span out of the store.
      if (start === null || end === null) return null
      if (!(end > start)) return null

      var fingerprint = buildFingerprint({ blockText: blockText, start: start, end: end, contextLength: 24 })
      if (fingerprint.quote.trim() === '') return null

      var rects = range.getClientRects()
      var last = rects.length > 0 ? rects[rects.length - 1] : block.getBoundingClientRect()
      return {
        fingerprint: fingerprint,
        blockText: blockText,
        anchorRect: { left: last.left, top: last.top, right: last.right, bottom: last.bottom },
      }
    }

    /**
     * The live selection's last client rect, or null when nothing is selected.
     *
     * The button has to track this rather than a rect captured once at selection
     * time: a viewport-relative rect goes stale the moment the transcript scrolls,
     * which leaves the button hovering over text it no longer belongs to.
     *
     * @returns `{ left, top, right, bottom }` or null.
     */
    function liveSelectionRect() {
      var selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
      var rects = selection.getRangeAt(0).getClientRects()
      if (rects.length === 0) return null
      var last = rects[rects.length - 1]
      return { left: last.left, top: last.top, right: last.right, bottom: last.bottom }
    }
    // #endregion selection-engine

    // #region popup-model
    // Pure state algebra for the side thread. Free of DOM and module references,
    // like the client-core region, so `tests/popup-model.test.mjs` can lift this
    // exact text out of the shipped bundle and exercise it.
    //
    // The invariant these functions exist to protect: a popup's rendered messages
    // must always equal the rounds that are actually STORED. A round exists only
    // once it completed, so a half-streamed or failed attempt is never part of the
    // thread — it is held as a pending round and reverted on failure, which is why
    // `beginRound` records a snapshot and `revertRound` restores it. Anything else
    // would render a conversation the model never saw.

    /** Default popup width in CSS pixels. */
    var POPUP_WIDTH = 380
    /** Minimum gap kept between a popup and the viewport edge. */
    var POPUP_MARGIN = 8
    /** How much of a popup must stay on screen vertically for its header to be grabbable. */
    var POPUP_HEADER_KEEP = 48

    /**
     * The messages for a stored annotation's rounds, oldest first.
     *
     * @param rounds - the stored rounds.
     * @returns `[{ role, text, status, error }]`.
     */
    function messagesFromRounds(rounds) {
      var messages = []
      var list = rounds || []
      for (var index = 0; index < list.length; index += 1) {
        messages.push({ role: 'user', text: list[index].userText, status: 'done', error: null, usage: null })
        // A round stored before usage existed has no `usage` field at all, and shows
        // nothing rather than a misleading zero.
        messages.push({ role: 'assistant', text: list[index].assistantText, status: 'done', error: null, usage: list[index].usage === undefined ? null : list[index].usage })
      }
      return messages
    }

    /**
     * The message list for a round that has just started streaming.
     *
     * @param messages - the committed messages.
     * @param question - the reader's words.
     * @returns a new list ending in an empty streaming answer.
     */
    function beginRound(messages, question) {
      return messages.concat([
        { role: 'user', text: question, status: 'done', error: null, usage: null },
        { role: 'assistant', text: '', status: 'streaming', error: null, usage: null },
      ])
    }

    /**
     * Replace the streaming answer's text with the host's latest.
     *
     * Assignment, not concatenation: the host returns the whole text on every
     * poll, so a lost response costs nothing and cannot duplicate a fragment.
     *
     * @param messages - the current list.
     * @param text - the answer so far.
     * @returns the same list when nothing changed, so React skips the render.
     */
    function withAnswerText(messages, text) {
      if (messages.length === 0) return messages
      var last = messages[messages.length - 1]
      if (last.role !== 'assistant' || last.status !== 'streaming') return messages
      if (last.text === text) return messages
      return messages.slice(0, -1).concat([{
        role: 'assistant',
        text: text,
        status: 'streaming',
        error: null,
        // Carried through: the usage chunk arrives before the answer finishes, so it
        // is already known while the text is still growing.
        usage: last.usage === undefined ? null : last.usage,
      }])
    }

    /**
     * Mark the streaming answer finished, keeping its text.
     *
     * @param messages - the current list.
     * @param status - `'done'` or `'failed'`.
     * @param error - the failure reason, when there is one.
     * @param usage - what the round cost, when the provider reported it.
     * @returns a new list.
     */
    function settleRound(messages, status, error, usage) {
      if (messages.length === 0) return messages
      var last = messages[messages.length - 1]
      if (last.role !== 'assistant') return messages
      var settled = {
        role: 'assistant',
        text: last.text,
        status: status,
        error: error === undefined ? null : error,
        usage: usage === undefined || usage === null ? (last.usage === undefined ? null : last.usage) : usage,
      }
      return messages.slice(0, -1).concat([settled])
    }

    /**
     * Whether a job status means the answer will not change again.
     *
     * @param status - a status from the host.
     * @returns true when polling may stop.
     */
    function isTerminalStatus(status) {
      return status === 'done' || status === 'failed' || status === 'aborted'
    }

    /**
     * Keep a dragged or opened popup on screen.
     *
     * A popup dragged past an edge would otherwise be unreachable: the header is
     * the only handle, and no handle means no way back.
     *
     * @param x - the requested left edge.
     * @param y - the requested top edge.
     * @param size - `{ width }`, when known.
     * @param viewport - `{ width, height }`.
     * @returns the clamped `{ x, y }`.
     */
    function clampPopupPosition(x, y, size, viewport) {
      var width = size && size.width ? size.width : POPUP_WIDTH
      var maxX = Math.max(POPUP_MARGIN, (viewport.width || 0) - width - POPUP_MARGIN)
      var maxY = Math.max(POPUP_MARGIN, (viewport.height || 0) - POPUP_HEADER_KEEP - POPUP_MARGIN)
      return {
        x: Math.min(Math.max(POPUP_MARGIN, Math.round(x)), maxX),
        y: Math.min(Math.max(POPUP_MARGIN, Math.round(y)), maxY),
      }
    }

    /**
     * Keep a popup's BOTTOM edge on screen, not just its title bar.
     *
     * `clampPopupPosition` guarantees only the header. That is the right rule for a
     * window that is being dragged — where its top went is the reader's call — but on
     * its own it let a tall popup, or one opened low in the viewport, push its input box
     * and its resize corner below the screen where nothing can be clicked. This is the
     * other half of the rule: once the rendered height is known, the window is pushed up
     * until all of it fits.
     *
     * A height that is missing, zero or nonsense means "nothing measured yet" and leaves
     * `y` untouched, because at that moment there is nothing to fit it to.
     *
     * @param y - the requested top.
     * @param height - the rendered height, or 0 before the first measurement.
     * @param viewport - `{ width, height }`.
     * @returns the top that keeps the bottom edge on screen.
     */
    function keepOnScreen(y, height, viewport) {
      if (typeof height !== 'number' || !isFinite(height) || height <= 0) return y
      var room = (viewport.height || 0) - height - POPUP_MARGIN
      // Taller than the viewport: the header is the part that must stay reachable.
      if (room < POPUP_MARGIN) return POPUP_MARGIN
      return Math.min(Math.max(POPUP_MARGIN, Math.round(y)), room)
    }

    /**
     * Where a new popup opens.
     *
     * Offset by the number already open, so a second side thread does not land
     * exactly on the first and look like nothing happened.
     *
     * @param anchorRect - the selection's rect, when there is one.
     * @param openCount - how many popups are already open.
     * @param viewport - `{ width, height }`.
     * @returns the clamped `{ x, y }`.
     */
    function popupOrigin(anchorRect, openCount, viewport) {
      var step = Math.min(openCount, 6) * 26
      if (anchorRect === null || anchorRect === undefined) return clampPopupPosition(72 + step, 96 + step, null, viewport)
      return clampPopupPosition(anchorRect.right - 40, anchorRect.bottom + 10 + step, null, viewport)
    }

    /** How many rounds a message list represents. */
    function roundCount(messages) {
      return Math.floor((messages || []).length / 2)
    }
    /**
     * Drop a trailing round that never committed.
     *
     * A round exists only once it completed, so an unfinished or failed attempt
     * is not part of the thread the host will continue from. Keeping it in the
     * rendered list while the host's history lacks it would show a conversation
     * the model never saw — so the next question starts from the last committed
     * round, and the abandoned question comes back to the input box instead.
     *
     * @param messages - the current list.
     * @returns the list without a trailing uncommitted pair.
     */
    function dropUncommitted(messages) {
      if (messages.length === 0) return messages
      var last = messages[messages.length - 1]
      if (last.role !== 'assistant' || last.status === 'done') return messages
      var withoutAnswer = messages.slice(0, -1)
      if (withoutAnswer.length > 0 && withoutAnswer[withoutAnswer.length - 1].role === 'user') {
        return withoutAnswer.slice(0, -1)
      }
      return withoutAnswer
    }

    /**
     * Whether a value can be handed to `React.createElement` as a component type.
     *
     * Not `typeof value === 'function'`. The shell's `MarkdownText` is
     * `React.memo(...)`, which is an OBJECT carrying a `$$typeof` symbol rather
     * than a function — so the obvious check would reject the real renderer and
     * silently fall back to plain text while looking perfectly healthy. This is the
     * same duck-type `React.isValidElementType` applies to memo/forwardRef, done by
     * hand because this region may not reference React.
     *
     * @param value - a candidate component.
     * @returns true when it is renderable.
     */
    function isComponentType(value) {
      if (typeof value === 'function') return true
      return value !== null && typeof value === 'object' && value.$$typeof !== undefined
    }

    /**
     * Pick the components the thread renders with.
     *
     * Assistant answers get the shell's Markdown renderer — the same one the
     * transcript uses, so a code block here looks like a code block there, and its
     * incremental parser is built for exactly this streaming case. Everything the
     * reader wrote or attached stays literal: a question is user-authored content,
     * and the attached paragraph is DOM VISIBLE TEXT re-read from the page, not the
     * source Markdown it came from, so parsing it again could only misinterpret
     * literal `*` or `_` that the reader can see as characters.
     *
     * @param primitives - the shell's atom package, or null when unavailable.
     * @param fallback - `{ Answer, Question }` used when an atom is missing.
     * @returns `{ Answer, Question, markdown }`, where `markdown` reports which
     * path was taken so the diagnostics card can say so.
     */
    function chooseRenderers(primitives, fallback) {
      var source = primitives === null || primitives === undefined ? {} : primitives
      var answer = isComponentType(source.MarkdownText) ? source.MarkdownText : null
      var question = isComponentType(source.MessageText) ? source.MessageText : null
      return {
        markdown: answer !== null,
        Answer: answer === null ? fallback.Answer : answer,
        Question: question === null ? fallback.Question : question,
      }
    }

    // ── what a round cost ──────────────────────────────────────────────────
    //
    // The provider reports DISJOINT counts: `inputTokens` already excludes the cached
    // share, which `cacheReadTokens` carries. Showing them apart is the whole point —
    // the cache line is the visible evidence that a follow-up reuses the previous
    // round's prefix instead of paying for it again.

    /** Group thousands so a four-digit count is readable at a glance. */
    function formatCount(value) {
      var text = String(Math.max(0, Math.round(value)))
      var out = ''
      for (var index = 0; index < text.length; index += 1) {
        out += text.charAt(index)
        var remaining = text.length - index - 1
        if (remaining > 0 && remaining % 3 === 0) out += ','
      }
      return out
    }

    /**
     * One line describing a round's usage, or null when nothing trustworthy is known.
     *
     * Absent optional counts are omitted rather than shown as zero: "the provider did
     * not report cache reads" and "there was no cache read" are different facts, and
     * only the second one is worth acting on.
     *
     * @param usage - `{ inputTokens, outputTokens, cacheReadTokens?, reasoningTokens? }`.
     * @returns the line, or null when there is nothing to show.
     */
    /**
     * The words in the usage line, in the plugin's default language.
     *
     * Module-level and frozen: `formatUsage` runs on every render of a streaming answer, and a
     * fresh object per call is an allocation that buys nothing.
     */
    var DEFAULT_USAGE_COPY = Object.freeze({
      input: '↑{count}',
      output: '↓{count}',
      cached: '缓存 {count}',
      reasoning: '思考 {count}',
    })

    function formatUsage(usage, copy) {
      if (usage === null || usage === undefined) return null
      if (typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') return null
      // The copy is injected rather than looked up: this region is extracted and run on its own
      // by the tests, so it must stay self-contained. Defaults keep the historical Chinese, and
      // an English caller passes its own labels for the two words that are words.
      var labels = copy === null || copy === undefined ? DEFAULT_USAGE_COPY : copy
      var parts = [labels.input.replace('{count}', formatCount(usage.inputTokens)), labels.output.replace('{count}', formatCount(usage.outputTokens))]
      if (typeof usage.cacheReadTokens === 'number') parts.push(labels.cached.replace('{count}', formatCount(usage.cacheReadTokens)))
      if (typeof usage.reasoningTokens === 'number') parts.push(labels.reasoning.replace('{count}', formatCount(usage.reasoningTokens)))
      return parts.join(' · ')
    }

    // ── the popup's own geometry ───────────────────────────────────────────
    //
    // Bounded on both axes. The limits are not decoration: a popup dragged under the
    // minimum becomes unreadable, and one restored from a remembered size on a smaller
    // viewport would hang off the screen edge with no way to reach its contents.

    /** Smallest usable popup width. */
    var POPUP_MIN_WIDTH = 320
    /** Largest width a popup may take, whatever the viewport allows. */
    var POPUP_MAX_WIDTH = 760
    /** Smallest usable popup height, which still fits a header, one bubble and the input. */
    var POPUP_MIN_HEIGHT = 240
    /** Share of the viewport height a popup may occupy. */
    var POPUP_MAX_HEIGHT_RATIO = 0.8

    /**
     * Clamp a requested size to the usable range for this viewport.
     *
     * A viewport too small for the minimum wins over the minimum: the popup then
     * renders at the minimum and the position clamp keeps its header reachable,
     * rather than the size clamp producing a negative box.
     *
     * @param size - `{ width, height }` as requested.
     * @param viewport - `{ width, height }`.
     * @returns `{ width, height }`, clamped and rounded.
     */
    function clampPopupSize(size, viewport) {
      var maxHeight = Math.max(POPUP_MIN_HEIGHT, Math.round((viewport.height || 0) * POPUP_MAX_HEIGHT_RATIO))
      var maxWidth = Math.max(POPUP_MIN_WIDTH, Math.min(POPUP_MAX_WIDTH, (viewport.width || 0) - 2 * POPUP_MARGIN))
      return {
        width: Math.min(Math.max(POPUP_MIN_WIDTH, Math.round(size.width)), maxWidth),
        height: Math.min(Math.max(POPUP_MIN_HEIGHT, Math.round(size.height)), maxHeight),
      }
    }

    // ── telling stacked annotations apart ──────────────────────────────────

    /**
     * Every annotation stacked with the one that was clicked.
     *
     * Two annotations on the same words draw one line above the other; without this
     * the only way to tell them apart is the hover title, and clicking opens whichever
     * happens to be lower. The test is horizontal overlap plus a small vertical
     * window, because that is exactly what "stacked" means on screen.
     *
     * @param input - `{ segments, clicked, tolerance }`.
     * @param input.segments - every drawn segment, each with `annotationId`, `left`,
     *   `width`, `top`.
     * @param input.clicked - the segment that was clicked.
     * @param input.tolerance - how far apart two lines may sit and still count as one
     *   stack. Defaults to 12px, which covers the layering offsets with room to spare.
     * @returns the annotation ids, the clicked one first, each appearing once.
     */
    function overlappingAt(input) {
      var clicked = input.clicked
      var tolerance = input.tolerance === undefined ? 12 : input.tolerance
      var segments = input.segments || []
      var ids = [clicked.annotationId]

      for (var index = 0; index < segments.length; index += 1) {
        var other = segments[index]
        if (other.annotationId === clicked.annotationId) continue
        if (ids.indexOf(other.annotationId) !== -1) continue
        if (Math.abs(other.top - clicked.top) > tolerance) continue
        var left = Math.max(clicked.left, other.left)
        var right = Math.min(clicked.left + clicked.width, other.left + other.width)
        // Two pixels of shared width, not one: a wrapped underline produces several
        // rects per annotation, and touching edges are not an overlap.
        if (right - left < 2) continue
        ids.push(other.annotationId)
      }
      return ids
    }
    // #endregion popup-model

    // Probe, do not assume: a throw here would take the whole bundle down and
    // we would not learn whether the failure was wiring or this dependency.
    let primitives = null
    let primitivesError = ''
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch (error) {
      primitivesError = String(error && error.message ? error.message : error)
    }

    /**
     * Copy-button labels for fenced code blocks.
     *
     * Built once per locale and then held by reference. `MarkdownText` discards its whole
     * streaming render cache when this prop's identity changes, so building it inside the
     * component — where it would be a new object on every 150 ms poll — would turn per-chunk
     * parsing into a full re-parse of the answer each time. `rebuildCopy()` replaces both
     * objects only when the language changes, which is exactly the granularity the identity
     * rule is written for.
     */
    let CODE_LABELS = buildCodeLabels()

    /**
     * The same copy, in the shape DSH 0.2 asks for.
     *
     * The renderer's prop was renamed and reshaped in 0.2: a flat `codeLabels`
     * (`{copyLabel, copiedLabel}`) became `labels` with the copy nested at
     * `labels.code`, plus a code-block toolbar and a footnotes heading. The old name does
     * not exist anywhere in the 0.2 frontend bundle, so a popup that only sent the old
     * prop rendered with `labels === undefined` — and instead of degrading, that threw
     * during render and took the whole overlay down with it (no error boundary).
     *
     * Both shapes are sent: one object is inert to whichever version reads it, and this
     * plugin has to keep working across the versions it is installed on.
     */
    let MARKDOWN_LABELS = buildMarkdownLabels()

    /** The 0.1 label object, in the active language. */
    function buildCodeLabels() {
      return Object.freeze({ copyLabel: T('code.copy'), copiedLabel: T('code.copied') })
    }

    /** The 0.2 label object, in the active language. */
    function buildMarkdownLabels() {
      return Object.freeze({
        code: Object.freeze({
          copyLabel: T('code.copy'),
          copiedLabel: T('code.copied'),
          toolbarLabels: Object.freeze({ codeLabel: T('code.block'), wrapLabel: T('code.wrap'), unwrapLabel: T('code.unwrap') }),
        }),
        footnotes: T('code.footnotes'),
      })
    }

    /** The usage line's words, resolved through the active language. */
    function usageCopy() {
      return {
        input: T('usage.input'),
        output: T('usage.output'),
        cached: T('usage.cached'),
        reasoning: T('usage.reasoning'),
      }
    }

    /**
     * Rebuild the reference-stable label objects after a language change.
     *
     * Called from the locale subscription and once when the translator is first pointed at the
     * service. Kept as one function so a new translator cannot be adopted without also
     * refreshing the labels that were built from the old one.
     */
    function rebuildCopy() {
      CODE_LABELS = buildCodeLabels()
      MARKDOWN_LABELS = buildMarkdownLabels()
    }

    /**
     * Theme tokens the popup pins, because it is deliberately not themed.
     *
     * `MarkdownText` inherits its body colour (so the popup's white survives), but
     * three of its surfaces and the highlighter's code colour come from `--dsw-*`
     * tokens that flip with `body[data-ds-dark-theme]`. In the light theme inline
     * code would be a near-white box under inherited white text — invisible. The
     * popup therefore pins them to the DARK values of the static palette, which is
     * theme-independent by construction: `--dsw-static-neutral-bluish-900` is
     * `rgb(27,27,28)` under both theme selectors, so no literal colour is invented
     * here and no palette value can drift.
     *
     * `--shiki-background` needs no pin: it is declared once on `:root` as
     * `var(--dsw-alias-markdown-code-block)`, and custom-property substitution
     * resolves per element, so pinning the markdown token carries it along.
     * `--shiki-foreground` does need one, because it reads `--dsw-alias-label-primary`
     * — dark in the light theme, which would be dark-on-dark inside a pinned block.
     */
    const POPUP_TOKENS = {
      '--dsw-alias-markdown-inline-code': 'var(--dsw-static-neutral-bluish-850)',
      '--dsw-alias-markdown-code-block': 'var(--dsw-static-neutral-bluish-900)',
      '--dsw-alias-markdown-code-block-banner': 'var(--dsw-static-neutral-bluish-850)',
      '--shiki-foreground': 'var(--dsw-static-neutral-bluish-50)',
    }

    /** Plain-text answer, used when the shell's Markdown renderer is unavailable. */
    function PlainAnswer(props) {
      return React.createElement('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, props.text)
    }

    /** Plain-text question or quoted paragraph. */
    function PlainQuestion(props) {
      return React.createElement('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, props.text)
    }

    const renderers = chooseRenderers(primitives, { Answer: PlainAnswer, Question: PlainQuestion })

    /**
     * The annotation accent.
     *
     * Red, and specifically the `error` alias rather than a literal: it is the one
     * palette colour that is both well balanced against the transcript in either
     * theme (4.50 on white, 4.77 on the dark surface) and theme-adaptive
     * (`--dsw-static-red-600` in light, `red-400` in dark). The previous green was
     * `state-success-primary`, which resolves to the same `green-500` in BOTH themes
     * — never tuned for the dark surface — and measured 2.28 against the light one,
     * below the 3:1 a UI component needs.
     *
     * The trade-off is semantic: this app also uses red for failures, so a red
     * underline can read as "this text is wrong". The palette offers exactly one
     * other candidate that clears 3:1 in both themes — `state-business-primary`
     * (blue, 4.23 / 5.91), which additionally matches the underline's real job of
     * being clickable. Swapping is this one line.
     */
    const UNDERLINE_COLOR = 'var(--dsw-alias-state-error-primary, #ec1313)'

    const styles = {
      button: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        width: '100%',
        padding: '4px 8px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.16))',
        borderRadius: 6,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
      },
      panel: {
        marginTop: 6,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.16))',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.35))',
        font: 'inherit',
        fontSize: 12,
        lineHeight: 1.6,
        whiteSpace: 'pre-wrap',
      },
      anchorButton: {
        position: 'fixed',
        zIndex: 40,
        padding: '4px 10px',
        border: '1px solid ' + UNDERLINE_COLOR,
        borderRadius: 14,
        background: 'var(--dsw-alias-bg-layer-2, rgba(20,20,20,0.92))',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        boxShadow: '0 2px 8px rgba(0,0,0,0.35)',
      },
      annotationPanel: {
        position: 'fixed',
        zIndex: 45,
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-2, rgba(18,18,18,0.97))',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        lineHeight: 1.6,
        whiteSpace: 'pre-wrap',
        pointerEvents: 'auto',
        boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
      },
      segment: {
        position: 'fixed',
        zIndex: 30,
        // Four transparent pixels carrying a two-pixel bottom border. The geometry
        // was originally 3 + 1px, which measured a contrast of only 2.28 against the
        // light theme's white transcript — below the 3:1 that a UI component needs,
        // and the reason the mark read as "not eye-catching". 2px at the chosen
        // colour clears it in both themes; 3px starts to read as a rule rather than
        // an underline. The transparent part keeps a generous click target and lets
        // the visible line sit in the line gap rather than over the text.
        height: 4,
        boxSizing: 'border-box',
        borderBottom: `2px solid ${UNDERLINE_COLOR}`,
        background: 'transparent',
        cursor: 'pointer',
        pointerEvents: 'auto',
      },
      diagnostics: {
        position: 'fixed',
        right: 16,
        bottom: 16,
        zIndex: 50,
        width: 380,
        maxHeight: '60vh',
        overflow: 'auto',
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-2, rgba(18,18,18,0.96))',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        lineHeight: 1.6,
        whiteSpace: 'pre-wrap',
        pointerEvents: 'auto',
      },
      /**
       * The annotation index, opened from the sidebar entry.
       *
       * Bottom-RIGHT, not bottom-left: the left column is the workspace and session tree, and a
       * panel anchored there covers the thing the reader uses to navigate between sessions. The
       * right side is transcript, which the panel is allowed to overlap because opening it is a
       * deliberate act.
       *
       * It also replaced a floating badge that was `fixed` at `bottom: 16` on the left and landed
       * on the harness's own settings button — an overlay covering a control it does not own is a
       * layout bug, and a panel that only exists while open cannot repeat it.
       */
      indexPanel: {
        position: 'fixed',
        right: 16,
        bottom: 64,
        zIndex: 55,
        width: 320,
        maxHeight: '60vh',
        display: 'flex',
        flexDirection: 'column',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.2))',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-2, rgba(18,18,18,0.96))',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        boxShadow: '0 12px 36px rgba(0,0,0,0.45)',
        pointerEvents: 'auto',
        overflow: 'hidden',
      },
      indexHeader: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        padding: '8px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.15))',
        fontWeight: 600,
      },
      indexClose: {
        flex: 'none',
        width: 22,
        height: 22,
        padding: 0,
        border: 'none',
        borderRadius: 4,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 14,
        lineHeight: 1,
        cursor: 'pointer',
      },
      indexList: {
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
      },
      indexRow: {
        display: 'flex',
        alignItems: 'stretch',
        borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.08))',
      },
      /** The open action. One control per job: this one never deletes. */
      indexOpen: {
        flex: '1 1 auto',
        minWidth: 0,
        display: 'block',
        textAlign: 'left',
        padding: '7px 10px',
        border: 'none',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
      },
      /** The delete action, visually quiet until it is the thing being asked about. */
      indexDelete: {
        flex: 'none',
        alignSelf: 'stretch',
        padding: '0 10px',
        border: 'none',
        borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.08))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 11,
        opacity: 0.55,
        cursor: 'pointer',
      },
      /** Confirming: the same button, now unmistakable. */
      indexDeleteArmed: {
        flex: 'none',
        alignSelf: 'stretch',
        padding: '0 10px',
        border: 'none',
        borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.08))',
        background: 'var(--dsw-alias-state-error-primary, #ec1313)',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 11,
        fontWeight: 600,
        cursor: 'pointer',
      },
      indexQuote: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: 12,
      },
      indexMeta: {
        marginTop: 2,
        fontSize: 11,
        opacity: 0.7,
      },
      indexEmpty: {
        padding: '14px 12px',
        lineHeight: 1.7,
        opacity: 0.8,
      },
      // ── the settings section ──────────────────────────────────────────────
      settings: {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        fontSize: 12,
        lineHeight: 1.6,
      },
      settingsIntro: {
        margin: 0,
        opacity: 0.75,
      },
      settingsLine: {
        display: 'flex',
        gap: 8,
      },
      settingsLabel: {
        flex: 'none',
        minWidth: 72,
        opacity: 0.65,
      },
      settingsValue: {
        minWidth: 0,
        overflowWrap: 'anywhere',
        fontVariantNumeric: 'tabular-nums',
      },
      settingsActions: {
        display: 'flex',
        gap: 8,
        marginTop: 4,
      },
      settingsButton: {
        width: 'auto',
        padding: '3px 10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.25))',
        borderRadius: 6,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      settingsLog: {
        marginTop: 6,
        padding: 8,
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.15))',
        borderRadius: 6,
        maxHeight: 180,
        overflowY: 'auto',
        whiteSpace: 'pre-wrap',
        fontSize: 11,
        opacity: 0.8,
      },
      settingsSubhead: {
        marginTop: 10,
        fontWeight: 600,
      },
      settingsAnchor: {
        paddingTop: 6,
        marginTop: 6,
        borderTop: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.1))',
      },
      settingsMuted: {
        fontSize: 11,
        opacity: 0.65,
        overflowWrap: 'anywhere',
      },
      // ── the side thread ───────────────────────────────────────────────────
      // Deliberately hard-coded black/white rather than theme aliases: the popup
      // is an independent reading surface, and it must look the same in the light
      // theme as in the dark one instead of inheriting a palette that makes the
      // streamed answer harder to read than the transcript behind it.
      popup: {
        position: 'fixed',
        zIndex: 60,
        display: 'flex',
        flexDirection: 'column',
        background: '#000000',
        color: '#ffffff',
        border: '1px solid #ffffff',
        borderRadius: 8,
        boxShadow: '0 10px 40px rgba(0,0,0,0.65)',
        font: 'inherit',
        fontSize: 13,
        lineHeight: 1.7,
        pointerEvents: 'auto',
        // Border-box, so `width: 380` means 380px on screen. With the default
        // content-box the 1px border was silently added on top, which made the
        // resize math (`width = clientX - x`) two pixels off and put the right edge
        // slightly past the pointer.
        boxSizing: 'border-box',
        overflow: 'hidden',
      },
      popupHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '6px 8px',
        borderBottom: '1px solid rgba(255,255,255,0.35)',
        background: '#000000',
        cursor: 'move',
        userSelect: 'none',
      },
      popupTitle: {
        flex: 1,
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: 12,
        color: '#ffffff',
      },
      popupIconButton: {
        flex: 'none',
        width: 22,
        height: 22,
        padding: 0,
        border: '1px solid rgba(255,255,255,0.5)',
        borderRadius: 4,
        background: '#000000',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 12,
        lineHeight: 1,
        cursor: 'pointer',
      },
      popupBody: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '8px 10px',
        overflowY: 'auto',
        maxHeight: '52vh',
      },
      /**
       * The body once the popup has an explicit height.
       *
       * A dragged popup owns its height, so the body fills whatever the reader chose
       * instead of capping itself at 52vh. `minHeight: 0` is required: a flex child
       * defaults to `min-height: auto`, which would refuse to shrink below its content
       * and defeat the overflow.
       */
      popupBodyFill: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '8px 10px',
        overflowY: 'auto',
        flex: '1 1 auto',
        minHeight: 0,
      },
      /**
       * The drag handle's TARGET, bottom-right.
       *
       * A deliberate hit zone rather than CSS `resize: both`: that needs `overflow`
       * the popup does not have, and it cannot be clamped to the viewport.
       *
       * The target is 26px so the corner can be grabbed without aim, but it is padded
       * 5px away from the actual corner: the popup clips itself with `borderRadius: 8`
       * and `overflow: hidden`, and the clipped sliver accepts no pointer events at
       * all. Padding keeps the drawn grip — and the click — inside the rounded corner.
       */
      resizeHandle: {
        position: 'absolute',
        right: 0,
        bottom: 0,
        width: 26,
        height: 26,
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'flex-end',
        padding: '0 5px 5px 0',
        cursor: 'nwse-resize',
        touchAction: 'none',
      },
      /** What the reader actually sees in that corner: three drawn diagonal strokes. */
      resizeGrip: {
        width: 12,
        height: 12,
        borderRadius: 2,
        backgroundImage: 'repeating-linear-gradient(135deg, rgba(255,255,255,0.55) 0 1.5px, transparent 1.5px 4.5px)',
        opacity: 0.55,
        pointerEvents: 'none',
      },
      /**
       * The width-only handle on the right edge of a minimized popup.
       *
       * Minimized, the popup IS its title bar: height means nothing, but width still
       * decides how much of a long quote fits, so that one axis stays draggable.
       */
      widthHandle: {
        position: 'absolute',
        right: 0,
        top: 0,
        // Exactly the header's own 8px right padding, so it never covers the close
        // button that ends where that padding begins.
        width: 8,
        height: '100%',
        cursor: 'ew-resize',
        touchAction: 'none',
      },
      /** What one round cost. Dim and small: it is reference, not the content. */
      usageLine: {
        marginTop: 4,
        fontSize: 10.5,
        color: 'rgba(255,255,255,0.45)',
        fontVariantNumeric: 'tabular-nums',
        userSelect: 'none',
      },
      /** The chooser shown when more than one annotation is stacked at the click. */
      chooser: {
        position: 'fixed',
        zIndex: 70,
        minWidth: 200,
        maxWidth: 320,
        padding: 6,
        border: '1px solid #ffffff',
        borderRadius: 6,
        background: '#000000',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 12,
        boxShadow: '0 8px 28px rgba(0,0,0,0.6)',
        pointerEvents: 'auto',
      },
      chooserItem: {
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '4px 6px',
        border: '1px solid transparent',
        borderRadius: 4,
        background: 'transparent',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      contextBox: {
        border: '1px solid rgba(255,255,255,0.4)',
        borderRadius: 6,
        padding: '6px 8px',
        background: '#0a0a0a',
      },
      contextText: {
        maxHeight: 120,
        overflowY: 'auto',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontSize: 12,
        color: 'rgba(255,255,255,0.78)',
      },
      contextLabel: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
        marginBottom: 4,
        fontSize: 11,
        color: 'rgba(255,255,255,0.6)',
      },
      /** The four context kinds, as a compact segmented control. */
      contextKinds: {
        display: 'inline-flex',
        gap: 2,
      },
      contextKind: {
        padding: '1px 6px',
        border: '1px solid rgba(255,255,255,0.22)',
        borderRadius: 4,
        background: 'transparent',
        color: 'rgba(255,255,255,0.72)',
        font: 'inherit',
        fontSize: 11,
        cursor: 'pointer',
      },
      contextKindActive: {
        padding: '1px 6px',
        border: '1px solid rgba(255,255,255,0.6)',
        borderRadius: 4,
        background: 'rgba(255,255,255,0.14)',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 11,
        fontWeight: 600,
        cursor: 'pointer',
      },
      contextMeta: {
        fontSize: 10,
        color: 'rgba(255,255,255,0.5)',
      },
      /** The pasted-material editor. Resizable by the reader, because a document is not a line. */
      contextEditor: {
        width: '100%',
        minHeight: 72,
        maxHeight: 260,
        marginTop: 4,
        padding: '6px 8px',
        border: '1px solid rgba(255,255,255,0.28)',
        borderRadius: 4,
        background: '#000000',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 12,
        lineHeight: 1.6,
        resize: 'vertical',
        boxSizing: 'border-box',
      },
      /** The onion: an 上文 count, the fixed 此段, and a 下文 count. */
      onion: {
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      },
      onionRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
      },
      onionLabel: {
        fontSize: 11,
        color: 'rgba(255,255,255,0.6)',
        minWidth: 28,
      },
      /** The anchor's own block: shown, never editable, and visually the pivot of the three. */
      onionFixed: {
        padding: '4px 6px',
        border: '1px solid rgba(255,255,255,0.35)',
        borderRadius: 4,
        background: 'rgba(255,255,255,0.06)',
      },
      /** The clickable block list for one side of the onion. */
      onionList: {
        display: 'flex',
        flexDirection: 'column',
        // The list itself must not shrink either: it is a scroll container of fixed height.
        flex: '0 0 auto',
        gap: 2,
        maxHeight: 132,
        overflowY: 'auto',
        padding: '2px',
        border: '1px solid rgba(255,255,255,0.16)',
        borderRadius: 4,
      },
      /** One block, not selected: quiet, ellipsised, one line. */
      onionBlock: {
        display: 'block',
        width: '100%',
        // Fixed height and no shrinking: this is a scrolling list. Left to flex's defaults, a
        // hundred candidates inside a 132px column each compress to a fraction of a pixel and the
        // text overlaps into an unreadable smear — the list looked empty when in fact it was full.
        flex: '0 0 auto',
        height: 20,
        boxSizing: 'border-box',
        textAlign: 'left',
        padding: '0 6px',
        border: '1px solid transparent',
        borderRadius: 3,
        background: 'transparent',
        color: 'rgba(255,255,255,0.62)',
        font: 'inherit',
        fontSize: 11,
        lineHeight: '18px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        cursor: 'pointer',
      },
      /** One block, included in the material: the reader can see exactly where their context starts. */
      onionBlockSelected: {
        display: 'block',
        width: '100%',
        flex: '0 0 auto',
        height: 20,
        boxSizing: 'border-box',
        textAlign: 'left',
        padding: '0 6px',
        border: '1px solid rgba(255,255,255,0.45)',
        borderRadius: 3,
        background: 'rgba(255,255,255,0.14)',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 11,
        lineHeight: '18px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        cursor: 'pointer',
      },
      messageUser: {
        alignSelf: 'flex-end',
        maxWidth: '88%',
        padding: '4px 8px',
        border: '1px solid rgba(255,255,255,0.5)',
        borderRadius: 6,
        background: '#000000',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontSize: 12.5,
      },
      messageAssistant: {
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        color: '#ffffff',
      },
      /**
       * The wrapper around a Markdown-rendered answer.
       *
       * Deliberately WITHOUT `white-space: pre-wrap`. The plain-text fallback needs
       * it, but MarkdownText lays out its own blocks, and `white-space` is
       * inherited: keeping it would turn the soft line breaks inside a Markdown
       * paragraph into hard ones, so the answer would look different from the same
       * text in the transcript.
       */
      messageAssistantMarkdown: {
        wordBreak: 'break-word',
        color: '#ffffff',
      },
      popupFooter: {
        borderTop: '1px solid rgba(255,255,255,0.35)',
        padding: '6px 8px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        background: '#000000',
      },
      popupInput: {
        width: '100%',
        boxSizing: 'border-box',
        resize: 'vertical',
        minHeight: 46,
        maxHeight: 160,
        padding: '5px 7px',
        border: '1px solid rgba(255,255,255,0.5)',
        borderRadius: 6,
        background: '#000000',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 12.5,
      },
      popupActions: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        flexWrap: 'wrap',
      },
      popupNote: {
        fontSize: 11,
        color: 'rgba(255,255,255,0.7)',
        flex: 1,
        minWidth: 0,
      },
      popupError: {
        fontSize: 11.5,
        color: '#ffb4b4',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      popupButton: {
        padding: '3px 10px',
        border: '1px solid #ffffff',
        borderRadius: 5,
        background: '#000000',
        color: '#ffffff',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      popupButtonQuiet: {
        padding: '3px 10px',
        border: '1px solid rgba(255,255,255,0.45)',
        borderRadius: 5,
        background: '#000000',
        color: 'rgba(255,255,255,0.8)',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
    }

    /**
     * One side thread.
     *
     * The rendered messages mirror the stored rounds, with exactly one exception:
     * the round currently streaming, plus a failed round whose answer exists but
     * could not be saved (its text stays readable and is labelled as unsaved, so a
     * generated answer is never silently thrown away). Both are marked, and the
     * next question drops them — see `dropUncommitted`.
     *
     * @param props - the window, plus `onSend`/`onStop`/`onClose`/`onMove`/`onInput`/`onToggleMinimize`/`onDropContext`/`onDelete`.
     * @returns the popup element.
     */
    /**
     * Keeps one bad render from taking the whole overlay with it.
     *
     * There is no error boundary above this plugin: `shell.overlay` renders whatever the
     * plugin returns, and React unmounts that entire subtree when a child throws during
     * render. On DSH 0.2 exactly that happened — the answer renderer rejected a prop it
     * no longer accepted, the popup threw, and every annotation on the page vanished with
     * it: no underlines, no create button, and no way back except a reload.
     *
     * This confines the damage to the one panel. The reader sees the failure where the
     * answer would have been, the rest of the overlay keeps working, and the message also
     * goes to the diagnostics card so it can be reported without opening devtools.
     *
     * The error clears when the thread advances (`resetKey`), so a transient renderer
     * failure cannot poison a conversation forever.
     */
    class AnswerBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error: error }
      }

      componentDidCatch(error) {
        if (typeof this.props.onError === 'function') this.props.onError(error)
      }

      componentDidUpdate(previous) {
        if (this.state.error !== null && previous.resetKey !== this.props.resetKey) {
          this.setState({ error: null })
        }
      }

      render() {
        if (this.state.error === null) return this.props.children
        const detail = this.state.error && this.state.error.message ? this.state.error.message : String(this.state.error)
        return React.createElement('div', { style: styles.popupError },
          T('thread.renderFailed', { detail: detail }))
      }
    }

    function PopupWindow(props) {
      const entry = props.window
      const [confirmingDelete, setConfirmingDelete] = React.useState(false)
      const [gripActive, setGripActive] = React.useState(false)
      const bodyRef = React.useRef(null)
      const rootRef = React.useRef(null)

      // Follow the stream. Without this the newest tokens land below the fold and
      // a working answer looks like a stalled one.
      React.useEffect(() => {
        const node = bodyRef.current
        if (node !== null && node !== undefined) node.scrollTop = node.scrollHeight
      }, [entry.messages, entry.minimized])

      // Report the rendered height so the engine can keep the WHOLE window on screen:
      // the input box and the resize corner sit below the header, and a title bar that
      // fits is no use if the part you type into is off the bottom edge.
      //
      // No dependency array on purpose — it re-reports after every render, which is how
      // it picks up a longer answer, a wrapped paragraph or a resize. The engine ignores
      // a height it already has, so this settles after one pass. A minimized window
      // reports nothing: its stored height is the height it will be expanded to.
      React.useEffect(() => {
        if (entry.minimized) return
        const node = rootRef.current
        if (node === null || node === undefined) return
        const height = node.offsetHeight
        if (typeof height === 'number' && height > 0) props.onMeasured(entry.key, height)
      })

      const running = entry.status === 'running'

      /** Drag the window by its header. */
      const onHeaderPointerDown = (event) => {
        if (event.button !== 0) return
        // Without this the drag selects the title text instead of moving anything.
        event.preventDefault()
        const startX = event.clientX
        const startY = event.clientY
        const originX = entry.x
        const originY = entry.y
        const move = (moveEvent) => props.onMove(entry.key, originX + (moveEvent.clientX - startX), originY + (moveEvent.clientY - startY))
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      /**
       * Drag the bottom-right corner.
       *
       * Size comes from the pointer's distance to the popup's own top-left corner, so
       * a popup that was dragged near the right edge still resizes predictably rather
       * than inverting.
       */
      const onResizePointerDown = (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const originX = entry.x
        const originY = entry.y
        const move = (moveEvent) => props.onResize(entry.key, moveEvent.clientX - originX, moveEvent.clientY - originY)
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      /**
       * Drag the right edge of a minimized popup.
       *
       * Width only. Minimized, the popup is its title bar: a height would have no body
       * to fill, so this reports width alone and leaves the stored height untouched for
       * whenever the reader expands it again.
       */
      const onWidthPointerDown = (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const originX = entry.x
        const move = (moveEvent) => props.onResizeWidth(entry.key, moveEvent.clientX - originX)
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          setGripActive(false)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const onKeyDown = (event) => {
        // Enter sends, Shift+Enter is a newline: a multi-line question stays
        // possible without a modifier the reader has to be told about.
        if (event.key !== 'Enter' || event.shiftKey) return
        event.preventDefault()
        props.onSend(entry.key)
      }

      const header = React.createElement('div', { style: styles.popupHeader, onPointerDown: onHeaderPointerDown },
        React.createElement('div', { style: styles.popupTitle, title: entry.title }, `“${entry.title}”`),
        React.createElement('div', { style: { flex: 'none', fontSize: 11, color: 'rgba(255,255,255,0.6)' } },
          T('thread.rounds', { count: roundCount(entry.messages) })),
        React.createElement('button', {
          type: 'button',
          title: entry.minimized ? T('thread.expand') : T('thread.minimize'),
          style: styles.popupIconButton,
          onPointerDown: (event) => event.stopPropagation(),
          onClick: () => props.onToggleMinimize(entry.key),
        }, entry.minimized ? '▣' : '—'),
        React.createElement('button', {
          type: 'button',
          title: running ? T('thread.closeRunning') : T('thread.close'),
          style: styles.popupIconButton,
          onPointerDown: (event) => event.stopPropagation(),
          onClick: () => props.onClose(entry.key),
        }, '×'))

      if (entry.minimized) {
        return React.createElement('div', {
          style: { ...styles.popup, left: entry.x, top: entry.y, width: entry.width },
        }, header,
        React.createElement('div', {
          style: styles.widthHandle,
          title: T('thread.resizeWidth'),
          onPointerDown: onWidthPointerDown,
        }))
      }

      const body = []
      const contextLocked = entry.messages.length > 0
      const contextKind = entry.contextKind === undefined
        ? (entry.context === '' || entry.context === undefined ? 'none' : 'block')
        : entry.contextKind
      const contextChars = String(entry.context === undefined || entry.context === null ? '' : entry.context).length
      const previewOf = (text) => (text.length > 400 ? `${text.slice(0, 400)}…` : text)
      // The 上文 list reads in document order (farthest first) so the boundary the reader clicks
      // means "my material starts here"; 下文 stays nearest-first, so it means "it ends after this".
      // Both are the actual block texts, truncated for the row — the point of the list is that the
      // reader can see which blocks they are choosing, not just how many.
      const upNeighbours = (entry.neighbours && entry.neighbours.up) || []
      const downNeighbours = (entry.neighbours && entry.neighbours.down) || []
      const upDisplay = upNeighbours.slice().reverse()
      const downDisplay = downNeighbours.slice()
      const upCount = entry.upCount || 0
      const downCount = entry.downCount || 0
      const snippetOf = (text) => {
        const flat = String(text).replace(/\s+/g, ' ').trim()
        // A row that renders nothing is indistinguishable from a list that failed to populate, and
        // that ambiguity has already cost two rounds of guessing. Visible placeholder until the
        // cause is known: if the reader sees 【空块】, the boundary-finding worked and the text did
        // not; if the list is empty, the anchor was never matched at all.
        if (flat === '') return `【空块 ${String(text).length} 字】`
        return flat.length > 56 ? `${flat.slice(0, 56)}…` : flat
      }
      /**
       * The region label, with the count and the scope it was counted in.
       *
       * The scope marker is not decoration: whether the onion stopped at this turn or fell back to
       * the whole transcript depends on a DOM attribute, and the reader (and anyone debugging
       * this) should be able to see which happened instead of inferring it from the count.
       */
      const withCount = (label, count, scoped) => `${label} (${count}) · ${scoped ? T('thread.region.thisTurn') : T('thread.region.wholeThread')}`
      if (contextKind === 'none' && contextLocked) {
        body.push(React.createElement('div', { key: 'context', style: styles.contextBox },
          React.createElement('div', { style: styles.contextLabel },
            React.createElement('span', null, T('thread.contextFrozen')),
            React.createElement('span', { style: styles.contextMeta }, T('thread.kind.none')))))
      } else {
        body.push(React.createElement('div', { key: 'context', style: styles.contextBox },
          React.createElement('div', { style: styles.contextLabel },
            React.createElement('span', null, contextLocked ? T('thread.contextFrozen') : T('thread.contextLabel')),
            contextLocked
              // Once a round commits the material is part of the prefix, so this row reports what
              // was used instead of offering to change it: editing it then would only make the
              // request disagree with the stored annotation.
              ? React.createElement('span', { style: styles.contextMeta },
                `${T(`thread.kind.${contextKind}`)} · ${T('thread.contextChars', { count: contextChars })}`)
              : React.createElement('span', { style: styles.contextKinds },
                ['sentence', 'block', 'none', 'custom'].map((option) => React.createElement('button', {
                  key: option,
                  type: 'button',
                  style: option === contextKind ? styles.contextKindActive : styles.contextKind,
                  onClick: () => props.onSetContextKind(entry.key, option),
                }, T(`thread.kind.${option}`))))),
          !contextLocked && contextKind === 'custom'
            ? React.createElement('div', { style: styles.onion },
              // The selection is a list of the actual blocks, not a counter. A "+" would tell the
              // reader how many blocks they added but not *which* ones — and the only question that
              // matters here is "how far up does my material start". Clicking a block answers it
              // concretely: everything from that block down to 此段 is included, and the included
              // rows are highlighted.
              React.createElement('div', { style: styles.onionLabel }, withCount(T('thread.region.up'), upDisplay.length, Boolean(entry.neighbours && entry.neighbours.scoped))),
              React.createElement('div', { style: styles.contextMeta }, T('thread.region.pick')),
              upDisplay.length === 0
                ? React.createElement('div', { style: styles.contextMeta }, T('thread.region.noNeighbour'))
                : React.createElement('div', { style: styles.onionList },
                  React.createElement('button', {
                    type: 'button',
                    style: upCount === 0 ? styles.onionBlockSelected : styles.onionBlock,
                    onClick: () => props.onContextSpan(entry.key, 0, downCount),
                  }, T('thread.region.none')),
                  upDisplay.map((text, index) => React.createElement('button', {
                    key: `up${index}`,
                    type: 'button',
                    title: text,
                    style: index >= upDisplay.length - upCount ? styles.onionBlockSelected : styles.onionBlock,
                    onClick: () => props.onContextSpan(entry.key, upDisplay.length - index, downCount),
                  }, snippetOf(text)))),
              React.createElement('div', { style: styles.onionLabel }, T('thread.region.here')),
              React.createElement('div', { style: styles.onionFixed },
                React.createElement('div', { style: styles.contextText },
                  React.createElement(renderers.Question, { text: entry.paragraph || '' }))),
              React.createElement('div', { style: styles.onionLabel }, withCount(T('thread.region.down'), downDisplay.length, Boolean(entry.neighbours && entry.neighbours.scoped))),
              downDisplay.length === 0
                ? React.createElement('div', { style: styles.contextMeta }, T('thread.region.noNeighbour'))
                : React.createElement('div', { style: styles.onionList },
                  React.createElement('button', {
                    type: 'button',
                    style: downCount === 0 ? styles.onionBlockSelected : styles.onionBlock,
                    onClick: () => props.onContextSpan(entry.key, upCount, 0),
                  }, T('thread.region.none')),
                  downDisplay.map((text, index) => React.createElement('button', {
                    key: `down${index}`,
                    type: 'button',
                    title: text,
                    style: index < downCount ? styles.onionBlockSelected : styles.onionBlock,
                    onClick: () => props.onContextSpan(entry.key, upCount, index + 1),
                  }, snippetOf(text)))),
              React.createElement('div', { style: styles.contextMeta },
                T('thread.customCount', { count: contextChars })
                  + (contextChars > CUSTOM_COSTLY_CHARS ? ` · ${T('thread.customCostly')}` : '')))
            : null,
          contextKind !== 'custom' && entry.context !== '' && entry.context !== undefined
            ? React.createElement('div', { style: styles.contextText },
              React.createElement(renderers.Question, { text: contextLocked ? previewOf(entry.context) : entry.context }))
            : null,
        ))
      }

      entry.messages.forEach((message, index) => {
        if (message.role === 'user') {
          body.push(React.createElement('div', { key: `m${index}`, style: styles.messageUser },
            React.createElement(renderers.Question, { text: message.text })))
          return
        }
        const unsaved = message.status === 'failed'
        const streaming = message.status === 'streaming'
        // The wrapper style depends on the renderer: the plain-text fallback needs
        // `pre-wrap`, a Markdown answer must not inherit it.
        const wrapper = renderers.markdown ? styles.messageAssistantMarkdown : styles.messageAssistant
        body.push(React.createElement('div', {
          key: `m${index}`,
          style: unsaved ? { ...wrapper, border: '1px dashed rgba(255,255,255,0.5)', borderRadius: 6, padding: '4px 8px' } : wrapper,
        },
        message.text === '' && streaming
          ? React.createElement('span', { style: { opacity: 0.6 } }, T('thread.generating'))
          : React.createElement(renderers.Answer, {
            // `streaming` tells the renderer to keep fences and TeX plain and to
            // parse only the tail; the settled pass then swaps in highlighting and
            // KaTeX. Both label objects are stable module-level constants for the same
            // reason — a new identity drops the streaming cache.
            //
            // `labels` is the 0.2 shape, `codeLabels` the 0.1 one. Sending both is not
            // belt-and-braces for its own sake: 0.2 renamed the prop, and a renderer that
            // receives neither throws instead of falling back.
            text: message.text,
            streaming: streaming,
            labels: MARKDOWN_LABELS,
            codeLabels: CODE_LABELS,
          }),
        unsaved
          ? React.createElement('div', { key: 'unsaved', style: { ...styles.popupError, marginTop: 4 } },
            T('thread.unsaved', { reason: message.error === null || message.error === undefined ? '' : `: ${message.error}` }))
          : null,
        // What this round cost, and only when the provider actually reported it.
        // `formatUsage` returns null for anything unusable, so an unreported round
        // shows nothing at all rather than a row of zeros.
        formatUsage(message.usage) === null
          ? null
          : React.createElement('div', { key: 'usage', style: styles.usageLine, title: T('thread.usageHint') },
            formatUsage(message.usage, usageCopy()))))
      })

      const actions = [
        React.createElement('button', {
          key: 'primary',
          type: 'button',
          style: styles.popupButton,
          onClick: () => (running ? props.onStop(entry.key) : props.onSend(entry.key)),
        }, running ? T('thread.stop') : entry.status === 'failed' ? T('thread.retry') : T('thread.send')),
        React.createElement('button', {
          key: 'delete',
          type: 'button',
          disabled: entry.annotationId === null,
          title: entry.annotationId === null ? T('thread.deleteUnavailable') : T('thread.deleteHint'),
          style: entry.annotationId === null ? { ...styles.popupButtonQuiet, opacity: 0.45, cursor: 'default' } : styles.popupButtonQuiet,
          onClick: () => {
            if (entry.annotationId === null) return
            if (!confirmingDelete) {
              setConfirmingDelete(true)
              return
            }
            setConfirmingDelete(false)
            props.onDelete(entry.key, entry.annotationId)
          },
        }, confirmingDelete ? T('thread.deleteConfirm') : T('thread.delete')),
        React.createElement('div', { key: 'note', style: styles.popupNote },
          running
            ? (entry.joined === true ? T('thread.generatingJoined') : T('thread.generating'))
            : entry.truncated === true
              ? T('thread.truncated')
              : T('thread.saved', { count: roundCount(entry.messages) })),
      ]

      const footer = React.createElement('div', { style: styles.popupFooter },
        entry.error !== null && entry.error !== undefined
          ? React.createElement('div', { style: styles.popupError }, entry.error)
          : null,
        React.createElement('textarea', {
          style: styles.popupInput,
          value: entry.input,
          placeholder: running ? T('thread.placeholderRunning') : T('thread.placeholder'),
          onChange: (event) => props.onInput(entry.key, event.target.value),
          onKeyDown: onKeyDown,
        }),
        React.createElement('div', { style: styles.popupActions }, actions))

      return React.createElement('div', {
        ref: rootRef,
        // `POPUP_TOKENS` rides on the popup root, not on a body wrapper: the
        // pinned values must reach everything inside, and custom properties
        // inherit, so the nearest declaration wins for every descendant.
        style: {
          ...styles.popup,
          ...POPUP_TOKENS,
          left: entry.x,
          top: entry.y,
          width: entry.width,
          // `null` height keeps the content-driven sizing the popup has always had.
          // Only a reader who dragged the corner gets a fixed height.
          ...entry.height === null || entry.height === undefined ? {} : { height: entry.height },
        },
      }, header,
      React.createElement(AnswerBoundary, {
        onError: (error) => props.onRenderError(entry.key, error),
        resetKey: entry.messages.length,
      },
      React.createElement('div', { ref: bodyRef, style: entry.height === null || entry.height === undefined ? styles.popupBody : styles.popupBodyFill }, body)),
      footer,
      React.createElement('div', {
        style: styles.resizeHandle,
        title: T('thread.resize'),
        onPointerDown: onResizePointerDown,
        // The grip is always drawn; hovering says "yes, this one" without moving
        // anything, which is the cheapest way to make a corner feel reachable.
        onPointerEnter: () => setGripActive(true),
        onPointerLeave: () => setGripActive(false),
      }, React.createElement('div', {
        style: gripActive ? { ...styles.resizeGrip, opacity: 0.95 } : styles.resizeGrip,
        'aria-hidden': 'true',
      })))
    }

    /**
     * The overlay: a click-through layer holding the floating create button, the
     * underline segments, the status badge, the side threads and the diagnostics
     * card.
     *
     * `shell.overlay` is additive and click-through until an entry opts into
     * pointer events, so only the interactive children set `pointerEvents`.
     *
     * @param props - `{ store, onCapture, onOpenThread, onOpenAnnotation, onToggleIndex, onReveal, ... }`.
     * @returns the overlay element.
     */
    function Overlay(props) {
      const [state, setState] = React.useState(props.store.get())
      React.useEffect(() => props.store.subscribe(() => setState(props.store.get())), [props.store])

      const segments = state.segments || []
      const candidate = state.candidate
      const windows = state.windows || []
      const diagnostics = state.diagnostics || { lines: [] }

      return React.createElement(
        React.Fragment,
        null,
        segments.map((segment, index) => React.createElement('div', {
          key: segment.key || index,
          // The title names which annotation this line belongs to, and says so
          // explicitly when several share the line — otherwise two stacked lines are
          // indistinguishable until you click one.
          title: segment.stack !== undefined && segment.stack.length > 1
            ? `${segment.title} · ${T('chooser.stacked', { count: segment.stack.length })}`
            : segment.title,
          style: {
            ...styles.segment,
            left: segment.left,
            width: segment.width,
            // 4px per layer: the 2px line plus a 2px gap, so the boxes of stacked
            // underlines ABUT rather than overlap. At 3px the layer above covered the
            // bottom pixel of the visible line below it and stole that click.
            top: segment.top + segment.layer * 4,
          },
          onClick: () => props.onOpenAnnotation(segment.annotationId, segment),
        })),
        // The side threads. Several may be open at once: a reader comparing two
        // concepts in one answer should not have to close one to open the other.
        windows.map((entry) => React.createElement(PopupWindow, {
          key: entry.key,
          window: entry,
          onSend: props.onSend,
          onStop: props.onStop,
          onClose: props.onClose,
          onMove: props.onMove,
          onResize: props.onResize,
          onResizeWidth: props.onResizeWidth,
          onMeasured: props.onMeasured,
          onRenderError: props.onRenderError,
          onInput: props.onInput,
          onToggleMinimize: props.onToggleMinimize,
          onSetContextKind: props.onSetContextKind,
          onContextSpan: props.onContextSpan,
          onDelete: props.onDeleteAnnotation,
        })),
        // Which of the stacked annotations the reader meant. Only shown when there is
        // more than one, so the ordinary one-underline click stays a single click.
        state.chooser === null || state.chooser === undefined
          ? null
          : React.createElement('div', {
            style: {
              ...styles.chooser,
              left: Math.min(Math.max(8, state.chooser.left), Math.max(8, window.innerWidth - 330)),
              top: Math.min(Math.max(8, state.chooser.top), Math.max(8, window.innerHeight - 160)),
            },
          },
          React.createElement('div', { style: { padding: '2px 6px 4px', color: 'rgba(255,255,255,0.55)', fontSize: 11 } },
            T('chooser.title', { count: state.chooser.ids.length })),
          state.chooser.ids.map((id) => {
            const annotation = (state.annotations || []).find((candidateAnnotation) => candidateAnnotation.id === id)
            const quote = annotation === undefined ? id : annotation.anchor.quote
            const rounds = annotation === undefined ? 0 : annotation.rounds.length
            return React.createElement('button', {
              key: id,
              type: 'button',
              style: styles.chooserItem,
              onMouseEnter: (event) => { event.currentTarget.style.background = 'rgba(255,255,255,0.12)' },
              onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
              onClick: () => props.onChoose(id),
            }, T('chooser.item', { quote: quote.length > 24 ? `${quote.slice(0, 24)}…` : quote, rounds: rounds }))
          })),
        state.chooser === null || state.chooser === undefined
          ? null
          // A click anywhere else dismisses it: the chooser is a transient answer to
          // "which one?", not a mode.
          : React.createElement('div', {
            style: { position: 'fixed', inset: 0, zIndex: 69, background: 'transparent' },
            onClick: props.onDismissChooser,
          }),
        candidate !== null && candidate !== undefined && candidate.anchorRect !== null && candidate.anchorRect !== undefined
          ? React.createElement('button', {
            type: 'button',
            style: {
              ...styles.anchorButton,
              left: Math.max(8, candidate.anchorRect.right - 40),
              top: candidate.anchorRect.bottom + 6,
            },
            // Keep the selection alive: without this, pressing the button
            // collapses it before the click handler can read the anchor.
            onMouseDown: (event) => event.preventDefault(),
            onClick: props.onOpenThread,
          }, T('create.ask'))
          : null,
        state.index === true
          ? React.createElement(IndexPanel, {
            annotations: (state.annotations || []).filter((annotation) => annotation.revokedAt === null),
            drawn: segments,
            onReveal: props.onReveal,
            onDelete: props.onDelete,
            onClose: props.onToggleIndex,
          })
          : null,
      )
    }

    /**
     * A short "when" for an index row.
     *
     * Relative up to a week, then a plain date: "3 分钟前" is useful, "13 天前" is not — at that
     * distance the calendar date is what the reader is actually cross-referencing.
     *
     * @param createdAt - epoch milliseconds, as stored.
     * @returns the label, or an empty string when the value is unusable.
     */
    function whenLabel(createdAt) {
      if (typeof createdAt !== 'number' || !isFinite(createdAt)) return ''
      const minutes = Math.round((Date.now() - createdAt) / 60000)
      if (minutes < 1) return T('time.now')
      if (minutes < 60) return T('time.minutes', { count: minutes })
      const hours = Math.round(minutes / 60)
      if (hours < 24) return T('time.hours', { count: hours })
      const days = Math.round(hours / 24)
      if (days < 7) return T('time.days', { count: days })
      try {
        return new Date(createdAt).toLocaleDateString()
      } catch (error) {
        return ''
      }
    }

    /**
     * The session's annotations, as an index to jump from.
     *
     * This is the surface a reader wants behind the sidebar entry: what did I annotate here,
     * when, and where is it. The old destination was a diagnostics card, which answered a
     * question only its author had.
     *
     * Two honest states are carried through rather than hidden: an empty session explains the
     * gesture that creates the first annotation (which doubles as onboarding, since nothing
     * visible happens before it), and an annotation whose text is no longer rendered — usually
     * because the context was compacted — says so instead of silently doing nothing.
     *
     * Each row carries two separate controls: the row itself opens the discussion, and a delete
     * button removes it. Deleting used to be reachable only by walking back to the annotation in
     * the transcript, which is impossible for exactly the rows that need it most (the ones whose
     * text is no longer on the page). Confirmation is two-step, the same as in the popup.
     *
     * @param props - `{ annotations, drawn, onReveal, onDelete, onClose }`.
     * @returns the panel.
     */
    function IndexPanel(props) {
      const annotations = props.annotations || []
      const drawn = new Set((props.drawn || []).map((segment) => segment.annotationId))
      // Which row is asking "really?": one id, not a boolean, so a stray confirm cannot delete
      // a different annotation than the one the reader clicked.
      const [confirming, setConfirming] = React.useState(null)
      const rows = annotations
        .slice()
        .sort((left, right) => (right.createdAt || 0) - (left.createdAt || 0))
        .map((annotation) => {
          const quote = annotation.anchor.quote
          const shown = quote.length > 40 ? `${quote.slice(0, 40)}…` : quote
          const located = drawn.has(annotation.id)
          const asking = confirming === annotation.id
          return React.createElement('div', { key: annotation.id, style: styles.indexRow },
            // The open action keeps its own button: nesting it inside a clickable row would make
            // the delete button a click on the row too.
            React.createElement('button', {
              type: 'button',
              style: styles.indexOpen,
              title: quote,
              onClick: () => props.onReveal(annotation.id),
            },
            React.createElement('div', { style: styles.indexQuote }, shown),
            React.createElement('div', {
              style: located ? styles.indexMeta : { ...styles.indexMeta, color: 'rgba(255,255,255,0.45)' },
              // The hint only exists on rows that need it: a located row has nothing to explain,
              // and a tooltip on every row would be noise.
              title: located ? undefined : T('index.notLocatedHint'),
            },
            [T('index.rounds', { count: annotation.rounds.length }), whenLabel(annotation.createdAt), located ? '' : T('index.notLocated')]
              .filter((part) => part !== '')
              .join(' · '))),
            React.createElement('button', {
              type: 'button',
              style: asking ? styles.indexDeleteArmed : styles.indexDelete,
              title: T('index.deleteHint'),
              onClick: () => {
                if (!asking) {
                  setConfirming(annotation.id)
                  return
                }
                setConfirming(null)
                props.onDelete(annotation.id)
              },
            }, asking ? T('index.deleteConfirm') : T('index.delete')))
        })

      return React.createElement('div', { style: styles.indexPanel },
        React.createElement('div', { style: styles.indexHeader },
          React.createElement('span', null, T('index.title', { count: annotations.length })),
          React.createElement('button', {
            type: 'button',
            style: styles.indexClose,
            title: T('index.close'),
            onClick: () => props.onClose(),
          }, '×')),
        rows.length === 0
          ? React.createElement('div', { style: styles.indexEmpty }, T('index.empty'))
          : React.createElement('div', { style: styles.indexList }, rows))
    }

    /**
     * The sidebar action: the way into the annotation index.
     *
     * It used to open the diagnostics card, which was a developer surface behind the most
     * prominent entry point — the wrong destination for the click a reader actually makes. It
     * shows the count now, so the entry means "your annotations here" rather than "plugin loaded".
     *
     * @param props - `{ store, onToggleIndex }`.
     * @returns the sidebar entry.
     */
    function SidebarAction(props) {
      const [state, setState] = React.useState(props.store.get())
      React.useEffect(() => props.store.subscribe(() => setState(props.store.get())), [props.store])

      const live = (state.annotations || []).filter((annotation) => annotation.revokedAt === null)
      // No count when there is nothing to count: "批注 0" reads like a broken counter, and an
      // empty label is the honest statement that this session has no annotations yet.
      const label = live.length === 0 ? T('badge.idle') : T('badge.count', { count: live.length })
      const buttonProps = {
        type: 'button',
        onClick: () => props.onToggleIndex(),
        title: T('badge.hint'),
      }

      const button = primitives && primitives.Button
        ? React.createElement(primitives.Button, { ...buttonProps, style: styles.button }, label)
        : React.createElement('button', { ...buttonProps, style: styles.button }, label)

      return button
    }

    /**
     * The plugin's Settings section: what this plugin is doing, and where its data is.
     *
     * The diagnostics used to be a floating card toggled from the sidebar entry. That made the
     * most prominent control a developer surface, and it put a second panel over the page for a
     * question only its author asks. Settings is where a reader looks for "what is this plugin
     * doing", so the technical detail lives here, behind one more click and out of the way.
     *
     * Everything here is read-only except "copy", which builds a paste-ready report — the point
     * of the section is to make a bug report possible without devtools.
     *
     * @param props - `{ store, onCapture }`.
     * @returns the settings section content.
     */
    function SettingsSection(props) {
      const [state, setState] = React.useState(props.store.get())
      React.useEffect(() => props.store.subscribe(() => setState(props.store.get())), [props.store])
      const [copied, setCopied] = React.useState(false)

      const annotations = state.annotations || []
      const live = annotations.filter((annotation) => annotation.revokedAt === null)
      const segments = state.segments || []
      const windows = state.windows || []
      const candidate = state.candidate
      const lines = (state.diagnostics && state.diagnostics.lines) || []
      const missing = annotations.length - live.length

      const line = (label, value) => React.createElement('div', { style: styles.settingsLine },
        React.createElement('span', { style: styles.settingsLabel }, label),
        React.createElement('span', { style: styles.settingsValue }, value))

      const report = [
        `dsh-inline-annotations`,
        `session: ${state.sessionId || '(none)'}`,
        `renderer: ${renderers.markdown ? 'MarkdownText' : 'plain text'}`,
        `annotations: ${live.length} live${missing > 0 ? `, ${missing} deleted` : ''}`,
        `segments: ${segments.length}`,
        `windows: ${windows.length}`,
        `storage: ${state.storagePath || '(not reported)'}`,
        `resolution: ${state.resolution || '(not requested)'}`,
        ...(lines.length > 0 ? ['', 'log:', ...lines] : []),
      ].join('\n')

      const copy = () => {
        const done = () => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        }
        try {
          void navigator.clipboard.writeText(report).then(done, done)
        } catch (error) {
          done()
        }
      }

      return React.createElement('div', { style: styles.settings },
        React.createElement('p', { style: styles.settingsIntro }, T('settings.intro')),
        line(T('settings.session'), state.sessionId || T('settings.none')),
        // Only the branch that changes behaviour is reported. `MessageText` went unreported on
        // purpose: it is used for questions, and a question must stay literal anyway, so its
        // absence is the designed path rather than a defect — reporting it made a healthy plugin
        // look broken on the one screen a reader opens when something is wrong.
        line(T('settings.renderer'), renderers.markdown
          ? T('settings.rendererMarkdown')
          : T('settings.rendererPlain')),
        line(T('settings.annotations'), `${live.length}${missing > 0 ? ` (+${missing})` : ''}`),
        line(T('settings.segments'), String(segments.length)),
        line(T('settings.windows'), String(windows.length)),
        line(T('settings.storage'), state.storagePath || T('settings.notReported')),
        line(T('settings.resolution'), state.resolution || T('settings.notRequested')),
        candidate
          ? React.createElement('button', {
            type: 'button',
            style: styles.settingsButton,
            onClick: props.onCapture,
          }, T('settings.rereadSelection'))
          : null,
        React.createElement('div', { style: styles.settingsActions },
          React.createElement('button', { type: 'button', style: styles.settingsButton, onClick: copy },
            copied ? T('settings.copied') : T('settings.copyReport'))),
        lines.length > 0
          ? React.createElement('div', { style: styles.settingsLog }, lines.join('\n'))
          : null,
        // The per-anchor detail that used to sit in the card: it answers "resolution said
        // resolved, so why is there no underline", which is exactly the support question.
        React.createElement('div', { style: styles.settingsSubhead }, T('settings.anchors')),
        live.length === 0
          ? React.createElement('div', { style: styles.settingsMuted }, T('settings.noAnchors'))
          : live.map((annotation) => {
            const drawn = segments.some((segment) => segment.annotationId === annotation.id)
            const range = annotation.anchor.start === null
              ? T('settings.rangeMissing')
              : `${annotation.anchor.start}-${annotation.anchor.end}`
            const message = annotation.anchor.msgId === null
              ? T('settings.noMsgId')
              : String(annotation.anchor.msgId).slice(0, 8)
            return React.createElement('div', { key: annotation.id, style: styles.settingsAnchor },
              React.createElement('div', null, `${JSON.stringify(annotation.anchor.quote).slice(0, 40)} · ${T('index.rounds', { count: annotation.rounds.length })}`),
              React.createElement('div', { style: styles.settingsMuted },
                `${annotation.anchor.resolution} · ${message} · ${range} · block ${annotation.anchor.blockHash} · ${drawn ? T('settings.drawn') : T('settings.notDrawn')}`))
          }))
    }

    /**
     * Client plugin entry: start the engine and contribute both slots.
     *
     * @param ctx - the client cordis context.
     */
    function apply(ctx) {
      const store = createStore({
        sessionId: null,
        annotations: [],
        segments: [],
        candidate: null,
        resolution: null,
        diagnostics: { lines: [] },
        /**
         * Where the Host says the annotation data lives.
         *
         * Reported, never configured: DSH's storage facility gives a domain a backend, and
         * the JSON backend owns one root for the whole process, so the plugin cannot choose
         * a directory. Showing the resolved path is the honest version of that answer.
         */
        storagePath: null,
        /**
         * Whether the annotation index panel is open.
         *
         * The panel replaced a floating badge that sat on the harness's own settings button,
         * and it replaced the diagnostics card as the sidebar entry's destination. It is a
         * flat boolean because there is only one index, for the session on screen.
         */
        index: false,
        /** The open side threads. Several may be open at once. */
        windows: [],
        /** `{ ids, left, top }` while the reader is choosing among stacked annotations. */
        chooser: null,
        /** Bumped on a language switch so the copy re-renders. */
        copyRevision: 0,
      })

      let state = store.get()
      const patch = (next) => {
        state = { ...state, ...next }
        store.set(state)
      }
      const note = (line) => {
        patch({ diagnostics: { lines: [...state.diagnostics.lines, line].slice(-40) } })
      }

      // The carrier is the plugin's own HTTP route, not `ctx.remote.*`. A Typert
      // Remote cannot reach a browser from an out-of-tree plugin: the client face
      // mounts only strict *generated* contributions, which are produced inside
      // the harness repository.
      const rpc = async (method, payload) => {
        const response = await fetch(RPC_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method: method, payload: payload === undefined ? {} : payload }),
        })
        let body = null
        try {
          body = await response.json()
        } catch (error) {
          body = null
        }
        if (body === null || body.ok !== true) {
          const detail = body !== null && body.error ? `${body.error.code}: ${body.error.message}` : `HTTP ${response.status}`
          throw new Error(`rpc ${method} failed — ${detail}`)
        }
        return body.value
      }

      /** Store subscriptions this plugin opened; drained when the page unloads. */
      const storeStops = []

      /**
       * Read a service by name without declaring it as a dependency.
       *
       * `inject` cannot be used for the optional ones: a service that never arrives in
       * `inject` is a BOOT FAILURE for the whole harness, which is far worse than a
       * missing convenience. So optional services are looked up when they are needed and
       * their absence is a normal `undefined`.
       *
       * @param name - the service name.
       * @returns the service, or undefined.
       */
      const serviceNamed = (name) => {
        try {
          if (typeof ctx.get === 'function') return ctx.get(name)
          return ctx[name]
        } catch (error) {
          return undefined
        }
      }

      /**
       * The session the reader is looking at.
       *
       * TWO SHAPES, because the harness moved it. Up to 0.1 the client session list
       * carried `current`; from 0.2 that field is gone and the active session lives on
       * the `uiWorkspace` selection store (the same store that persists
       * `dsh.sessions.current`), as `{ sessionId, subagentAddress? }`.
       *
       * Reading only the old field does not fail loudly — it turns every id into null,
       * so `list` is never sent, no underline is drawn, and clicking the create button
       * answers "没有打开的会话，无法追问". Newest shape first, and neither assumed to
       * exist, because this plugin must work across the versions it is installed on.
       *
       * @returns the current session id, or null when the shell has none yet.
       */
      const currentSessionId = () => {
        try {
          const workspace = serviceNamed('uiWorkspace')
          const selection = workspace === null || workspace === undefined ? undefined : workspace.selection
          const selected = selection !== null && selection !== undefined && typeof selection.getSnapshot === 'function'
            ? selection.getSnapshot()
            : null
          if (selected !== null && selected !== undefined && typeof selected.sessionId === 'string' && selected.sessionId !== '') {
            return selected.sessionId
          }
          const snapshot = ctx.sessions && ctx.sessions.list ? ctx.sessions.list.getSnapshot() : null
          return snapshot && typeof snapshot.current === 'string' ? snapshot.current : null
        } catch (error) {
          note(`read current session failed: ${String(error && error.message ? error.message : error)}`)
          return null
        }
      }

      /**
       * Watch the 0.2 selection store, once.
       *
       * `uiWorkspace` belongs to another client plugin, so it may not exist yet when this
       * one applies. Rather than guess at ordering, this is called on every refresh and
       * attaches the first time the store is there — a session switch is exactly what it
       * has to notice, and a switch also re-runs `refresh`.
       */
      let watchingSelection = false
      const watchSelection = () => {
        if (watchingSelection) return
        const workspace = serviceNamed('uiWorkspace')
        const selection = workspace === null || workspace === undefined ? undefined : workspace.selection
        if (selection === null || selection === undefined || typeof selection.subscribe !== 'function') return
        try {
          storeStops.push(selection.subscribe(() => { scheduleRefresh() }))
          watchingSelection = true
        } catch (error) {
          note(`subscribe uiWorkspace.selection failed: ${String(error && error.message ? error.message : error)}`)
        }
      }

      /**
       * Point the copy at the harness locale, once, and follow language switches.
       *
       * Retried from every refresh for the same reason as `watchSelection`: `locale` belongs to
       * another client plugin, so it may arrive after this one applies. Registering the
       * dictionaries is idempotent-by-guard — the service throws on a duplicate locale for a
       * namespace, so registering twice would be a hard error, not a no-op.
       */
      let watchingLocale = false
      const watchLocale = () => {
        if (watchingLocale) return
        const locale = serviceNamed('locale')
        if (locale === null || locale === undefined || typeof locale.bind !== 'function') return
        try {
          // Registration is attempted separately from binding: the service throws when a
          // namespace already has a locale, and after a hot reload of this bundle the previous
          // instance's dictionaries are still there. Failing to re-register must not cost the
          // language — the old dictionaries are the same ones.
          if (typeof locale.register === 'function') {
            try {
              locale.register(I18N_NS, { zh: I18N_ZH, en: I18N_EN })
            } catch (error) {
              note(`locale dictionaries already registered: ${String(error && error.message ? error.message : error)}`)
            }
          }
          T = translatorFor(locale)
          // The label objects were built from the fallback translator; a new translator without
          // this line would leave code-block copy in the previous language.
          rebuildCopy()
          if (typeof locale.subscribe === 'function') {
            storeStops.push(locale.subscribe(() => {
              T = translatorFor(serviceNamed('locale'))
              rebuildCopy()
              // A language switch must re-render; the copy itself is read through `T`, so a
              // revision bump is all the store needs to carry.
              patch({ copyRevision: (state.copyRevision ?? 0) + 1 })
            }))
          }
          watchingLocale = true
        } catch (error) {
          note(`locale setup failed: ${String(error && error.message ? error.message : error)}`)
        }
      }

      /**
       * Which session the open threads belong to.
       *
       * Tracked separately from `state.sessionId` because the comparison has to
       * happen before the patch, and because a switch has to close the threads
       * while `state.sessionId` still names the session their jobs belong to.
       */
      let observedSessionId = null

      /**
       * Coalesce store notifications into one refresh.
       *
       * From 0.2 a session switch can bump BOTH stores this plugin watches — the
       * selection and the session catalog — and each notification would otherwise be a
       * full `list` round trip for the same session. Collapsing them into one microtask
       * keeps a switch to a single request, and it is still before the browser paints, so
       * nothing is less immediate for the reader. Explicit `await refresh()` calls (after
       * a create or a revoke) stay direct: those want a fresh read, not a coalesced one.
       *
       * @returns a promise for the refresh that will run.
       */
      let refreshPending = null
      const scheduleRefresh = () => {
        if (refreshPending !== null) return refreshPending
        refreshPending = Promise.resolve().then(() => {
          refreshPending = null
          return refresh()
        })
        return refreshPending
      }

      const refresh = async () => {
        // Attach the selection subscription as soon as the service exists (see
        // `watchSelection`): on 0.2 it can appear after this plugin has applied.
        watchSelection()
        watchLocale()
        const sessionId = currentSessionId()
        if (sessionId !== observedSessionId) {
          // Threads are anchored to one session's prose. Keeping them across a
          // switch would show a conversation about text that is no longer on
          // screen, and any round still generating would be stored against the
          // wrong session.
          observedSessionId = sessionId
          closeAllThreads()
        }
        patch({ sessionId })
        ensureObserver()
        if (sessionId !== null && sessionId !== announcedSession) void announce(sessionId, '会话已就绪')
        if (!sessionId) {
          patch({ annotations: [] })
          scheduleSync()
          return
        }
        try {
          const result = await rpc('list', { sessionId: sessionId })
          patch({ annotations: (result && result.annotations) || [] })
        } catch (error) {
          note(`list failed: ${String(error && error.message ? error.message : error)}`)
          patch({ annotations: [] })
        }
        scheduleSync()
      }

      // ── underline sync ────────────────────────────────────────────────────
      let rafHandle = null

      /**
       * Where each live annotation currently sits in the DOM, and what that
       * answer was derived from.
       *
       * Relocation hashes every block's text, so doing it per frame would make
       * scrolling O(annotations x blocks) — on a long transcript, per frame. The
       * split matters: scrolling does not move elements, it moves rectangles, so
       * a scroll only needs re-measurement.
       */
      let locations = new Map()
      let locationsKey = ''

      /** Bumped by the observer, so any mutation forces the next pass to relocate. */
      let domRevision = 0

      /**
       * Find the element and offsets for every live annotation.
       *
       * @param host - the transcript scrollport.
       * @param annotations - the stored annotations.
       * @returns a map from annotation id to `{ element, offsets }`.
       */
      const relocate = (host, annotations) => {
        const elements = Array.prototype.slice.call(host.querySelectorAll(BLOCK_TAGS.join(',')))
        const candidates = elements.map((element) => ({ element: element, text: textOfElement(element) }))
        // Hash once per block, not once per annotation: the hash decides which
        // block an annotation belongs to and is the expensive part.
        const hashes = candidates.map((candidate) => hashText(collapseWhitespace(candidate.text).text))

        const found = new Map()
        for (const annotation of annotations) {
          if (annotation.revokedAt !== null && annotation.revokedAt !== undefined) continue
          const quote = annotation.anchor.quote

          // Prefer the block the annotation was captured in: the hash of its
          // collapsed text is what distinguishes two blocks that both happen to
          // contain the same phrase.
          const byHash = []
          for (let index = 0; index < candidates.length; index += 1) {
            if (hashes[index] !== annotation.anchor.blockHash) continue
            const offsets = locateInBlock({
              blockText: candidates[index].text,
              quote: quote,
              occurrenceInBlock: annotation.anchor.occurrenceInBlock,
            })
            if (offsets) byHash.push({ element: candidates[index].element, offsets: offsets })
          }

          // A block hash can miss after a renderer change — a link that starts
          // showing its destination shifts every hash after it. The quote with its
          // captured context is the fallback signal, consulted only when the hash
          // found nothing at all.
          const byQuote = []
          if (byHash.length === 0) {
            for (const candidate of candidates) {
              const offsets = locateInBlock({ blockText: candidate.text, quote: quote, occurrenceInBlock: 0 })
              if (offsets) byQuote.push({ element: candidate.element, offsets: offsets })
            }
          }

          const located = chooseLocation(byHash, byQuote)
          if (located !== null) found.set(annotation.id, located)
        }
        return found
      }

      /**
       * Re-measure the cached locations into underline segments.
       *
       * @returns the segment list to render, in the overlay's coordinate space.
       */
      const measure = () => {
        const resolved = []
        locations.forEach((located, id) => {
          const range = rangeForOffsets(located.element, located.offsets.start, located.offsets.end)
          if (range === null) return
          const rects = range.getClientRects()
          if (rects.length === 0) return
          resolved.push({ id: id, element: located.element, offsets: located.offsets, rects: rects })
        })

        // Layer by text offsets within each block. Using pixel spans instead
        // would mis-stack a wrapped underline, whose first and last rects can
        // span unrelated parts of the line.
        const byBlock = new Map()
        for (const entry of resolved) {
          const list = byBlock.get(entry.element)
          if (list === undefined) byBlock.set(entry.element, [entry])
          else list.push(entry)
        }

        const annotations = state.annotations || []
        const segments = []
        for (const entries of byBlock.values()) {
          const layers = assignLayers(entries.map((entry) => ({
            id: entry.id,
            start: entry.offsets.start,
            end: entry.offsets.end,
          })))
          for (const entry of entries) {
            const placed = layers.find((candidate) => candidate.id === entry.id)
            const layer = placed === undefined ? 0 : placed.layer
            const record = annotations.find((candidate) => candidate.id === entry.id)
            const title = record === undefined ? '' : record.anchor.quote
            for (let rectIndex = 0; rectIndex < entry.rects.length; rectIndex += 1) {
              const rect = entry.rects[rectIndex]
              if (rect.width <= 0) continue
              segments.push({
                key: `${entry.id}:${rectIndex}`,
                annotationId: entry.id,
                title: title,
                left: rect.left,
                // Two pixels up, so the band's 2px bottom border lands just below the
                // line box and the transparent upper half keeps the click target.
                top: rect.bottom - 2,
                width: rect.width,
                layer: layer,
              })
            }
          }
        }

        // Second pass: which annotations share this line. Computed on the UNLAYERED
        // tops, where "stacked" means exactly "same line box", and only once per
        // measure rather than on every render.
        const deduped = dedupeSegments(segments)
        for (let index = 0; index < deduped.length; index += 1) {
          deduped[index].stack = overlappingAt({ segments: deduped, clicked: deduped[index] })
        }
        return deduped
      }

      /**
       * Keep the create button on the selection as the transcript moves.
       *
       * Called from every sync pass, so scrolling, resizing and re-rendering all
       * reposition it. When the selection is gone the anchor is kept — a click
       * already in flight still needs it — but the button stops being offered.
       */
      const followSelection = () => {
        const candidate = state.candidate
        if (candidate === null || candidate === undefined) return
        const live = liveSelectionRect()
        if (live === null) {
          if (candidate.anchorRect !== null) patch({ candidate: { ...candidate, anchorRect: null } })
          return
        }
        const previous = candidate.anchorRect
        const moved = previous === null || previous === undefined
          || Math.abs(previous.left - live.left) > 0.5
          || Math.abs(previous.top - live.top) > 0.5
          || Math.abs(previous.right - live.right) > 0.5
          || Math.abs(previous.bottom - live.bottom) > 0.5
        if (moved) patch({ candidate: { ...candidate, anchorRect: live } })
      }

      /** Recompute the underlines, relocating only when something invalidated them. */
      const sync = () => {
        rafHandle = null
        ensureObserver()
        followSelection()
        const host = scrollport()
        const annotations = state.annotations || []
        if (!host || annotations.length === 0) {
          locations = new Map()
          locationsKey = ''
          if (state.segments.length !== 0) patch({ segments: [] })
          return
        }

        try {
          // Everything a relocation depends on: which annotations exist, where
          // they anchor, and a DOM revision the observer bumps on any change.
          const key = `${domRevision}|${annotations.map((annotation) => `${annotation.id}:${annotation.revokedAt ?? ''}:${annotation.anchor.blockHash}`).join(',')}`
          if (key !== locationsKey) {
            locations = relocate(host, annotations)
            locationsKey = key
          }
          patch({ segments: measure() })
        } catch (error) {
          note(`sync failed: ${String(error && error.message ? error.message : error)}`)
        }
      }

      const scheduleSync = () => {
        if (rafHandle !== null) return
        rafHandle = window.requestAnimationFrame(sync)
      }

      // ── actions ───────────────────────────────────────────────────────────
      const readSelection = () => {
        let captured = null
        try {
          captured = captureSelection()
        } catch (error) {
          // `buildFingerprint` refuses a selection it cannot address. Letting that
          // escape would land as an uncaught error inside a timer callback, where
          // nothing catches it and the overlay simply stops updating.
          note(`读取选区失败: ${String(error && error.message ? error.message : error)}`)
          return null
        }
        if (captured === null) {
          // Deliberately does NOT clear the stored candidate: clicking the
          // create button collapses the selection, and the pointerup that
          // precedes the click would otherwise wipe the very anchor the click is
          // about to use.
          note('选区不可用：需要落在正文段落内（左键拖选一句话）')
          return null
        }
        patch({ candidate: captured, resolution: null })
        note(`捕获选区 ${JSON.stringify(captured.fingerprint.quote).slice(0, 40)} (block ${captured.fingerprint.blockHash})`)
        return captured
      }

      /**
       * Turn the current selection into a side thread.
       *
       * This replaced a "create an annotation" button. An annotation with no rounds
       * is invisible, so creating one up front only produced records that looked
       * like failures; the popup opens first and the record appears with its first
       * completed round.
       */
      const openThreadFromSelection = async () => {
        const captured = state.candidate || readSelection()
        if (captured === null) return
        const sessionId = state.sessionId || currentSessionId()
        if (!sessionId) {
          note('没有打开的会话，无法追问')
          return
        }

        // Already annotated? Open that thread with its history instead of
        // resolving again — the host would return the same record anyway, and the
        // reader would lose the rounds they already have.
        const existing = (state.annotations || []).find((annotation) => annotation.revokedAt === null
          && annotation.anchor.blockHash === captured.fingerprint.blockHash
          && annotation.anchor.quote === captured.fingerprint.quote
          && annotation.anchor.occurrenceFromEnd === captured.fingerprint.occurrenceInBlock)
        if (existing !== undefined) {
          note('此处已有批注：打开它的对话')
          patch({ resolution: '已存在', candidate: null })
          openExistingThread(existing, captured.anchorRect)
          return
        }

        try {
          const result = await rpc('resolve', { sessionId: sessionId, fingerprint: {
            quote: captured.fingerprint.quote,
            prefix: captured.fingerprint.prefix,
            suffix: captured.fingerprint.suffix,
            blockHash: captured.fingerprint.blockHash,
            occurrenceFromEnd: captured.fingerprint.occurrenceInBlock,
          } })
          patch({ resolution: `${result.status}${result.reason ? ` · ${result.reason}` : ''}${result.anchor ? ` · ${result.anchor.msgId} ${result.anchor.start}-${result.anchor.end}` : ''}` })

          if (result.status !== 'resolved' && result.status !== 'degraded') {
            note('未落锚点：宁可不画，也不画错')
            return
          }

          openThread({
            annotationId: null,
            anchor: {
              quote: captured.fingerprint.quote,
              prefix: captured.fingerprint.prefix,
              suffix: captured.fingerprint.suffix,
              blockHash: captured.fingerprint.blockHash,
              msgId: result.anchor ? result.anchor.msgId : null,
              start: result.anchor ? result.anchor.start : null,
              end: result.anchor ? result.anchor.end : null,
              occurrenceFromEnd: captured.fingerprint.occurrenceInBlock,
              resolution: result.status,
            },
            context: captured.blockText,
            title: captured.fingerprint.quote,
            at: captured.anchorRect,
          })
          // The popup is the interaction now. Leaving the floating button up would
          // offer to open the same thread a second time.
          patch({ candidate: null })
          note('已打开小窗：首轮完成后才落盘')
        } catch (error) {
          patch({ resolution: `失败: ${String(error && error.message ? error.message : error)}` })
          note(`resolve failed: ${String(error && error.message ? error.message : error)}`)
        }
      }

      /**
       * Open one annotation's thread at a given place on the page.
       *
       * @param id - the annotation id.
       * @param at - `{ left, right, top, bottom }` to open near.
       */
      const openThreadAt = (id, at) => {
        const annotation = (state.annotations || []).find((candidate) => candidate.id === id)
        if (annotation === undefined) return
        openExistingThread(annotation, at)
      }

      /**
       * The reader clicked an underline.
       *
       * When more than one annotation shares that line the click asks which one, and
       * otherwise it opens immediately — the popover exists for the ambiguous case
       * only, so the common path stays one click.
       *
       * @param id - the annotation id under the click.
       * @param segment - the clicked segment, which carries the stack computed at
       *   measure time.
       */
      const openThreadFromSegment = (id, segment) => {
        const stack = segment.stack === undefined ? [id] : segment.stack
        const at = { left: segment.left, right: segment.left + segment.width, top: segment.top, bottom: segment.top }
        if (stack.length <= 1) {
          openThreadAt(id, at)
          return
        }
        patch({ chooser: { ids: stack, left: segment.left, top: segment.top + 8 } })
      }

      /** Open the annotation the reader picked out of a stack. */
      const chooseFromStack = (id) => {
        const chooser = state.chooser
        if (chooser === null || chooser === undefined) return
        patch({ chooser: null })
        openThreadAt(id, { left: chooser.left, right: chooser.left, top: chooser.top, bottom: chooser.top })
      }

      const revoke = async (id) => {
        const sessionId = state.sessionId || currentSessionId()
        if (!sessionId) return
        try {
          await rpc('revoke', { sessionId: sessionId, id: id, revokedAt: Date.now() })
          // Close any thread bound to it: leaving one open would show a
          // conversation whose rounds were just tombstoned.
          patch({ windows: windowsNow().filter((entry) => entry.annotationId !== id) })
          // The annotation is gone, so where its window sat is not worth keeping.
          positions.delete(id)
          await refresh()
        } catch (error) {
          note(`revoke failed: ${String(error && error.message ? error.message : error)}`)
        }
      }

      // ── side threads ──────────────────────────────────────────────────────
      /** How often a streaming answer is asked for. */
      const POLL_INTERVAL_MS = 150

      const popupTimers = new Map()
      let popupSeq = 0

      const windowsNow = () => state.windows || []
      const findWindow = (key) => windowsNow().find((entry) => entry.key === key)
      const viewport = () => ({ width: window.innerWidth, height: window.innerHeight })

      const patchWindow = (key, changes) => {
        patch({ windows: windowsNow().map((entry) => (entry.key === key ? { ...entry, ...changes } : entry)) })
      }

      const clearPopupTimer = (key) => {
        const timer = popupTimers.get(key)
        if (timer !== undefined) {
          window.clearTimeout(timer)
          popupTimers.delete(key)
        }
      }

      /**
       * The stored annotation a thread is about, found by id and then by span.
       *
       * The span fallback is what makes a lost poll response recoverable: a thread
       * that never learned its annotation id (because the answer completed while
       * the response was in flight) still finds the record the host wrote.
       *
       * @param entry - the window state.
       * @returns the stored annotation, or undefined.
       */
      const findStoredFor = (entry) => {
        if (entry.annotationId !== null && entry.annotationId !== undefined) {
          const byId = (state.annotations || []).find((annotation) => annotation.id === entry.annotationId)
          if (byId !== undefined) return byId
        }
        return (state.annotations || []).find((annotation) => annotation.revokedAt === null
          && annotation.anchor.blockHash === entry.anchor.blockHash
          && annotation.anchor.quote === entry.anchor.quote
          && annotation.anchor.occurrenceFromEnd === entry.anchor.occurrenceFromEnd)
      }

      /**
       * Where each annotation's window was last put, for as long as this page lives.
       *
       * Deliberately NOT storage, and deliberately a POSITION only. A reader who moves a
       * thread out of the way expects to find it there again after closing and reopening
       * *that* thread; a different annotation still opens next to its own words. A page
       * reload forgets the lot, which is the honest lifetime for where a window happened
       * to sit — and it is why nothing here can drift into the stored annotation data.
       */
      const positions = new Map()
      /** Bounded so a long reading session cannot grow one entry per annotation forever. */
      const POSITION_MEMO_LIMIT = 50

      const rememberPosition = (entry) => {
        if (entry.annotationId === null || entry.annotationId === undefined) return
        positions.delete(entry.annotationId)
        positions.set(entry.annotationId, { x: entry.x, y: entry.y })
        while (positions.size > POSITION_MEMO_LIMIT) {
          const oldest = positions.keys().next()
          if (oldest.done === true) break
          positions.delete(oldest.value)
        }
      }

      /**
       * Where and how big a new popup opens.
       *
       * Geometry belongs to the WINDOW, not to the reader's history. A popup is born at
       * the default size beside the text it is about, and its size lives and dies with
       * that window: closing it and opening the thread again starts from the default.
       *
       * Minimizing is the one gesture that keeps a window — it is the same window, only
       * collapsed to its header — so re-summoning a minimized thread returns at the size
       * it had. That needs no storing at all: the size never left the window's state.
       *
       * The alternative, a remembered default in `localStorage`, made one resize change
       * every future popup, forever, and opened new popups wherever an old one had been
       * dragged instead of next to the words that were just selected.
       *
       * @param at - the selection rect, when there is one.
       * @param annotationId - the annotation this thread is about, when it is known.
       * @returns `{ x, y, width, height }`, `height` null for content-driven sizing.
       */
      const geometryFor = (at, annotationId) => {
        const remembered = annotationId === null || annotationId === undefined
          ? undefined
          : positions.get(annotationId)
        if (remembered !== undefined) {
          // Clamped on the way back in: the remembered spot was legal for the viewport
          // it was chosen in, and the window since then may have been made smaller.
          const point = clampPopupPosition(remembered.x, remembered.y, { width: POPUP_WIDTH }, viewport())
          return { x: point.x, y: point.y, width: POPUP_WIDTH, height: null }
        }
        const origin = popupOrigin(at, windowsNow().length, viewport())
        return { x: origin.x, y: origin.y, width: POPUP_WIDTH, height: null }
      }

      /**
       * Open a side thread.
       *
       * @param input - `{ annotationId, anchor, context, title, messages, at }`.
       * @returns the new window's key.
       */
      const openThread = (input) => {
        const key = `t${(popupSeq += 1)}`
        const annotationId = input.annotationId === undefined ? null : input.annotationId
        const geometry = geometryFor(input.at, annotationId)
        patch({
          windows: windowsNow().concat([{
            key: key,
            annotationId: annotationId,
            anchor: input.anchor,
            context: input.context === undefined || input.context === null ? '' : input.context,
            /**
             * The capture, kept untouched.
             *
             * Switching back to "the paragraph" has to restore exactly what the page gave us, not
             * whatever the last custom edit left behind — so the captured text is its own field
             * and `context` is only what will be sent.
             */
            paragraph: input.context === undefined || input.context === null ? '' : input.context,
            /**
             * Where the context came from: `block` (the paragraph the anchor sits in, the default),
             * `sentence` (just the selected words), `custom` (text the reader wrote or pasted, sent
             * at whatever size they chose) or `none`.
             */
            contextKind: input.contextCustom === true
              ? 'custom'
              : (input.context === undefined || input.context === null || input.context === '') ? 'none' : 'block',
            title: input.title,
            messages: input.messages || [],
            input: '',
            pending: null,
            jobId: null,
            joined: false,
            status: 'idle',
            error: null,
            truncated: false,
            minimized: false,
            x: geometry.x,
            y: geometry.y,
            width: geometry.width,
            height: geometry.height,
            // How tall it actually rendered. 0 until the popup reports back, which is
            // when the "does the whole window fit" rule can start working.
            measuredHeight: 0,
          }]),
        })
        return key
      }

      /**
       * Open the thread for an annotation that already exists, seeding its rounds.
       *
       * @param annotation - the stored annotation.
       * @param at - the rect to open near.
       * @returns the window key.
       */
      const openExistingThread = (annotation, at) => {
        const open = windowsNow().find((entry) => entry.annotationId === annotation.id)
        if (open !== undefined) {
          patchWindow(open.key, { minimized: false })
          return open.key
        }
        return openThread({
          annotationId: annotation.id,
          anchor: annotation.anchor,
          context: annotation.context === undefined ? '' : annotation.context,
          // Stored with the annotation, so reopening a thread that used pasted material restores
          // it as pasted material rather than silently reclassifying it as a captured paragraph.
          contextCustom: annotation.contextCustom === true,
          title: annotation.anchor.quote,
          messages: messagesFromRounds(annotation.rounds),
          at: at,
        })
      }

      /**
       * Take the reader back to where an annotation sits.
       *
       * Two things happen, and the order matters: scroll to the anchored block first, then open
       * the thread near it, so the popup lands somewhere the reader is already looking. `at` is
       * the located block's rect rather than the exact span — the span is what the underline
       * marks, and the popup opens below the paragraph either way.
       *
       * When the anchor cannot be located in the current DOM (`locations` is rebuilt on every
       * re-render, and a message can simply be gone), the thread still opens: its header carries
       * the quote, which is the only honest way to identify a vanished anchor.
       *
       * @param id - the annotation to reveal.
       * @returns true when the anchored block was found and scrolled to.
       */
      const revealAnnotation = (id) => {
        const annotation = (state.annotations || []).find((entry) => entry.id === id)
        if (annotation === undefined) return false
        const located = () => {
          const record = locations.get(id)
          return record === undefined || record.element === undefined ? null : record.element
        }
        let element = located()
        if (element === null) {
          // Force one relocation pass: the index can be opened before the first sync has run,
          // or after a re-render invalidated the map.
          try {
            sync()
          } catch (error) {
            note(`reveal failed: ${String(error && error.message ? error.message : error)}`)
          }
          element = located()
        }
        let at = null
        if (element !== null) {
          if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center' })
          const rect = element.getBoundingClientRect()
          at = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
        }
        openExistingThread(annotation, at)
        return element !== null
      }

      /**
       * Toggle the annotation index panel.
       *
       * Opening it while a thread is open is fine: they are different surfaces and the reader may
       * want both.
       */
      const toggleIndex = () => patch({ index: !state.index })

      /** Stop and forget every open thread. Used when the session changes or the plugin unloads. */
      const closeAllThreads = () => {
        const sessionId = state.sessionId
        for (const entry of windowsNow()) {
          clearPopupTimer(entry.key)
          if (entry.status === 'running' && entry.jobId !== null && entry.jobId !== undefined && sessionId) {
            void rpc('abort', { sessionId: sessionId, jobId: entry.jobId }).catch(() => {})
          }
        }
        if (windowsNow().length > 0) patch({ windows: [] })
      }

      const moveThread = (key, x, y) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        // Clamped against THIS window's width, not the default: a widened popup near
        // the right edge would otherwise be pushed back as if it were still narrow.
        const point = clampPopupPosition(x, y, { width: entry.width }, viewport())
        // …and then against its measured height, so the input box and the resize corner
        // cannot be dragged past the bottom edge and out of reach.
        const next = { x: point.x, y: keepOnScreen(point.y, entry.measuredHeight, viewport()) }
        patchWindow(key, next)
        rememberPosition({ ...entry, ...next })
      }

      /**
       * Resize one window, clamped to the usable range for the current viewport.
       *
       * Growing downward is what a corner drag does, so the window is pulled up as it
       * grows: otherwise the reader enlarges it and its own bottom edge leaves the screen.
       *
       * @param key - the window key.
       * @param width - the requested width.
       * @param height - the requested height.
       */
      const resizeThread = (key, width, height) => {
        const entry = findWindow(key)
        const size = clampPopupSize({ width: width, height: height }, viewport())
        patchWindow(key, {
          width: size.width,
          height: size.height,
          ...entry === undefined ? {} : { y: keepOnScreen(entry.y, size.height, viewport()) },
        })
      }

      /**
       * Change one window's width and leave its height alone.
       *
       * The minimized popup has no body to give a height to, so width is the only
       * dimension that gesture can move.
       *
       * @param key - the window key.
       * @param width - the requested width.
       */
      const resizeThreadWidth = (key, width) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        const current = entry.height === null || entry.height === undefined ? POPUP_MIN_HEIGHT : entry.height
        const size = clampPopupSize({ width: width, height: current }, viewport())
        patchWindow(key, { width: size.width })
      }

      /**
       * Learn how tall a window rendered, and put it back on screen.
       *
       * Called by the popup after every render. The height is the missing half of the
       * geometry rules: everything up to this point could be clamped without it, but
       * "does the input box fit" needs the real number.
       *
       * A report that changes nothing returns early, which is what stops it from looping
       * through a re-render for every frame of a stream.
       *
       * @param key - the window key.
       * @param height - the rendered height in CSS pixels.
       */
      const reportMeasuredHeight = (key, height) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        if (typeof height !== 'number' || !isFinite(height) || height <= 0) return
        const top = keepOnScreen(entry.y, height, viewport())
        if (entry.measuredHeight === height && entry.y === top) return
        patchWindow(key, { measuredHeight: height, y: top })
        // The corrected spot is where the reader actually sees it, so that is the spot
        // worth remembering — not the one it was placed at before it was pushed up.
        rememberPosition({ ...entry, measuredHeight: height, y: top })
      }

      /**
       * Record a render failure that the popup's own error boundary caught.
       *
       * The reader sees it inside the panel; this puts it in the diagnostics card too, so
       * a broken answer renderer can be reported as text instead of "the popup is gone".
       *
       * @param key - the window whose body failed to render.
       * @param error - the thrown value.
       */
      const reportRenderError = (key, error) => {
        const detail = error && error.message ? error.message : String(error)
        note(`渲染失败（${key}）：${detail}`)
      }

      const setThreadInput = (key, value) => patchWindow(key, { input: value })

      const toggleThreadMinimized = (key) => {
        const entry = findWindow(key)
        if (entry !== undefined) patchWindow(key, { minimized: !entry.minimized })
      }

      /**
       * The prose blocks around an anchor, nearest first.
       *
       * This is what makes "pick how much context" a click instead of a copy-paste: the page
       * already holds the surrounding text, so the reader only chooses where the material stops.
       * Nearest-first order is what the onion UI shows, and it is also the order in which a
       * reader thinks about "one more paragraph up".
       *
       * @param anchor - the stored anchor whose block boundary the list is built around.
       * @returns `{ up, down }`, each an array of block texts, nearest first. Empty when the
       *   anchor's block cannot be found in the current DOM.
       */
      const neighboursOf = (anchor) => {
        const host = scrollport()
        if (host === null || anchor === null || anchor === undefined) return { up: [], down: [], scoped: false }
        const elements = Array.prototype.slice.call(host.querySelectorAll(BLOCK_TAGS.join(',')))
        const texts = elements.map((element) => textOfElement(element))
        const hashOf = (text) => hashText(collapseWhitespace(text).text)
        const index = texts.findIndex((text) => hashOf(text) === anchor.blockHash)
        if (index === -1) return { up: [], down: [], scoped: false }
        // The shell labels every rendered chat node with `data-chat-turn`. Reading the nearest
        // ancestor gives the turn a block belongs to, so the onion can stop at the current one
        // instead of offering the whole transcript. When the attribute is absent — an older shell,
        // or a DOM shape this never saw — the scope predicate is skipped and the label says so.
        const turnOf = (element) => {
          const node = element.closest('[data-chat-turn]')
          return node === null ? null : node.getAttribute('data-chat-turn')
        }
        const anchorTurn = turnOf(elements[index])
        const inScope = anchorTurn === null || anchorTurn === ''
          ? undefined
          : (at) => turnOf(elements[at]) === anchorTurn
        return blocksAround(texts, anchor.blockHash, hashOf, inScope)
      }

      /**
       * Assemble the three regions into one material string.
       *
       * The labels travel inside the material because the model has to know which part is above
       * the reader's position, which part is where they are, and which is below. Without them a
       * widened context is an undifferentiated wall of text, and "这段说的她是谁" becomes a
       * question the model can only guess at.
       *
       * @param shape - `{ paragraph, neighbours, upCount, downCount }`.
       * @returns the material, with `——上文——`, `——此段——` and `——下文——` sections.
       */
      const composeContext = ({ paragraph, neighbours, upCount, downCount }) => {
        const up = (neighbours && neighbours.up ? neighbours.up : []).slice(0, upCount).reverse()
        const down = (neighbours && neighbours.down ? neighbours.down : []).slice(0, downCount)
        const parts = []
        if (up.length > 0) parts.push(`${CONTEXT_UP}\n${up.join('\n\n')}`)
        parts.push(`${CONTEXT_HERE}\n${paragraph === undefined ? '' : paragraph}`)
        if (down.length > 0) parts.push(`${CONTEXT_DOWN}\n${down.join('\n\n')}`)
        return parts.join('\n\n')
      }

      /**
       * Choose where the model's context comes from.
       *
       * Only meaningful before the first round: once a round commits, the material is part of the
       * request prefix and the Host freezes it. The UI hides these controls after that point, and
       * changing the context then would only produce a request that disagrees with the stored
       * annotation.
       *
       * @param key - the window key.
       * @param kind - `block`, `sentence`, `custom` or `none`.
       */
      const setContextKind = (key, kind) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        const quote = String(entry.anchor && entry.anchor.quote !== undefined ? entry.anchor.quote : '')
        const paragraph = entry.paragraph === undefined ? entry.context : entry.paragraph
        if (kind === 'custom') {
          // `custom` is the onion: the anchor's own block is fixed, and the reader peels outward.
          // Amount of context is their decision, made by clicking rather than by copying.
          const neighbours = neighboursOf(entry.anchor)
          patchWindow(key, {
            contextKind: 'custom',
            neighbours,
            upCount: 0,
            downCount: 0,
            context: composeContext({ paragraph, neighbours, upCount: 0, downCount: 0 }),
          })
          return
        }
        const next = kind === 'sentence' ? quote : kind === 'block' ? paragraph : ''
        patchWindow(key, { contextKind: kind, context: next })
      }

      /**
       * Grow or shrink the onion around the anchor's block.
       *
       * The count is a number of prose blocks outward, nearest first. No cap applies on either
       * side of composed material: the reader can see the character count and decides when it is
       * enough. The 此段 region is never part of the count — it is always included.
       *
       * @param key - the window key.
       * @param upCount - how many blocks above the anchor to include.
       * @param downCount - how many blocks below the anchor to include.
       */
      const setContextSpan = (key, upCount, downCount) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        const neighbours = entry.neighbours === undefined ? neighboursOf(entry.anchor) : entry.neighbours
        const paragraph = entry.paragraph === undefined ? entry.context : entry.paragraph
        const shape = {
          paragraph,
          neighbours,
          upCount: Math.max(0, Math.min(Math.trunc(Number(upCount)) || 0, neighbours.up.length)),
          downCount: Math.max(0, Math.min(Math.trunc(Number(downCount)) || 0, neighbours.down.length)),
        }
        patchWindow(key, {
          contextKind: 'custom',
          neighbours,
          upCount: shape.upCount,
          downCount: shape.downCount,
          context: composeContext(shape),
        })
      }


      /**
       * Undo a round that did not commit.
       *
       * `jobId` is cleared first, which is also the guard an in-flight poll checks
       * — so a response arriving after this cannot put the round back.
       *
       * @param key - the window key.
       * @param status - the status to settle the window into.
       * @param error - the reason to show, or null.
       */
      const revertRound = (key, status, error) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        const pending = entry.pending
        const abandoned = pending === null || pending === undefined
        patchWindow(key, {
          messages: abandoned ? entry.messages : pending.snapshot,
          // The question goes back to the input box: it was never part of the
          // conversation, so re-sending it must not mean retyping it.
          input: abandoned ? entry.input : pending.question,
          pending: null,
          jobId: null,
          joined: false,
          status: status,
          error: error,
          truncated: false,
        })
      }

      /**
       * Follow one answer to its end.
       *
       * @param key - the window key.
       * @param jobId - the job being watched.
       * @param sessionId - the session the job belongs to.
       */
      const pollThread = async (key, jobId, sessionId) => {
        const started = findWindow(key)
        if (started === undefined || started.jobId !== jobId) return

        let job = null
        try {
          job = await rpc('poll', { sessionId: sessionId, jobId: jobId })
        } catch (error) {
          clearPopupTimer(key)
          const message = String(error && error.message ? error.message : error)
          // The truthful source of what happened is storage, not the response we
          // lost: re-read it before concluding the round failed.
          await refresh()
          const entry = findWindow(key)
          if (entry === undefined) return
          const stored = findStoredFor(entry)
          if (stored !== undefined && stored.rounds.length > roundCount(entry.messages)) {
            patchWindow(key, {
              messages: messagesFromRounds(stored.rounds),
              pending: null,
              jobId: null,
              joined: false,
              status: 'idle',
              error: null,
              annotationId: stored.id,
            })
            note('轮询中断，但这一轮已落盘：按存储重建了对话')
            return
          }
          revertRound(key, 'failed', message)
          note(`poll failed: ${message}`)
          return
        }

        const entry = findWindow(key)
        // Closed, stopped or superseded while the request was in flight.
        if (entry === undefined || entry.jobId !== jobId) return

        const messages = withAnswerText(entry.messages, job.text)

        if (job.status === 'running') {
          patchWindow(key, { messages: messages, status: 'running' })
          popupTimers.set(key, window.setTimeout(() => { void pollThread(key, jobId, sessionId) }, POLL_INTERVAL_MS))
          return
        }

        clearPopupTimer(key)

        if (job.status === 'done') {
          patchWindow(key, {
            messages: settleRound(messages, 'done', null, job.usage),
            pending: null,
            jobId: null,
            joined: false,
            status: 'idle',
            error: null,
            truncated: job.truncated === true,
            annotationId: job.annotationId === null || job.annotationId === undefined ? entry.annotationId : job.annotationId,
          })
          note(`第 ${roundCount(settleRound(messages, 'done', null))} 轮已落盘`)
          await refresh()
          return
        }

        const message = job.error === null || job.error === undefined ? '这一轮没有完成，未落盘' : job.error
        if (job.status === 'failed' && job.text.trim() !== '') {
          // The answer was generated but could not be saved. Throwing it away
          // would cost another provider call to get back, so it stays readable
          // and is labelled as unsaved; the next question drops it.
          patchWindow(key, {
            messages: settleRound(messages, 'failed', message),
            pending: null,
            jobId: null,
            joined: false,
            status: 'failed',
            error: message,
            truncated: false,
          })
          note(`生成成功但未落盘：${message}`)
          return
        }

        revertRound(key, 'failed', message)
        note(`生成失败：${message}`)
      }

      /**
       * Send the input box's question into a thread.
       *
       * @param key - the window key.
       */
      const sendThread = async (key) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        const question = String(entry.input || '').trim()
        if (question === '') return
        if (entry.status === 'running') return

        const sessionId = state.sessionId || currentSessionId()
        if (!sessionId) {
          patchWindow(key, { status: 'failed', error: '当前没有打开的会话' })
          return
        }

        const snapshot = dropUncommitted(entry.messages)
        patchWindow(key, {
          messages: beginRound(snapshot, question),
          pending: { question: question, snapshot: snapshot },
          input: '',
          status: 'running',
          error: null,
          truncated: false,
          joined: false,
        })

        // The anchor travels with every question, not just the first: it is what
        // survives a host restart, and the host resolves the span itself. The id
        // is added when known, so a span deleted elsewhere cannot be silently
        // continued.
        const stored = findStoredFor(entry)
        try {
          const asked = await rpc('ask', {
            sessionId: sessionId,
            id: stored === undefined ? null : stored.id,
            anchor: entry.anchor,
            // `kind` decides both what is sent and whether the Host may clip it: pasted material is
            // the reader's own text, so it travels at the size they chose.
            context: entry.contextKind === 'none' ? null : entry.context,
            contextIsCustom: entry.contextKind === 'custom',
            question: question,
            at: Date.now(),
          })
          if (findWindow(key) === undefined) {
            // The window was closed while the request was in flight. Stop what was
            // just started rather than leave a provider call running for a thread
            // nobody is looking at.
            try {
              await rpc('abort', { sessionId: sessionId, jobId: asked.jobId })
            } catch (error) {
              note(`abort after close failed: ${String(error && error.message ? error.message : error)}`)
            }
            return
          }
          patchWindow(key, { jobId: asked.jobId, joined: asked.joined === true })
          void pollThread(key, asked.jobId, sessionId)
        } catch (error) {
          const raw = String(error && error.message ? error.message : error)
          // The browser half is served straight from disk and the Host half only
          // reloads on a restart, so right after an edit the page can be newer
          // than the process answering it. Saying so beats a bare "unknown-method".
          const stale = raw.indexOf('unknown-method') !== -1
            ? '（Host 半还没重启：ask 端点尚不存在，重启 dsh web 后再试）'
            : ''
          revertRound(key, 'failed', raw + stale)
          note(`ask failed: ${raw}`)
        }
      }

      /**
       * Stop the answer a thread is waiting on. Nothing is stored, because nothing completed.
       *
       * @param key - the window key.
       */
      const stopThread = async (key) => {
        const entry = findWindow(key)
        if (entry === undefined || entry.status !== 'running') return
        const jobId = entry.jobId
        // Reverting first clears `jobId`, which is the guard the in-flight poll
        // checks — so a response arriving after this cannot resurrect the round.
        clearPopupTimer(key)
        revertRound(key, 'idle', null)
        if (jobId === null || jobId === undefined) return
        const sessionId = state.sessionId || currentSessionId()
        if (!sessionId) return
        try {
          await rpc('abort', { sessionId: sessionId, jobId: jobId })
        } catch (error) {
          note(`abort failed: ${String(error && error.message ? error.message : error)}`)
        }
        note('已停止：这一轮未落盘')
      }

      /**
       * Close a thread. Closing mid-stream abandons the round, which is why it is
       * safe to do without asking.
       *
       * @param key - the window key.
       */
      const closeThread = async (key) => {
        const entry = findWindow(key)
        if (entry === undefined) return
        clearPopupTimer(key)
        patch({ windows: windowsNow().filter((candidate) => candidate.key !== key) })
        if (entry.status !== 'running' || entry.jobId === null || entry.jobId === undefined) return
        const sessionId = state.sessionId || currentSessionId()
        if (!sessionId) return
        try {
          await rpc('abort', { sessionId: sessionId, jobId: entry.jobId })
        } catch (error) {
          note(`abort on close failed: ${String(error && error.message ? error.message : error)}`)
        }
      }

      // ── listeners ─────────────────────────────────────────────────────────
      const onSelectionChange = () => {
        // Every change, including the one that clears the selection: the sync pass
        // is what repositions the create button, and it is also what takes the
        // button away once a click elsewhere has collapsed the selection. Reacting
        // only to a non-collapsed selection left the button stranded on screen,
        // pointing at text that was no longer selected.
        scheduleSync()
      }
      const onPointerUp = () => {
        window.setTimeout(() => {
          if (window.getSelection() && !window.getSelection().isCollapsed) readSelection()
        }, 0)
      }

      document.addEventListener('selectionchange', onSelectionChange)
      document.addEventListener('pointerup', onPointerUp)
      window.addEventListener('scroll', scheduleSync, true)
      window.addEventListener('resize', scheduleSync)

      const observer = new MutationObserver(() => {
        domRevision += 1
        scheduleSync()
      })
      let observing = null

      // The scrollport may not exist yet when the plugin applies — the shell can
      // mount before a session does — so observation starts lazily, the first
      // time the transcript is actually found, instead of being skipped forever.
      const ensureObserver = () => {
        const host = scrollport()
        if (host === null || host === observing) return
        if (observing !== null) observer.disconnect()
        observing = host
        observer.observe(host, { childList: true, subtree: true, characterData: true })
      }

      if (scrollport() === null) note('未找到 [data-conversation-scroll]；打开会话后会自动接上')

      // Two stores change what this plugin is looking at, and neither is guaranteed:
      // `sessions.list` when the catalog changes, `uiWorkspace.selection` when the reader
      // switches session. The second one is the 0.2 home of "which session is open", so a
      // version that only watched the catalog would keep answering for a session that is
      // no longer on screen.
      try {
        if (ctx.sessions && ctx.sessions.list && ctx.sessions.list.subscribe) {
          storeStops.push(ctx.sessions.list.subscribe(() => {
            scheduleRefresh()
          }))
        }
      } catch (error) {
        note(`subscribe sessions failed: ${String(error && error.message ? error.message : error)}`)
      }
      watchSelection()

      ctx.effect(() => () => {
        document.removeEventListener('selectionchange', onSelectionChange)
        document.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('scroll', scheduleSync, true)
        window.removeEventListener('resize', scheduleSync)
        observer.disconnect()
        for (const stop of storeStops) {
          try {
            stop()
          } catch (error) {
            // A store that already went away is not worth reporting.
          }
        }
        if (rafHandle !== null) window.cancelAnimationFrame(rafHandle)
        // Abandon every in-flight answer. An open provider fetch is a live
        // request the host is paying for, and it must not outlive the page's
        // interest in it.
        closeAllThreads()
      }, 'inline-annotations.listeners')

      // Announce twice on purpose. The first call proves the transport before any
      // session is current; the second, fired when a session becomes current, is
      // the only evidence available from here that the session subscription
      // actually fires — the browser's own session switching is otherwise
      // invisible to the Host.
      //
      // Declared BEFORE `refresh()` is called, not merely before it is defined:
      // `refresh` reads `announcedSession` synchronously, so calling it while the
      // binding is still in its temporal dead zone throws inside the async
      // function and surfaces only as an unhandled rejection.
      let announcedSession = null
      const announce = async (sessionId, reason) => {
        const carried = sessionId === undefined ? null : sessionId
        // Claim the session synchronously, before the request goes out: `refresh`
        // runs concurrently at startup, and without this it would read the old
        // value and announce the same session twice.
        announcedSession = carried
        try {
          const reply = await rpc('ping', { sessionId: carried, at: Date.now() })
          // The ping is also how the Host tells us where the data lives. Piggy-backing it
          // keeps the method count at nine and needs no second round trip.
          if (reply !== null && reply !== undefined && typeof reply.storage === 'string' && reply.storage !== '') {
            patch({ storagePath: reply.storage })
          }
          note(`${reason}（RPC 通路可用${carried === null ? '' : `，会话 ${String(carried).slice(0, 8)}`}）`)
        } catch (error) {
          // Release the claim so a later refresh retries rather than staying silent.
          announcedSession = null
          note(`ping 失败（RPC 不通）: ${String(error && error.message ? error.message : error)}`)
        }
      }

      void announce(currentSessionId(), '已向 Host 报到')
      void refresh()

      const slots = ctx.get('slots')
      if (slots === undefined) {
        note('slots 服务不可用')
        return
      }

      const overlayProps = {
        store,
        // The diagnostics card's "re-read the selection" button must only read:
        // it used to be wired to the create path, so pressing it inside the card
        // would also have created an annotation.
        onCapture: readSelection,
        onOpenThread: openThreadFromSelection,
        onOpenAnnotation: openThreadFromSegment,
        onChoose: chooseFromStack,
        onDismissChooser: () => patch({ chooser: null }),
        onSend: sendThread,
        onStop: stopThread,
        onClose: closeThread,
        onMove: moveThread,
        onResize: resizeThread,
        onResizeWidth: resizeThreadWidth,
        onMeasured: reportMeasuredHeight,
        onRenderError: reportRenderError,
        onInput: setThreadInput,
        onToggleMinimize: toggleThreadMinimized,
        onSetContextKind: setContextKind,
        onContextSpan: setContextSpan,
        onDeleteAnnotation: (key, id) => revoke(id),
        onToggleIndex: toggleIndex,
        onReveal: revealAnnotation,
        // The index can delete without opening the thread first: for an annotation whose text is
        // no longer rendered, the popup was the only way to reach the delete button, and the
        // popup was not always reachable either.
        onDelete: (id) => revoke(id),
      }

      slots.inject('shell.overlay', () => slots.register(
        { name: 'shell.overlay', id: PACKAGE_ID, order: 100 },
        () => React.createElement(Overlay, overlayProps),
      ))
      slots.inject(SLOT, () => slots.register(
        { name: SLOT, id: PACKAGE_ID, order: 100 },
        () => React.createElement(SidebarAction, overlayProps),
      ))
      // The diagnostics moved off the sidebar entry and out of the overlay: it is a developer
      // surface, and Settings is where a reader looks for "what is this plugin doing".
      slots.inject('settings.section', () => slots.register(
        {
          name: 'settings.section',
          id: PACKAGE_ID,
          order: 90,
          label: () => T('settings.label'),
        },
        () => React.createElement(SettingsSection, overlayProps),
      ))
    }

    exports.apply = apply
    exports.inject = ['slots', 'sessions']
    // Exported so the fallback path can be asserted without a DOM: `renderToStaticMarkup`
    // cannot exercise an error boundary (React rethrows instead of catching), and leaving
    // the one piece of hardening that saved this plugin untested would be worse than one
    // extra export on a bundle nothing else imports.
    exports.AnswerBoundary = AnswerBoundary
    // Exported for the same reason: the onion list's block splitting is what decides whether the
    // reader sees the paragraphs they are choosing, and it has to be assertable without a DOM.
    exports.blocksAround = blocksAround
    return module.exports
  },
})

