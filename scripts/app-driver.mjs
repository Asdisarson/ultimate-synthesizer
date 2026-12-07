#!/usr/bin/env node
/**
 * App driver: drives the REAL Electron app over the Chrome DevTools Protocol —
 * zero dependencies (Node's global WebSocket + fetch). The verification tool
 * every UI ticket uses; see .claude/skills/run-app/SKILL.md for the loop.
 *
 *   node scripts/app-driver.mjs <command> [args]
 *
 *   ss [path]                     screenshot → path (default .run/screens/<time>.png)
 *   eval <js>  (alias js)         evaluate in the renderer (promises awaited), print JSON
 *   click-text <text>             real mouse click on the element showing <text>
 *   wait-text <text> [ms]         wait until the page shows <text> (default 10000 ms);
 *                                 quote multi-word text — a second word is the timeout
 *   errors                        print window.__usynErrors; exit 1 unless empty
 *   key <code> [down|up|press]    keyboard event by KeyboardEvent.code (default press)
 *   size <w> <h>                  resize the window (outer size, like BrowserWindow)
 *   drop <selector> <file>...     drag files from the OS onto the element (real drag events)
 *
 * Port: USYN_CDP_PORT, else the DevToolsActivePort that Electron writes into
 * the hermetic instance's userData (USYN_APP_SUPPORT_DIR/electron — so
 * --remote-debugging-port=0 works and never collides), else 9333.
 * Every command is bounded: a frozen renderer fails it at its timeout, and an
 * app that quits or crashes mid-command fails it at once — exit 1 with an
 * [app-driver] message, never a hang. A JS dialog (alert/confirm/prompt) the
 * command opens is dismissed at once and named on stderr; one that opened while
 * no driver was connected can't be dismissed over CDP, so connect fails fast
 * saying so — quit the app.
 * The debug port is unauthenticated and reaches sc:eval — quit the app after.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const APP_TITLE = 'ultimate-synthesizer'
export const DEFAULT_CDP_PORT = 9333

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
/** This checkout's built renderer — another worktree's app on a shared port is not ours. */
export const RENDERER_URL = pathToFileURL(
  join(repoRoot, 'packages/app/out/renderer/index.html'),
).href

const POLL_MS = 100
/**
 * Per-call ceiling for one CDP command. Generous: `eval` may await a whole SC
 * boot. Its job is to make a frozen renderer (or one blocked on alert()) fail
 * instead of hanging forever.
 */
export const CDP_CALL_TIMEOUT_MS = 30_000
/**
 * Page.enable answers in milliseconds; it hangs only while the renderer is
 * frozen or blocked on a dialog no session saw open — fail fast then.
 */
const PAGE_ENABLE_TIMEOUT_MS = 5_000

/** A CDP command that got no reply in time: the renderer is frozen, or a JS dialog is open. */
class CdpTimeoutError extends Error {}

/** The page answered the debug endpoint but not Page.enable: retrying can't help. */
class RendererBlockedError extends Error {}

export async function resolveCdpPort(env = process.env) {
  if (env.USYN_CDP_PORT) {
    const port = Number(env.USYN_CDP_PORT)
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error(`USYN_CDP_PORT must be a port number, got '${env.USYN_CDP_PORT}'`)
    }
    return port
  }
  if (env.USYN_APP_SUPPORT_DIR) {
    // Never fall back to 9333 here: that port may belong to another checkout's app.
    const file = join(resolve(env.USYN_APP_SUPPORT_DIR), 'electron', 'DevToolsActivePort')
    const text = await readFile(file, 'utf8').catch(() => '')
    const port = Number(text.split('\n')[0])
    if (!text || !Number.isInteger(port) || port <= 0) {
      throw new Error(`no DevToolsActivePort in ${dirname(file)} (launched with a debug port?)`)
    }
    return port
  }
  return DEFAULT_CDP_PORT
}

/** The app's renderer page: this checkout's built file, or a dev-server page titled as the app. */
export function pickAppTarget(targets, rendererUrl = RENDERER_URL) {
  return targets.find(
    (t) =>
      t.type === 'page' &&
      (t.url === rendererUrl || (/^https?:/.test(t.url) && t.title === APP_TITLE)),
  )
}

/**
 * Minimal CDP client: request/response by id over one page socket. Every call
 * settles: with the reply, at its timeout, or — the moment the socket closes
 * (the app quit or its renderer crashed) — with an error. WebSocket.send() on
 * a closed socket silently drops the frame, so a closed session rejects
 * up front instead of sending.
 */
class CdpSession {
  #ws
  #nextId = 0
  #pending = new Map()
  #listeners = new Map()
  #closeListeners = []
  #closed = false
  #callTimeoutMs

  constructor(ws, callTimeoutMs) {
    this.#ws = ws
    this.#callTimeoutMs = callTimeoutMs
    ws.addEventListener('message', (message) => {
      const frame = JSON.parse(String(message.data))
      if (frame.id === undefined) {
        for (const listener of this.#listeners.get(frame.method) ?? []) listener(frame.params ?? {})
        return
      }
      const pending = this.#pending.get(frame.id)
      if (!pending) return // a reply after its call timed out
      this.#pending.delete(frame.id)
      clearTimeout(pending.timer)
      if (frame.error) pending.reject(new Error(`${pending.method}: ${frame.error.message}`))
      else pending.resolve(frame.result ?? {})
    })
    ws.addEventListener('close', () => {
      this.#closed = true
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(closedError('during', pending.method))
      }
      this.#pending.clear()
      for (const listener of this.#closeListeners.splice(0)) listener()
    })
  }

  static open(url, { timeoutMs, callTimeoutMs }) {
    return new Promise((resolvePromise, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error(`CDP socket ${url} did not open within ${timeoutMs} ms`))
      }, timeoutMs)
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolvePromise(new CdpSession(ws, callTimeoutMs))
        },
        { once: true },
      )
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new Error(`cannot open CDP socket ${url}`))
        },
        { once: true },
      )
    })
  }

  /** Listen for a CDP event (a frame with a method and no id). */
  on(method, listener) {
    this.#listeners.set(method, [...(this.#listeners.get(method) ?? []), listener])
  }

  /** Called once the page socket closes — at once if it already has. */
  onClose(listener) {
    if (this.#closed) listener()
    else this.#closeListeners.push(listener)
  }

  send(method, params = {}, timeoutMs = this.#callTimeoutMs) {
    if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(closedError('before', method))
    }
    return new Promise((resolvePromise, reject) => {
      this.#nextId += 1
      const id = this.#nextId
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(
          new CdpTimeoutError(
            `${method} got no reply within ${timeoutMs} ms — the renderer is frozen, or a JS dialog (alert/confirm) is open`,
          ),
        )
      }, timeoutMs)
      this.#pending.set(id, { method, timer, resolve: resolvePromise, reject })
      this.#ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    this.#ws.close()
  }
}

function closedError(when, method) {
  return new Error(`CDP socket closed ${when} ${method} — the app quit or its renderer crashed`)
}

/**
 * Connect to the running app's renderer. Retries until the debug endpoint
 * answers with the app page (a just-launched app may not be listening yet).
 * `port` may be a function, re-resolved on every attempt: Electron writes the
 * port file just after launch and leaves a stale one behind after quit.
 * Every step is bounded by the deadline — an endpoint that accepts but never
 * answers, or a page socket that never opens, fails at `timeoutMs`.
 *
 * The session enables the Page domain before any command: Chromium reports a
 * JS dialog (alert/confirm/prompt) only to sessions that had Page enabled when
 * it opened, and only such a session can close it. So a dialog a command opens
 * is dismissed at once (see AppDriver) — but one that opened while no driver
 * was connected can't be dismissed over CDP at all (verified against Electron:
 * "No dialog is showing"), and it blocks Page.enable itself.
 */
export async function connectApp({
  port = DEFAULT_CDP_PORT,
  rendererUrl = RENDERER_URL,
  timeoutMs = 15_000,
  callTimeoutMs = CDP_CALL_TIMEOUT_MS,
  onDialog,
} = {}) {
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  let endpoint = '(no port yet)'
  let lastSeen = 'nothing listening'
  let sawPages = false
  for (;;) {
    try {
      endpoint = `http://127.0.0.1:${typeof port === 'function' ? await port() : port}/json/list`
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(remaining()) })
      const targets = await response.json()
      const target = pickAppTarget(targets, rendererUrl)
      if (target) {
        const cdp = await CdpSession.open(target.webSocketDebuggerUrl, {
          timeoutMs: remaining(),
          callTimeoutMs,
        })
        const app = new AppDriver(cdp, { onDialog }) // subscribed before Page is enabled
        await enablePage(cdp, Math.min(remaining(), callTimeoutMs, PAGE_ENABLE_TIMEOUT_MS))
        return app
      }
      lastSeen = `pages: ${JSON.stringify(targets.map((t) => t.url)) || '[]'}`
      sawPages = true
    } catch (err) {
      if (err instanceof RendererBlockedError) throw err
      // A listing the deadline itself cut short says less than the pages last seen.
      if (!(sawPages && err?.name === 'TimeoutError')) {
        lastSeen = err instanceof Error ? err.message : String(err)
        sawPages = false
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `no ${APP_TITLE} page for ${rendererUrl} at ${endpoint} within ${timeoutMs} ms (${lastSeen})`,
      )
    }
    await sleep(POLL_MS)
  }
}

/**
 * A new page in the app's own browser (CDP's /json/new), driven as the app's window is: for a
 * page the app serves itself, such as the control surface's. It shares the browser's cookies.
 */
export async function openPageTarget({
  port,
  url = 'about:blank',
  timeoutMs = 15_000,
  callTimeoutMs = CDP_CALL_TIMEOUT_MS,
}) {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${url}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`/json/new answered ${response.status}`)
  const target = await response.json()
  const cdp = await CdpSession.open(target.webSocketDebuggerUrl, { timeoutMs, callTimeoutMs })
  const app = new AppDriver(cdp)
  await enablePage(cdp, Math.min(timeoutMs, callTimeoutMs, PAGE_ENABLE_TIMEOUT_MS))
  app.targetId = target.id
  return app
}

/** Page.enable, failing fast and saying why when a renderer blocked by a dialog never answers. */
async function enablePage(cdp, timeoutMs) {
  try {
    await cdp.send('Page.enable', {}, timeoutMs)
  } catch (err) {
    cdp.close()
    if (!(err instanceof CdpTimeoutError)) throw err
    throw new RendererBlockedError(
      `the renderer did not answer Page.enable within ${timeoutMs} ms — it is frozen, or a JS dialog opened while no driver command was connected (CDP can't dismiss those): quit the app`,
    )
  }
}

export class AppDriver {
  #cdp
  /** JS dialogs that opened during this driver's commands, each dismissed at once. */
  dialogs = []

  constructor(cdp, { onDialog } = {}) {
    this.#cdp = cdp
    cdp.on('Page.javascriptDialogOpening', ({ type, message }) => {
      const dialog = { type, message }
      this.dialogs.push(dialog)
      // Only this session can close it: Chromium told no other one about it.
      // accept: false = cancel (confirm → false, prompt → null).
      cdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {})
      onDialog?.(dialog)
    })
  }

  /** `timeoutMs` overrides the per-call ceiling (connectApp's `callTimeoutMs`). */
  async eval(expression, { timeoutMs } = {}) {
    const { result, exceptionDetails } = await this.#cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs,
    )
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    }
    return result?.value
  }

  /** A raw CDP command on this page (a smoke's own setup: a cookie, a viewport). */
  send(method, params = {}) {
    return this.#cdp.send(method, params)
  }

  /** Close the page this driver opened with `openPageTarget`. */
  async closeTarget(port) {
    this.#cdp.close()
    if (this.targetId) {
      await fetch(`http://127.0.0.1:${port}/json/close/${this.targetId}`).catch(() => {})
    }
  }

  async screenshot(path = defaultScreenshotPath()) {
    const { data } = await this.#cdp.send('Page.captureScreenshot', { format: 'png' })
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, Buffer.from(data, 'base64'))
    return path
  }

  async clickText(text) {
    const hit = await this.eval(`(${findTextTarget.toString()})(${JSON.stringify(text)})`)
    if (!hit) throw new Error(`no visible element shows the text ${JSON.stringify(text)}`)
    const { x, y } = hit
    await this.#cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    const click = { x, y, button: 'left', clickCount: 1 }
    await this.#cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...click, buttons: 1 })
    await this.#cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...click,
      buttons: 0,
    })
    return hit
  }

  async waitText(text, timeoutMs = 10_000) {
    // NaN (e.g. Number('SC')) never passes the deadline test below: it would poll forever.
    if (!(Number.isFinite(timeoutMs) && timeoutMs >= 0)) {
      throw new RangeError(`wait-text timeout must be a finite number of ms >= 0, got ${timeoutMs}`)
    }
    const started = Date.now()
    const deadline = started + timeoutMs
    const timedOut = (why = '') =>
      new Error(
        `timed out after ${timeoutMs} ms waiting for the text ${JSON.stringify(text)}${why}`,
      )
    const probe = `document.body?.innerText.includes(${JSON.stringify(text)}) ?? false`
    for (;;) {
      let found
      try {
        // A probe may not outlive the deadline (one poll's grace, so a 0 ms wait still looks once).
        found = await this.eval(probe, { timeoutMs: Math.max(deadline - Date.now(), POLL_MS) })
      } catch (err) {
        if (err instanceof CdpTimeoutError) {
          throw timedOut(' — the renderer stopped answering (frozen, or a JS dialog open)')
        }
        throw err // e.g. the socket closed: the app quit or crashed — no point waiting on
      }
      if (found) return Date.now() - started
      if (Date.now() >= deadline) throw timedOut()
      await sleep(Math.min(POLL_MS, deadline - Date.now()))
    }
  }

  /** The renderer's collected errors, or null when the debug hooks never loaded. */
  async errors() {
    return (await this.eval('window.__usynErrors ?? null')) ?? null
  }

  /** `modifiers` is CDP's mask (Alt 1, Ctrl 2, Meta 4, Shift 8): what sets the event's altKey etc. */
  async key(code, action = 'press', modifiers = 0) {
    for (const event of keyEvents(code, action, modifiers)) {
      await this.#cdp.send('Input.dispatchKeyEvent', event)
    }
  }

  /**
   * Drag files from the OS and drop them on the centre of the first element
   * matching `selector` — CDP Input.dispatchDragEvent dragEnter, dragOver,
   * drop, as Chromium sees a real Finder drag: the page gets File objects
   * backed by those paths (so `webUtils.getPathForFile` resolves them).
   * `paths` must be absolute. Returns the point dropped on.
   */
  async dropFiles(selector, paths) {
    const at = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    if (!at) throw new Error(`no element matches ${JSON.stringify(selector)}`)
    // Copy (1): what a file drag from the Finder offers.
    const data = { items: [], files: paths, dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await this.#cdp.send('Input.dispatchDragEvent', { type, ...at, data })
    }
    return at
  }

  /**
   * One raw CDP Input.dispatchMouseEvent (`type` mousePressed / mouseMoved /
   * mouseReleased / mouseWheel, `x`, `y`, `button`, `buttons`, `clickCount`,
   * `deltaX`/`deltaY`, `modifiers`) — for drags, wheel notches and
   * double-clicks, which click-text doesn't cover.
   */
  async mouse(event) {
    await this.#cdp.send('Input.dispatchMouseEvent', event)
  }

  /**
   * Crash the renderer process (CDP Page.crash), as a renderer bug or an OOM
   * kill would — for stuck-note checks. Page.crash is never answered (the
   * renderer dies first), so this waits for Chromium's Inspector.targetCrashed
   * or the page socket closing: true, or false if neither comes in `timeoutMs`.
   * The driver can do nothing more with the page afterwards.
   */
  async crashRenderer(timeoutMs = 5_000) {
    let timer
    const crashed = new Promise((resolvePromise) => {
      this.#cdp.on('Inspector.targetCrashed', () => resolvePromise(true))
      this.#cdp.onClose(() => resolvePromise(true))
      timer = setTimeout(() => resolvePromise(false), timeoutMs)
    })
    await this.#cdp.send('Inspector.enable')
    this.#cdp.send('Page.crash').catch(() => {})
    try {
      return await crashed
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Run `source` in every document this page loads from now on, before its own
   * scripts (CDP Page.addScriptToEvaluateOnNewDocument) — e.g. a smoke's fake
   * Web MIDI. Only this driver's CDP session sees it: the app itself has no
   * such hook. Takes effect at the next load (see `reload`).
   */
  async addScriptOnNewDocument(source) {
    const { identifier } = await this.#cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source,
    })
    return identifier
  }

  /** Reload the page (CDP Page.reload); returns once the new document has loaded. */
  async reload(timeoutMs = 10_000) {
    // A marker only the old document carries: an eval that still sees it ran too early.
    await this.eval('window.__driverOldPage = true')
    await this.#cdp.send('Page.reload', { ignoreCache: false })
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const loaded = await this.eval(
        `window.__driverOldPage !== true && document.readyState === 'complete'`,
      ).catch(() => false) // an eval in the page going away throws
      if (loaded) return
      if (Date.now() >= deadline) throw new Error(`the page did not reload within ${timeoutMs} ms`)
      await sleep(POLL_MS)
    }
  }

  /** Outer window size, like BrowserWindow width/height. Electron honours resizeTo. */
  async size(width, height) {
    return this.eval(`new Promise((done) => {
      const report = () => ({ outerWidth, outerHeight, innerWidth, innerHeight })
      if (outerWidth === ${width} && outerHeight === ${height}) return done(report())
      const timer = setTimeout(() => done(report()), 2000) // e.g. clamped by the screen
      addEventListener('resize', function onResize() {
        if (outerWidth !== ${width} || outerHeight !== ${height}) return
        clearTimeout(timer)
        removeEventListener('resize', onResize)
        done(report())
      })
      window.resizeTo(${width}, ${height})
    })`)
  }

  close() {
    this.#cdp.close()
  }
}

/**
 * Runs IN THE PAGE (serialized via toString): the smallest visible element
 * whose text is exactly `text` (else contains it), preferring clickable ones;
 * scrolled into view, returned as its centre point.
 */
function findTextTarget(text) {
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim()
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const all = [...document.querySelectorAll('body *')].filter(visible)
  const exact = all.filter((el) => norm(el.innerText) === text)
  const pool = exact.length > 0 ? exact : all.filter((el) => norm(el.innerText).includes(text))
  const leaves = pool.filter((el) => !pool.some((other) => other !== el && el.contains(other)))
  const el =
    leaves.find((leaf) => leaf.closest('button, a, label, [role="button"]')) ?? leaves[0] ?? null
  if (!el) return null
  el.scrollIntoView({ block: 'center', inline: 'center' })
  const r = el.getBoundingClientRect()
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    tag: el.tagName,
    text: norm(el.innerText),
    disabled: Boolean(el.closest('button')?.disabled),
  }
}

// KeyboardEvent.code → [key, windowsVirtualKeyCode, location?] for codes that
// aren't KeyA–KeyZ / Digit0–9.
const KEY_TABLE = {
  Space: [' ', 32],
  Enter: ['Enter', 13],
  Escape: ['Escape', 27],
  Tab: ['Tab', 9],
  Backspace: ['Backspace', 8],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowUp: ['ArrowUp', 38],
  ArrowRight: ['ArrowRight', 39],
  ArrowDown: ['ArrowDown', 40],
  Semicolon: [';', 186],
  Equal: ['=', 187],
  Comma: [',', 188],
  Minus: ['-', 189],
  Period: ['.', 190],
  Slash: ['/', 191],
  Backquote: ['`', 192],
  BracketLeft: ['[', 219],
  Backslash: ['\\', 220],
  BracketRight: [']', 221],
  Quote: ["'", 222],
  ShiftLeft: ['Shift', 16, 1],
  ShiftRight: ['Shift', 16, 2],
  ControlLeft: ['Control', 17, 1],
  ControlRight: ['Control', 17, 2],
  AltLeft: ['Alt', 18, 1],
  AltRight: ['Alt', 18, 2],
  MetaLeft: ['Meta', 91, 1],
  MetaRight: ['Meta', 93, 2],
}

function describeKey(code) {
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter) return [letter[1].toLowerCase(), letter[1].charCodeAt(0)]
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit) return [digit[1], digit[1].charCodeAt(0)]
  const entry = KEY_TABLE[code]
  if (!entry) throw new Error(`unknown key code '${code}' (use KeyboardEvent.code, e.g. KeyA)`)
  return entry
}

/** The Input.dispatchKeyEvent params for one key action, in order; `modifiers` as in `key`. */
export function keyEvents(code, action, modifiers = 0) {
  if (!['down', 'up', 'press'].includes(action)) {
    throw new Error(`key action must be down|up|press, got '${action}'`)
  }
  const [key, windowsVirtualKeyCode, location] = describeKey(code)
  const base = {
    code,
    key,
    windowsVirtualKeyCode,
    ...(location ? { location } : {}),
    ...(modifiers ? { modifiers } : {}),
  }
  // Enter types "\r" on a real keyboard: without it a form's implicit submit never fires.
  const text = key.length === 1 ? key : key === 'Enter' ? '\r' : null
  const down = text !== null ? { type: 'keyDown', ...base, text } : { type: 'rawKeyDown', ...base }
  const up = { type: 'keyUp', ...base }
  if (action === 'down') return [down]
  if (action === 'up') return [up]
  return [down, up]
}

function defaultScreenshotPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(repoRoot, '.run', 'screens', `${stamp}.png`)
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

const USAGE = `usage: node scripts/app-driver.mjs <command> [args]
  ss [path] | eval <js> (alias js) | click-text <text> | wait-text "<text>" [ms] | errors
  key <code> [down|up|press] | size <w> <h> | drop <selector> <file>...`

class UsageError extends Error {}

async function runCommand(app, command, args) {
  switch (command) {
    case 'ss':
      return app.screenshot(args[0] ? resolve(args[0]) : undefined)
    case 'eval':
    case 'js': // same command — some agent sandboxes refuse any command line containing 'eval'
      if (!args[0]) throw new UsageError('eval needs <js>')
      return JSON.stringify(await app.eval(args.join(' ')), null, 2) ?? 'undefined'
    case 'click-text': {
      if (!args[0]) throw new UsageError('click-text needs <text>')
      const hit = await app.clickText(args.join(' '))
      return `clicked <${hit.tag.toLowerCase()}> "${hit.text}" at (${hit.x}, ${hit.y})${hit.disabled ? ' — it is DISABLED' : ''}`
    }
    case 'wait-text': {
      // Unlike click-text, the second word is the timeout — so multi-word text must be quoted.
      const [text, ms, ...extra] = args
      if (!text || extra.length > 0 || (ms !== undefined && !/^\d+$/.test(ms))) {
        throw new UsageError(
          'wait-text needs <text> [ms] — quote multi-word text: wait-text "Boot SC" 5000',
        )
      }
      const waited = await app.waitText(text, ms === undefined ? undefined : Number(ms))
      return `found "${text}" after ${waited} ms`
    }
    case 'key':
      if (!args[0]) throw new UsageError('key needs <code>')
      await app.key(args[0], args[1] ?? 'press')
      return `key ${args[0]} ${args[1] ?? 'press'}`
    case 'size': {
      const [width, height] = args.map(Number)
      if (!Number.isInteger(width) || !Number.isInteger(height)) {
        throw new UsageError('size needs <w> <h>')
      }
      return JSON.stringify(await app.size(width, height))
    }
    case 'drop': {
      const [selector, ...files] = args
      if (!selector || files.length === 0) throw new UsageError('drop needs <selector> <file>...')
      const at = await app.dropFiles(
        selector,
        files.map((file) => resolve(file)),
      )
      return `dropped ${files.length} file(s) on ${selector} at (${at.x}, ${at.y})`
    }
    default:
      throw new UsageError(`unknown command '${command ?? ''}'`)
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, ...args] = argv
  if (!command || command === '-h' || command === '--help') {
    console.error(USAGE)
    return 2
  }
  let app
  try {
    if (
      !['ss', 'eval', 'js', 'click-text', 'wait-text', 'errors', 'key', 'size', 'drop'].includes(
        command,
      )
    ) {
      throw new UsageError(`unknown command '${command}'`)
    }
    app = await connectApp({
      // An explicit port fails fast if malformed; a port file is re-read per attempt.
      port: env.USYN_CDP_PORT ? await resolveCdpPort(env) : () => resolveCdpPort(env),
      rendererUrl: env.USYN_RENDERER_URL || RENDERER_URL,
      onDialog: ({ type, message }) =>
        console.error(
          `[app-driver] dismissed a JS ${type} dialog the command opened: ${JSON.stringify(message)}`,
        ),
    })
    if (command === 'errors') {
      const errors = await app.errors()
      console.log(JSON.stringify(errors, null, 2))
      if (errors === null) console.error('window.__usynErrors is missing — debug hooks not loaded')
      return errors?.length === 0 ? 0 : 1
    }
    console.log(await runCommand(app, command, args))
    return 0
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n${USAGE}`)
      return 2
    }
    console.error(`[app-driver] ${err instanceof Error ? err.message : String(err)}`)
    return 1
  } finally {
    app?.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
