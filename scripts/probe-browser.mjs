// Drive a real Chromium browser against the live GUI.
//
// The one part of this plugin that cannot be unit-tested is the browser half:
// reading a DOM selection, and drawing rectangles. That is also the part the user
// has to exercise by hand, which makes every report a round trip.
//
// It does not have to be that way. `puppeteer-core` is installed with the profile
// and Microsoft Edge is a Chromium browser, so this script opens the live GUI,
// performs the same gestures a person would, and reports what happened — with
// screenshots written next to the plugin for anything that needs eyes.
//
// It uses a throwaway browser profile, so it shares no cookies or localStorage
// with the window the user is reading in.
//
// Run: node scripts/probe-browser.mjs [url] [--ask]
//
// THE URL MATTERS ON DSH 0.2+. The GUI is behind a signed session cookie now, so a bare
// `http://127.0.0.1:3080` answers 401 and every check below would fail for one boring
// reason. Pass the URL `dsh web` printed — it carries `?token=…`, and opening it is what
// mints the cookie for this browser context. Without it the probe says so and exits 2
// ("could not verify") instead of reporting a broken plugin.
//
// `--ask` drives one real question through the popup, which costs a model call;
// without it the probe never spends one. Flags are filtered out of the positional
// arguments rather than assumed to be absent, because `--ask` in slot 2 was read
// as the base URL and produced a "cannot navigate to invalid URL" instead of an
// obvious mistake.

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createHostLoader } from '../lib/resolve-package.mjs'
import { originOf } from './lib/session-cookie.mjs'

const flags = process.argv.slice(2).filter((argument) => argument.startsWith('--'))
const positional = process.argv.slice(2).filter((argument) => !argument.startsWith('--'))
/**
 * Two forms of the same address, and they are not interchangeable.
 *
 * `dsh web` prints a URL carrying `?token=…`. Since DSH 0.2 the GUI and the plugin
 * assets sit behind a signed session cookie, and OPENING that URL is what redeems the
 * token for the cookie — after which every request this browser context makes carries
 * it. So the page is navigated to `pageUrl`, token and all.
 *
 * The RPC and API calls below are built from `base`, the origin alone: appending a query
 * to `<origin>/inline-annotations/rpc` would address a different resource and fail with
 * a 404 that looks like the plugin had gone.
 */
const pageUrl = positional[0] ?? process.env.DSH_WEB_URL ?? 'http://127.0.0.1:3080'
const base = originOf(pageUrl)
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const SHOTS = join(PACKAGE_DIR, '.probe')
mkdirSync(SHOTS, { recursive: true })

const loader = createHostLoader()
const puppeteer = loader.load('puppeteer-core').value
if (puppeteer === undefined) {
  process.stderr.write('probe-browser: puppeteer-core is not resolvable\n')
  process.exit(1)
}

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  —  ${detail}`}\n`)
}

let browser
/** The exact text the probe selected, so cleanup can target only its own record. */
let probeQuote = ''
let step = 0
/**
 * Drive one real question through the popup.
 *
 * Off by default because it spends a real model call. With it, the probe runs the
 * whole chain as a reader experiences it — type, Enter, tokens arriving in the
 * popup, the underline appearing once the round commits, and delete — which is
 * the one thing no combination of stubs and RPC probes demonstrates.
 */
const ASK = flags.includes('--ask')

/** Every screenshot this run actually wrote, so the closing line cannot lie. */
const shotFiles = []

/**
 * Save one screenshot, and prove it landed.
 *
 * `path`, not `file`. Puppeteer's `ScreenshotOptions` has no `file` field, and its
 * documented behaviour is "if no path is provided, the image won't be saved to the
 * disk" — so passing the wrong key wrote nothing, threw nothing, and made the
 * probe's closing "screenshots: <dir>" line a claim about an empty directory. The
 * size check below is the part that matters: evidence this probe produces has to be
 * self-checking, or its absence looks exactly like success.
 *
 * @param page - the puppeteer page.
 * @param label - what the shot shows, for the filename.
 * @returns the file path.
 */
const shoot = async (page, label) => {
  step += 1
  const file = join(SHOTS, `${String(step).padStart(2, '0')}-${label}.png`)
  await page.screenshot({ path: file })
  const size = existsSync(file) ? statSync(file).size : 0
  if (size === 0) throw new Error(`probe-browser: the screenshot ${file} was not written`)
  shotFiles.push(file)
  return file
}

try {
  browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check'],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 1400, height: 900 })

  const consoleLines = []
  page.on('console', (message) => consoleLines.push(`[${message.type()}] ${message.text()}`))
  page.on('pageerror', (error) => consoleLines.push(`[pageerror] ${error.message}`))

  process.stdout.write(`browser probe: ${base}${pageUrl === base ? '' : ' (opening the printed URL, so the token is redeemed)'}\n\n`)

  // A throwaway profile remembers no session, and the app would open a fresh
  // blank one — with no prose to select. Preset the remembered selection so the
  // probe lands on a session that actually has a transcript.
  const targetSession = process.argv[3] ?? process.env.DSH_SESSION_ID ?? ''
  if (targetSession !== '') {
    await page.evaluateOnNewDocument((sessionId) => {
      try {
        window.localStorage.setItem('dsh.sessions.current', JSON.stringify({ current: sessionId }))
      } catch {
        // A storage refusal only means the app picks its own session.
      }
    }, targetSession)
    process.stdout.write(`preset remembered session: ${targetSession}\n`)
  }

  await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })

  // DSH 0.2 answers 401 until the printed URL has been opened once. Verified before any
  // check runs, because every check below would otherwise fail for the same uninteresting
  // reason and bury the one sentence that explains it.
  const gate = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 120))
  if (gate.includes('authentication required')) {
    process.stderr.write(
      'probe: the GUI answered 401 — DSH 0.2 gates it behind the session cookie minted on first visit. '
      + 'Pass the URL `dsh web` printed (it carries ?token=…) instead of the bare address.\n',
    )
    await page.close()
    await browser.close()
    process.exit(2)
  }

  // The first-run onboarding blocks interaction in a fresh profile.
  await page.keyboard.press('Escape').catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 2500))
  await page.keyboard.press('Escape').catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 1500))

  record('the app rendered', (await page.$('body')) !== null, await page.title())
  await shoot(page, 'loaded')

  // ── the plugin's entry point ──────────────────────────────────────────────
  //
  // The label is `批注` (no annotations yet in a throwaway profile) or `批注 N`. The floating
  // badge that used to duplicate this count is gone — it sat on the harness's own settings
  // button — so the sidebar entry is the only affordance and the one worth checking.
  const sidebar = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((candidate) => /^批注( \d+)?$/.test(candidate.textContent.trim()))
    return button === undefined ? null : { text: button.textContent.trim(), visible: button.offsetParent !== null }
  })
  record('the sidebar entry is present', sidebar !== null, sidebar === null ? 'no button labelled 批注' : JSON.stringify(sidebar))
  record('nothing floats over the harness footer controls', await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((candidate) => /^批注( \d+)?$/.test(candidate.textContent.trim()))
    if (button === undefined) return true
    const footer = button.closest('footer, [class*="footer" i]') ?? button.parentElement
    // The badge was `position: fixed; left: 16; bottom: 16`; nothing with that geometry may exist
    // besides the harness's own controls.
    return [...document.querySelectorAll('button')].every((candidate) => {
      const style = getComputedStyle(candidate)
      if (style.position !== 'fixed' || style.left !== '16px' || style.bottom !== '16px') return true
      return candidate === button || footer === null || footer.contains(candidate)
    })
  }), 'a fixed pill at the bottom-left was the overlap')

  // ── the sidebar entry opens the annotation index ─────────────────────────
  //
  // It used to open a diagnostics card. That changed: the entry is the reader's way back to
  // their own annotations, and the diagnostics moved into Settings. This check follows the
  // entry to its real destination.
  if (sidebar !== null) {
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => /^批注( \d+)?$/.test(candidate.textContent.trim()))
      if (button !== undefined) button.click()
    })
    await new Promise((resolve) => setTimeout(resolve, 600))
    const index = await page.evaluate(() => {
      const panel = [...document.querySelectorAll('div')].find((candidate) => {
        const text = candidate.textContent
        return (text.startsWith('本会话 ') && text.includes('条批注')) || text.includes('选中回答中的一句话')
      })
      return panel === undefined ? null : panel.textContent.slice(0, 300)
    })
    record('clicking the sidebar entry opens the annotation index', index !== null, index === null ? 'no index appeared' : index.replace(/\n/g, ' | '))
    await shoot(page, 'index-open')
  }

  // ── session and transcript ────────────────────────────────────────────────
  const transcript = await page.evaluate(() => {
    const host = document.querySelector('[data-conversation-scroll]')
    if (host === null) return { found: false }
    const blocks = [...host.querySelectorAll('p, li, pre, blockquote, td, h1, h2, h3, h4, h5, h6')]
    return { found: true, blocks: blocks.length, chars: host.textContent.length }
  })
  // Not a check: a throwaway profile always starts on the empty-state hero, so
  // this is the expected starting state rather than a defect.
  process.stdout.write(`note: transcript before opening a session: ${transcript.blocks} prose block(s)\n`)

  // A fresh browser profile has no remembered session, so the app lands on the
  // empty-state hero. The sidebar tree, however, already lists every workspace
  // and session — as `[role="treeitem"]` elements, which is why matching on
  // buttons and list items found nothing.
  if (transcript.blocks === 0) {
    const targetTitle = await (async () => {
      try {
        const response = await fetch(`${base}/api/session.list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'probe-list', method: 'session.list', payload: {} }),
          signal: AbortSignal.timeout(10000),
        })
        const body = await response.json()
        const item = body?.result?.value?.items?.find((candidate) => candidate.sessionId === targetSession)
        const title = item?.projections?.values?.title
        return typeof title === 'string' ? title : ''
      } catch {
        return ''
      }
    })()

    const sessionTreeItems = await page.evaluate(() => [...document.querySelectorAll('[role="treeitem"]')]
      .map((element) => element.textContent.trim().replace(/\s+/g, ' ').slice(0, 50)))
    process.stdout.write(`sidebar tree items: ${sessionTreeItems.join(' | ') || '(none)'}\n`)

    if (targetTitle !== '') {
      const clicked = await page.evaluate((title) => {
        const item = [...document.querySelectorAll('[role="treeitem"]')]
          .find((element) => element.textContent.includes(title))
        if (item === undefined) return false
        item.click()
        // A handler on a child rather than the row itself is common enough to be
        // worth one retry before reporting failure.
        const child = item.querySelector('*')
        if (child !== null) child.click()
        return true
      }, targetTitle)
      process.stdout.write(`  clicking the tree item whose text contains "${targetTitle}": ${clicked ? 'clicked' : 'not found'}\n`)
      await new Promise((resolve) => setTimeout(resolve, 3000))
      await shoot(page, 'session-opened')
    }

    const reopened = await page.evaluate(() => {
      const host = document.querySelector('[data-conversation-scroll]')
      return host === null ? 0 : host.querySelectorAll('p, li, pre, blockquote, td').length
    })
    record('opening the stored session reveals its transcript', reopened > 0, `${reopened} prose block(s)`)
  }

  const proseBlocks = await page.evaluate(() => {
    const host = document.querySelector('[data-conversation-scroll]')
    return host === null ? 0 : host.querySelectorAll('p, li, pre, blockquote, td').length
  })

  if (proseBlocks === 0) {
    process.stdout.write('\nstill no prose; the selection steps cannot run.\n')
    process.stdout.write('screenshots: ' + SHOTS + '\n')
  } else {
    // ── selection → the side-thread button ──────────────────────────────────
    // This is the one thing no unit test can reach: a real DOM selection read
    // into a real fingerprint. Everything downstream of it is covered elsewhere,
    // so this probe deliberately stops before spending a model call.
    const selection = await page.evaluate(() => {
      const host = document.querySelector('[data-conversation-scroll]')
      const blocks = [...host.querySelectorAll('p, li, blockquote, td')]
      for (const block of blocks) {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null)
        let node
        while ((node = walker.nextNode())) {
          const text = node.nodeValue
          if (text.trim().length < 20) continue
          const start = text.indexOf('，') + 1 || 0
          const end = Math.min(text.length, start + 10)
          if (end - start < 6) continue
          const range = document.createRange()
          range.setStart(node, start)
          range.setEnd(node, end)
          const current = window.getSelection()
          current.removeAllRanges()
          current.addRange(range)
          // Scroll the block into view before the app measures anything. Without this
          // the selection sits wherever the transcript happens to be, which is usually
          // thousands of pixels above the viewport: the underline is then drawn off
          // screen and every screenshot omits the very thing the probe is about.
          block.scrollIntoView({ block: 'center' })
          document.dispatchEvent(new Event('selectionchange'))
          document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
          return { tag: block.tagName, quote: text.slice(start, end), blockChars: text.length, rects: range.getClientRects().length }
        }
      }
      return null
    })
    record('a selection was made programmatically', selection !== null, JSON.stringify(selection))
    probeQuote = selection === null ? '' : selection.quote
    await new Promise((resolve) => setTimeout(resolve, 700))
    await shoot(page, 'selection')

    const readSituation = () => page.evaluate(() => {
      const segments = [...document.querySelectorAll('div')].filter((candidate) => {
        const style = getComputedStyle(candidate)
        return style.position === 'fixed' && parseFloat(style.borderBottomWidth) > 0 && style.cursor === 'pointer'
      }).length
      const button = [...document.querySelectorAll('button')].find((candidate) => /^批注 \d/.test(candidate.textContent.trim()))
      return { segments, badge: button === undefined ? null : button.textContent.trim() }
    })

    // The baseline BEFORE this probe touches anything. The reader may already have
    // annotations of their own — the run that added this line had one — so every
    // later assertion compares against this rather than against zero.
    const baseline = await readSituation()

    const threadButton = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === '就此追问')
      if (button === undefined) return null
      const rect = button.getBoundingClientRect()
      return { left: Math.round(rect.left), top: Math.round(rect.top) }
    })
    record('the side-thread button appears for that selection', threadButton !== null, JSON.stringify(threadButton))

    if (threadButton !== null) {
      await page.evaluate(() => {
        const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === '就此追问')
        button.click()
      })
      // The click resolves the anchor over RPC before the popup opens, so this
      // waits on a round trip rather than on a render.
      await new Promise((resolve) => setTimeout(resolve, 1500))
      await shoot(page, 'thread-open')

      // Found by what only the popup has: a fixed black panel carrying a 发送
      // button. Matching on "some div with a dark background" would also match
      // the overlay itself in the dark theme.
      const opened = await page.evaluate(() => {
        const panel = [...document.querySelectorAll('div')].find((candidate) => {
          const style = getComputedStyle(candidate)
          if (style.position !== 'fixed') return false
          if (style.backgroundColor !== 'rgb(0, 0, 0)') return false
          if (style.borderTopWidth !== '1px') return false
          return [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '发送')
        })
        if (panel === undefined) return null
        const style = getComputedStyle(panel)
        return {
          text: panel.textContent.replace(/\s+/g, ' ').slice(0, 300),
          hasParagraph: panel.textContent.includes('本段原文'),
          hasInput: [...panel.querySelectorAll('textarea')].length > 0,
          hasDelete: [...panel.querySelectorAll('button')].some((button) => button.textContent.trim() === '删除批注'),
          background: style.backgroundColor,
          color: style.color,
          border: style.borderTopColor,
          left: Math.round(panel.getBoundingClientRect().left),
          top: Math.round(panel.getBoundingClientRect().top),
        }
      })
      record('clicking it opens the side thread', opened !== null, opened === null ? 'no popup appeared' : JSON.stringify({ left: opened.left, top: opened.top }))
      record('the thread carries the paragraph it was opened on', opened !== null && opened.hasParagraph === true, opened === null ? '' : opened.text.slice(0, 160))
      record('the thread has an input and a delete control', opened !== null && opened.hasInput && opened.hasDelete)
      // The settled colours: a black surface with white text and a white border,
      // deliberately not themed, so it reads the same in the light theme.
      record('the thread is black, white and bordered',
        opened !== null && opened.background === 'rgb(0, 0, 0)' && opened.color === 'rgb(255, 255, 255)' && opened.border === 'rgb(255, 255, 255)',
        opened === null ? '' : `${opened.background} / ${opened.color} / ${opened.border}`)

      // ── the resize corner, as a pointer actually experiences it ────────────
      //
      // This is the part no unit test can see. The popup clips itself with
      // `overflow: hidden` and an 8px corner radius, so "the grip is drawn" and "the
      // grip can be clicked" are different claims, and only the browser can settle the
      // second one. `elementFromPoint` on the centre of the drawn mark asks exactly the
      // question a reader's mouse asks.
      const readGrip = () => page.evaluate(() => {
        const panel = [...document.querySelectorAll('div')].find((candidate) => {
          const style = getComputedStyle(candidate)
          return style.position === 'fixed' && style.backgroundColor === 'rgb(0, 0, 0)'
            && [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '发送')
        })
        if (panel === undefined) return null
        const panelRect = panel.getBoundingClientRect()
        const base = {
          panel: { left: panelRect.left, top: panelRect.top, right: panelRect.right, bottom: panelRect.bottom },
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }
        const handle = [...panel.querySelectorAll('div')].find((candidate) => getComputedStyle(candidate).cursor === 'nwse-resize')
        if (handle === undefined) return { ...base, handle: false }
        const mark = handle.firstElementChild === null ? handle : handle.firstElementChild
        const markRect = mark.getBoundingClientRect()
        const centre = { x: markRect.left + markRect.width / 2, y: markRect.top + markRect.height / 2 }
        const hit = document.elementFromPoint(centre.x, centre.y)
        return {
          ...base,
          handle: true,
          markWidth: Math.round(markRect.width),
          markHeight: Math.round(markRect.height),
          painted: getComputedStyle(mark).backgroundImage !== 'none',
          markCentre: centre,
          hitCursor: hit === null ? '' : getComputedStyle(hit).cursor,
          hitInsideHandle: hit !== null && (hit === handle || handle.contains(hit)),
        }
      })

      const grip = await readGrip()
      record('the resize corner draws a grip the reader can see',
        grip !== null && grip.handle === true && grip.painted === true && grip.markWidth >= 12,
        grip === null ? 'no popup' : `mark ${grip.markWidth}x${grip.markHeight}, painted ${grip.painted}`)
      record('the drawn grip is inside the clickable target (the rounded corner does not clip it away)',
        grip !== null && grip.handle === true && grip.hitInsideHandle === true && grip.hitCursor === 'nwse-resize',
        grip === null ? '' : `hit ${grip.hitCursor}, inside the handle: ${grip.hitInsideHandle}`)
      record('an opened popup fits inside the viewport, header AND input box',
        grip !== null && grip.panel.bottom <= grip.viewport.height + 1,
        grip === null ? '' : `bottom ${Math.round(grip.panel.bottom)} of ${grip.viewport.height}`)

      if (grip !== null && grip.handle === true) {
        await page.mouse.move(grip.markCentre.x, grip.markCentre.y)
        await page.mouse.down()
        await page.mouse.move(grip.markCentre.x + 80, grip.markCentre.y + 40, { steps: 6 })
        await page.mouse.up()
        await new Promise((resolve) => setTimeout(resolve, 400))
        await shoot(page, 'popup-resized')
      }
      const resized = await readGrip()
      record('dragging the corner resizes the popup',
        grip !== null && resized !== null && grip.handle === true && resized.handle === true
          && Math.round(resized.panel.right - resized.panel.left) > Math.round(grip.panel.right - grip.panel.left)
          && Math.round(resized.panel.bottom - resized.panel.top) > Math.round(grip.panel.bottom - grip.panel.top),
        grip === null || resized === null
          ? ''
          : `${Math.round(grip.panel.right - grip.panel.left)}x${Math.round(grip.panel.bottom - grip.panel.top)} -> ${Math.round(resized.panel.right - resized.panel.left)}x${Math.round(resized.panel.bottom - resized.panel.top)}`)
      record('and the enlarged popup is pulled up to stay on screen',
        resized !== null && resized.panel.bottom <= resized.viewport.height + 1,
        resized === null ? '' : `bottom ${Math.round(resized.panel.bottom)} of ${resized.viewport.height}`)

      // ── minimized: width still adjustable, close button still clickable ─────
      const clickPanelButton = (text) => page.evaluate((label) => {
        const panel = [...document.querySelectorAll('div')].find((candidate) => {
          const style = getComputedStyle(candidate)
          return style.position === 'fixed' && style.backgroundColor === 'rgb(0, 0, 0)'
            && [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '发送')
        })
        if (panel === undefined) return false
        const button = [...panel.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === label)
        if (button === undefined) return false
        button.click()
        return true
      }, text)

      await clickPanelButton('—')
      await new Promise((resolve) => setTimeout(resolve, 300))
      await shoot(page, 'popup-minimized')
      const minimized = await page.evaluate(() => {
        const panel = [...document.querySelectorAll('div')].find((candidate) => {
          const style = getComputedStyle(candidate)
          return style.position === 'fixed' && style.backgroundColor === 'rgb(0, 0, 0)'
            && [...candidate.querySelectorAll('button')].length > 0
        })
        if (panel === undefined) return null
        const rect = panel.getBoundingClientRect()
        const strip = [...panel.querySelectorAll('div')].find((candidate) => getComputedStyle(candidate).cursor === 'ew-resize')
        const atStrip = document.elementFromPoint(rect.right - 3, rect.top + 8)
        const closeButton = [...panel.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === '×')
        const closeRect = closeButton === undefined ? null : closeButton.getBoundingClientRect()
        const atClose = closeRect === null
          ? null
          : document.elementFromPoint(closeRect.left + closeRect.width / 2, closeRect.top + closeRect.height / 2)
        return {
          hasStrip: strip !== undefined,
          stripCursor: atStrip === null ? '' : getComputedStyle(atStrip).cursor,
          closeReachable: atClose !== null && atClose.textContent.trim() === '×',
          height: Math.round(rect.height),
        }
      })
      record('a minimized popup can still be widened from its right edge',
        minimized !== null && minimized.hasStrip === true && minimized.stripCursor === 'ew-resize',
        minimized === null ? 'no popup' : `strip ${minimized.hasStrip}, cursor ${minimized.stripCursor}`)
      record('and the width strip does not cover the close button',
        minimized !== null && minimized.closeReachable === true,
        minimized === null ? '' : `close reachable: ${minimized.closeReachable}`)
      await clickPanelButton('▣')
      await new Promise((resolve) => setTimeout(resolve, 300))

      // ── a thread with no question must leave nothing behind ────────────────
      const afterOpen = await readSituation()
      record('opening a thread creates no annotation', afterOpen.badge === baseline.badge, `${baseline.badge} -> ${afterOpen.badge}`)

      await page.evaluate(() => {
        const panel = [...document.querySelectorAll('div')].find((candidate) => {
          const style = getComputedStyle(candidate)
          if (style.position !== 'fixed') return false
          if (style.backgroundColor !== 'rgb(0, 0, 0)') return false
          return [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '发送')
        })
        if (panel === undefined) return
        const close = [...panel.querySelectorAll('button')].find((button) => button.textContent.trim() === '×')
        if (close !== undefined) close.click()
      })
      await new Promise((resolve) => setTimeout(resolve, 600))
      await shoot(page, 'thread-closed')

      const afterClose = await page.evaluate(() => {
        const segments = [...document.querySelectorAll('div')].filter((candidate) => {
          const style = getComputedStyle(candidate)
          return style.position === 'fixed' && parseFloat(style.borderBottomWidth) > 0 && style.cursor === 'pointer'
        }).length
        const panel = [...document.querySelectorAll('div')].some((candidate) => {
          const style = getComputedStyle(candidate)
          return style.position === 'fixed' && style.backgroundColor === 'rgb(0, 0, 0)'
            && [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '发送')
        })
        const button = [...document.querySelectorAll('button')].find((candidate) => /^批注 \d/.test(candidate.textContent.trim()))
        return { segments, panel, badge: button === undefined ? null : button.textContent.trim() }
      })
      record('closing a thread that was never asked anything leaves nothing behind',
        afterClose.panel === false
          && afterClose.segments === baseline.segments
          && afterClose.badge === baseline.badge,
        `panel ${afterClose.panel}, segments ${baseline.segments} -> ${afterClose.segments}, badge ${baseline.badge} -> ${afterClose.badge}`)

      if (ASK) {
        // ── the whole chain, as a reader experiences it ─────────────────────
        // Re-select and reopen: asking needs a thread, and the one above was
        // deliberately closed to prove that closing it left nothing behind.
        await page.evaluate(() => {
          const host = document.querySelector('[data-conversation-scroll]')
          const blocks = [...host.querySelectorAll('p, li, blockquote, td')]
          for (const block of blocks) {
            const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null)
            let node
            while ((node = walker.nextNode())) {
              const text = node.nodeValue
              if (text.trim().length < 20) continue
              const start = text.indexOf('，') + 1 || 0
              const end = Math.min(text.length, start + 10)
              if (end - start < 6) continue
              const range = document.createRange()
              range.setStart(node, start)
              range.setEnd(node, end)
              const current = window.getSelection()
              current.removeAllRanges()
              current.addRange(range)
              // Same reason as the first selection: without this the underline is
              // drawn wherever the block actually is, which is usually outside the
              // viewport, so the screenshots would not show it.
              block.scrollIntoView({ block: 'center' })
              document.dispatchEvent(new Event('selectionchange'))
              document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
              return
            }
          }
        })
        await new Promise((resolve) => setTimeout(resolve, 600))
        await page.evaluate(() => {
          const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === '就此追问')
          if (button !== undefined) button.click()
        })
        await new Promise((resolve) => setTimeout(resolve, 1500))

        const readPopup = () => page.evaluate(() => {
          const panel = [...document.querySelectorAll('div')].find((candidate) => {
            const style = getComputedStyle(candidate)
            if (style.position !== 'fixed') return false
            if (style.backgroundColor !== 'rgb(0, 0, 0)') return false
            return [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '发送' || button.textContent.trim() === '停止')
          })
          if (panel === undefined) return null
          // The message body is the scrolling child. "The first child that has no
          // 发送 button" picks the HEADER instead — whose text is the title and
          // round count and therefore never grows, which reads as "no streaming".
          const body = [...panel.children].find((child) => getComputedStyle(child).overflowY === 'auto')
          return {
            text: panel.textContent,
            answer: body === undefined ? '' : body.textContent,
          }
        })

        const before = await readPopup()
        record('a thread is open for the question', before !== null)

        // Typed through real keyboard events, so React's own onChange runs.
        // The question asks for a code span and a fenced block on purpose: the A1
        // checks below need both surfaces present to prove the Markdown renderer and
        // its pinned theme tokens are doing something.
        const typed = await (async () => {
          const fields = await page.$$('textarea')
          for (const field of fields) {
            const placeholder = await (await field.getProperty('placeholder')).jsonValue()
            if (typeof placeholder === 'string' && placeholder.includes('追问')) {
              await field.focus()
              await page.keyboard.type('一句话说明关键点，并给一个行内代码示例和一个代码块。')
              return true
            }
          }
          return false
        })()
        record('the question can be typed into the thread', typed, 'real keyboard events, not a value assignment')
        await shoot(page, 'thread-typed')

        await page.keyboard.press('Enter')

        // Sampled over time: an answer that appears all at once and one that
        // streams look identical in a single reading.
        const growth = []
        let committed = false
        let failed = ''
        const deadline = Date.now() + 120000
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 400))
          const now = await readPopup()
          if (now === null) {
            failed = 'the thread disappeared while answering'
            break
          }
          const length = now.answer.length
          if (growth.length === 0 || growth[growth.length - 1] !== length) growth.push(length)
          if (/已保存 1 轮/.test(now.text)) {
            committed = true
            break
          }
          if (/未保存到会话|生成失败/.test(now.text)) {
            failed = now.text.replace(/\s+/g, ' ').slice(-200)
            break
          }
        }

        record('the answer streams into the thread', growth.length >= 2, `answer length went ${growth.slice(0, 8).join(' -> ')}${growth.length > 8 ? ' …' : ''}`)
        record('the round commits and the thread says so', committed, failed === '' ? '已保存 1 轮' : failed)
        await shoot(page, 'thread-answered')

        const afterAsk = await page.evaluate(() => {
          const segments = [...document.querySelectorAll('div')].filter((candidate) => {
            const style = getComputedStyle(candidate)
            return style.position === 'fixed' && parseFloat(style.borderBottomWidth) > 0 && style.cursor === 'pointer'
          }).length
          const button = [...document.querySelectorAll('button')].find((candidate) => /^批注 \d/.test(candidate.textContent.trim()))
          return { segments, badge: button === undefined ? null : button.textContent.trim() }
        })
        record('the committed round draws the underline', afterAsk.segments > 0, `${afterAsk.segments} segment(s), badge ${afterAsk.badge}`)

        // ── A1: is the answer really rendered, and readable in both themes? ──
        //
        // The unit tests drive a stand-in renderer, so they prove the wiring and
        // nothing about the real `MarkdownText` — a `React.memo` object reached
        // through the shell's static registry, styled by theme tokens. Only a real
        // browser with the real CSS can answer that.
        const readRendered = () => page.evaluate(() => {
          const panel = [...document.querySelectorAll('div')].find((candidate) => {
            const style = getComputedStyle(candidate)
            return style.position === 'fixed' && style.backgroundColor === 'rgb(0, 0, 0)'
              && [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '删除批注')
          })
          if (panel === undefined) return null
          const body = [...panel.children].find((child) => getComputedStyle(child).overflowY === 'auto')
          const root = getComputedStyle(panel)
          const paragraphs = body === undefined ? 0 : body.querySelectorAll('p').length
          const blocks = body === undefined ? 0 : body.querySelectorAll('pre').length
          const code = body === undefined ? 0 : body.querySelectorAll('code').length
          // The inline-code surface is the one that would be invisible in the light
          // theme, so read what the browser actually computed for it.
          const inline = body === undefined ? null : body.querySelector('code')
          const inlineStyle = inline === null ? null : getComputedStyle(inline)
          const theme = document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
          // The underline itself: what the reader actually sees, and the thing this
          // section changed. Read from the DOM rather than trusted to the constant.
          const segment = [...document.querySelectorAll('div')].find((candidate) => {
            const style = getComputedStyle(candidate)
            return style.position === 'fixed' && parseFloat(style.borderBottomWidth) > 0 && style.cursor === 'pointer'
          })
          const segmentStyle = segment === undefined ? null : getComputedStyle(segment)
          return {
            theme,
            paragraphs,
            blocks,
            segmentColor: segmentStyle === null ? null : segmentStyle.borderBottomColor,
            segmentWidth: segmentStyle === null ? null : segmentStyle.borderBottomWidth,
            code,
            inlineColor: inlineStyle === null ? null : inlineStyle.color,
            inlineBackground: inlineStyle === null ? null : inlineStyle.backgroundColor,
            pinnedCodeBlock: root.getPropertyValue('--dsw-alias-markdown-code-block').trim(),
            pinnedInlineCode: root.getPropertyValue('--dsw-alias-markdown-inline-code').trim(),
            pinnedShikiForeground: root.getPropertyValue('--shiki-foreground').trim(),
          }
        })

        // Force each theme rather than assuming the page starts in the light one.
        // The app remembers its own choice, so a reading taken before touching the
        // attribute can already be dark — which is how the first version of this
        // check compared dark against dark and passed without testing anything.
        const originalDark = await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))
        await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
        await new Promise((resolve) => setTimeout(resolve, 250))
        const light = await readRendered()
        await shoot(page, 'thread-light-theme')

        await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
        await new Promise((resolve) => setTimeout(resolve, 250))
        await shoot(page, 'thread-dark-theme')
        const dark = await readRendered()

        record('the answer is rendered as Markdown, not literal text', light !== null && light.paragraphs > 0,
          light === null ? 'no popup' : `${light.paragraphs} <p>, ${light.blocks} <pre>, ${light.code} <code>`)
        record('both themes were really sampled', light !== null && dark !== null && light.theme === 'light' && dark.theme === 'dark',
          `sampled ${light?.theme} then ${dark?.theme} (the page started ${originalDark ? 'dark' : 'light'})`)

        // The pin is proved by equality, not by eye: the static palette is the same
        // under both theme selectors, so a pinned token must not move.
        record('the popup pins the code surfaces to one value in both themes',
          light !== null && dark !== null
            && light.pinnedCodeBlock === dark.pinnedCodeBlock
            && light.pinnedInlineCode === dark.pinnedInlineCode
            && light.pinnedShikiForeground === dark.pinnedShikiForeground
            && light.pinnedCodeBlock !== '',
          light === null || dark === null
            ? 'no popup'
            : `code-block ${light.pinnedCodeBlock} / inline-code ${light.pinnedInlineCode} in both themes`)

        const contrast = (foreground, background) => {
          const parse = (value) => {
            const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value ?? '')
            return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
          }
          const a = parse(foreground)
          const b = parse(background)
          if (a === null || b === null) return null
          return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])
        }
        // Inline code inherits its text colour from the popup, so the surface under
        // it must differ from white in BOTH themes. Unpinned, the light theme gives
        // `bluish-100` — a near-white box under white text.
        const lightDistance = light === null ? null : contrast('rgb(255,255,255)', light.inlineBackground)
        const darkDistance = dark === null ? null : contrast('rgb(255,255,255)', dark.inlineBackground)
        record('inline code keeps contrast against the white popup text in both themes',
          lightDistance !== null && darkDistance !== null && lightDistance > 60 && darkDistance > 60,
          `inline code background: light ${light?.inlineBackground} (distance ${lightDistance}), dark ${dark?.inlineBackground} (distance ${darkDistance})`)

        // Red, and adaptive. The alias resolves to `red-600` in the light theme and
        // `red-400` in the dark one, so two DIFFERENT values prove the token is doing
        // the adapting rather than a literal being painted in both. "Red family" is
        // tested as r > g + 60, which the previous green fails.
        const looksRed = (value) => {
          const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value ?? '')
          return match !== null && Number(match[1]) > Number(match[2]) + 60
        }
        record("the underline takes the theme's error colour and adapts per theme",
          looksRed(light?.segmentColor) && looksRed(dark?.segmentColor) && light?.segmentColor !== dark?.segmentColor,
          `light ${light?.segmentColor} / ${light?.segmentWidth}, dark ${dark?.segmentColor} / ${dark?.segmentWidth}`)

        // Put the page back the way it was found.
        await page.evaluate((wasDark) => {
          if (wasDark) document.body.setAttribute('data-ds-dark-theme', '')
          else document.body.removeAttribute('data-ds-dark-theme')
        }, originalDark)

        // ── delete from the popup, where the reader already is ─────────────
        //
        // Relative, not absolute. The first version asserted "no underlines remain",
        // which only holds when the probe's annotation is the session's only one —
        // and it broke the moment the reader had an annotation of their own. What
        // this actually has to show is that deleting THIS one removes ITS underline
        // and closes ITS thread.
        const beforeDelete = await page.evaluate(() => {
          const segments = [...document.querySelectorAll('div')].filter((candidate) => {
            const style = getComputedStyle(candidate)
            return style.position === 'fixed' && parseFloat(style.borderBottomWidth) > 0 && style.cursor === 'pointer'
          }).length
          const button = [...document.querySelectorAll('button')].find((candidate) => /^批注 \d/.test(candidate.textContent.trim()))
          const count = button === undefined ? null : Number(/\d+/.exec(button.textContent.trim())[0])
          return { segments, count, badge: button === undefined ? null : button.textContent.trim() }
        })

        await page.evaluate(() => {
          const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === '删除批注')
          if (button !== undefined) button.click()
        })
        await new Promise((resolve) => setTimeout(resolve, 300))
        await page.evaluate(() => {
          const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === '确认删除？')
          if (button !== undefined) button.click()
        })
        await new Promise((resolve) => setTimeout(resolve, 1500))
        await shoot(page, 'thread-deleted')

        const afterDelete = await page.evaluate(() => {
          const segments = [...document.querySelectorAll('div')].filter((candidate) => {
            const style = getComputedStyle(candidate)
            return style.position === 'fixed' && parseFloat(style.borderBottomWidth) > 0 && style.cursor === 'pointer'
          }).length
          const panel = [...document.querySelectorAll('div')].some((candidate) => {
            const style = getComputedStyle(candidate)
            return style.position === 'fixed' && style.backgroundColor === 'rgb(0, 0, 0)'
              && [...candidate.querySelectorAll('button')].some((button) => button.textContent.trim() === '删除批注')
          })
          const button = [...document.querySelectorAll('button')].find((candidate) => /^批注 \d/.test(candidate.textContent.trim()))
          const count = button === undefined ? null : Number(/\d+/.exec(button.textContent.trim())[0])
          return { segments, count, panel, badge: button === undefined ? null : button.textContent.trim() }
        })
        record('deleting from the thread removes its underline and closes it',
          afterDelete.panel === false
            && beforeDelete.count !== null && afterDelete.count === beforeDelete.count - 1
            && afterDelete.segments < beforeDelete.segments,
          `badge ${beforeDelete.badge} -> ${afterDelete.badge}, segments ${beforeDelete.segments} -> ${afterDelete.segments}, panel ${afterDelete.panel}`)
      }
    }
  }

  if (consoleLines.length > 0) {
    process.stdout.write('\nbrowser console:\n')
    for (const line of consoleLines.slice(0, 25)) process.stdout.write(`  ${line}\n`)
  }

  // Leave the session as it was found. The probe creates a real annotation to
  // test drawing, and a tool that leaves litter in the user's data is not one
  // they can run again without thinking about it.
  if (targetSession !== '') {
    try {
      const call = async (method, payload) => {
        const response = await fetch(`${base}/inline-annotations/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, payload }),
          signal: AbortSignal.timeout(10000),
        })
        return response.json()
      }
      const listed = await call('list', { sessionId: targetSession })
      const active = (listed?.value?.annotations ?? []).filter((annotation) => annotation.revokedAt === null)
      // Exact text, not a time window: a time-based rule would sweep up the
      // reader's own annotations, which is not this script's to delete.
      const mine = probeQuote === ''
        ? []
        : active.filter((annotation) => annotation.anchor.quote === probeQuote)
      for (const annotation of mine) {
        await call('revoke', { sessionId: targetSession, id: annotation.id, revokedAt: Date.now() })
      }
      if (mine.length > 0) process.stdout.write(`\ncleaned up ${mine.length} probe-created annotation(s)\n`)
    } catch (error) {
      process.stdout.write(`\ncleanup failed: ${String(error?.message ?? error)}\n`)
    }
  }

  await page.close()
} catch (error) {
  record('the probe ran', false, String(error?.message ?? error))
} finally {
  if (browser !== undefined) await browser.close().catch(() => {})
}

// Counted from what was actually written, not from what was attempted. The first
// version of this line named the directory unconditionally, which read as evidence
// while the directory held no images at all. Recorded BEFORE the report is written,
// so the report contains the final check too.
record('the run wrote its screenshots', shotFiles.length > 0, `${shotFiles.length} image(s) in ${SHOTS}`)
writeFileSync(join(SHOTS, 'probe-report.json'), `${JSON.stringify({ at: new Date().toISOString(), base, shots: shotFiles, results }, null, 2)}\n`)

const passed = results.filter((entry) => entry.ok).length
process.stdout.write(`\n${passed}/${results.length} checks passed\n`)
process.exitCode = passed === results.length ? 0 : 1
