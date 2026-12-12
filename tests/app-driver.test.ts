import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { connectApp, keyEvents, resolveCdpPort } from '../scripts/app-driver.mjs'

const run = promisify(execFile)
const driverPath = join(dirname(fileURLToPath(import.meta.url)), '../scripts/app-driver.mjs')
const RENDERER = 'file:///repo/packages/app/out/renderer/index.html'

interface Call {
  path: string
  method: string
  params: Record<string, unknown>
}

type Handler = (params: Record<string, unknown>) => unknown

/** A handler returning this never answers — a frozen renderer, or one blocked on alert(). */
const NO_REPLY = Symbol('no reply')

/** A stand-in for Electron's DevTools endpoint: /json/list over HTTP plus a
 * CDP WebSocket that records every command and answers from `handlers`. */
class FakeCdp {
  calls: Call[] = []
  handlers: Record<string, Handler> = {}
  targets: Array<Record<string, string>> = []
  #http: Server
  #wss: WebSocketServer

  private constructor(http: Server) {
    this.#http = http
    this.#wss = new WebSocketServer({ server: http })
    this.#wss.on('connection', (ws, req) => {
      ws.on('message', (raw) => {
        const { id, method, params = {} } = JSON.parse(String(raw))
        this.calls.push({ path: req.url ?? '', method, params })
        const handler = this.handlers[method]
        const reply = handler ? handler(params) : {}
        if (reply === NO_REPLY) return
        // A promise is a reply held back (e.g. an evaluate blocked on a dialog).
        void Promise.resolve(reply).then((value) => {
          ws.send(JSON.stringify({ id, ...(value as object) }))
        })
      })
    })
  }

  static async start(): Promise<FakeCdp> {
    let fake: FakeCdp | undefined
    const http = createServer((req, res) => {
      if (req.url === '/json/list') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(fake?.targets ?? []))
      } else {
        res.statusCode = 404
        res.end()
      }
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    fake = new FakeCdp(http)
    return fake
  }

  get port(): number {
    return (this.#http.address() as AddressInfo).port
  }

  page(id: string, url: string, title = 'ultimate-synthesizer'): Record<string, string> {
    return {
      id,
      type: 'page',
      title,
      url,
      webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/page/${id}`,
    }
  }

  /** Answer Runtime.evaluate with `value` by value, or with an exception. */
  evaluates(fn: (expression: string) => unknown): void {
    this.handlers['Runtime.evaluate'] = (params) => {
      const value = fn(String(params.expression))
      if (value instanceof Error) {
        return {
          result: {
            result: { type: 'object', subtype: 'error' },
            exceptionDetails: { text: 'Uncaught', exception: { description: value.message } },
          },
        }
      }
      return { result: { result: { type: typeof value, value } } }
    }
  }

  methods(): string[] {
    return this.calls.map((call) => call.method)
  }

  /** The first recorded call of `method`. */
  call(method: string): Call | undefined {
    return this.calls.find((c) => c.method === method)
  }

  /** Push a CDP event (no id) to every page socket, as Chromium does. */
  emit(method: string, params: Record<string, unknown>): void {
    for (const client of this.#wss.clients) client.send(JSON.stringify({ method, params }))
  }

  /** Drop every page socket, as when the app quits or its renderer crashes. */
  dropConnections(): void {
    for (const client of this.#wss.clients) client.terminate()
  }

  async close(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate()
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()))
    await new Promise<void>((resolve) => this.#http.close(() => resolve()))
  }
}

let fake: FakeCdp
let driver: { close(): void } | undefined

beforeEach(async () => {
  fake = await FakeCdp.start()
  fake.targets = [fake.page('APP', RENDERER)]
})

afterEach(async () => {
  driver?.close()
  driver = undefined
  await fake.close()
})

async function connect(timeoutMs = 2_000) {
  const app = await connectApp({ port: fake.port, rendererUrl: RENDERER, timeoutMs })
  driver = app
  return app
}

describe('connectApp — target selection', () => {
  it("drives this checkout's renderer page, skipping DevTools and other checkouts", async () => {
    fake.targets = [
      fake.page('DEVTOOLS', 'devtools://devtools/bundled/inspector.html', 'DevTools'),
      fake.page('OTHER', 'file:///other-worktree/packages/app/out/renderer/index.html'),
      fake.page('APP', RENDERER, ''), // title is still empty before the page loads
    ]
    fake.evaluates(() => 2)
    const app = await connect()
    await app.eval('1 + 1')
    expect(new Set(fake.calls.map((call) => call.path))).toEqual(new Set(['/devtools/page/APP']))
  })

  it('accepts a dev-server page once its title is the app title', async () => {
    fake.targets = [fake.page('DEV', 'http://localhost:5173/')]
    fake.evaluates(() => 2)
    const app = await connect()
    await app.eval('1 + 1')
    expect(fake.calls[0]?.path).toBe('/devtools/page/DEV')
  })

  it("refuses to drive another checkout's app on a shared port, naming what it found", async () => {
    fake.targets = [
      fake.page('OTHER', 'file:///other-worktree/packages/app/out/renderer/index.html'),
    ]
    await expect(connect(300)).rejects.toThrow(/other-worktree/)
  })

  it('fails with a clear message when nothing listens on the port', async () => {
    const port = fake.port
    await fake.close()
    fake = await FakeCdp.start() // a fresh fake on a different port, for afterEach
    await expect(connectApp({ port, rendererUrl: RENDERER, timeoutMs: 300 })).rejects.toThrow(
      new RegExp(`127\\.0\\.0\\.1:${port}`),
    )
  })
})

describe('AppDriver commands', () => {
  it('eval returns the value, awaiting promises and returning by value', async () => {
    fake.evaluates(() => ({ booted: false }))
    const app = await connect()
    expect(await app.eval('window.usyn.invoke("sc:getState")')).toEqual({ booted: false })
    expect(fake.call('Runtime.evaluate')?.params).toMatchObject({
      expression: 'window.usyn.invoke("sc:getState")',
      awaitPromise: true,
      returnByValue: true,
    })
  })

  it('eval rejects with the page exception', async () => {
    fake.evaluates(() => new Error("TypeError: Cannot read properties of null (reading 'x')"))
    const app = await connect()
    await expect(app.eval('null.x')).rejects.toThrow(/Cannot read properties of null/)
  })

  it('screenshot writes the decoded PNG to the path, creating its directory', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    fake.handlers['Page.captureScreenshot'] = () => ({ result: { data: png.toString('base64') } })
    const dir = await mkdtemp(join(tmpdir(), 'usyn-ss-'))
    try {
      const app = await connect()
      const path = join(dir, 'nested/shot.png')
      expect(await app.screenshot(path)).toBe(path)
      expect(await readFile(path)).toEqual(png)
      expect(fake.call('Page.captureScreenshot')?.params).toMatchObject({ format: 'png' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('click-text clicks the centre of the element the page finds, with real mouse events', async () => {
    fake.evaluates(() => ({ x: 110, y: 45, tag: 'BUTTON', text: 'Boot SC' }))
    const app = await connect()
    await app.clickText('Boot SC')
    const evaluate = fake.calls.find((call) => call.method === 'Runtime.evaluate')
    expect(String(evaluate?.params.expression)).toContain('"Boot SC"')
    const mouse = fake.calls.filter((call) => call.method === 'Input.dispatchMouseEvent')
    expect(mouse.map((call) => call.params)).toEqual([
      { type: 'mouseMoved', x: 110, y: 45 },
      { type: 'mousePressed', x: 110, y: 45, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseReleased', x: 110, y: 45, button: 'left', buttons: 0, clickCount: 1 },
    ])
  })

  it('click-text fails, without clicking, when no element has the text', async () => {
    fake.evaluates(() => null)
    const app = await connect()
    await expect(app.clickText('Nope')).rejects.toThrow(/no visible element.*"Nope"/)
    expect(fake.methods()).not.toContain('Input.dispatchMouseEvent')
  })

  it('wait-text resolves once the text appears on a later poll', async () => {
    let polls = 0
    fake.evaluates(() => {
      polls += 1
      return polls >= 3
    })
    const app = await connect()
    await app.waitText('ready', 2_000)
    expect(polls).toBe(3)
  })

  it('wait-text rejects after its deadline when the text never appears', async () => {
    fake.evaluates(() => false)
    const app = await connect()
    await expect(app.waitText('never', 250)).rejects.toThrow(/250 ?ms.*"never"/)
  })

  // NaN never passes the deadline test, so it would poll forever ('wait-text Boot SC' → Number('SC')).
  it.each([NaN, Infinity, -1])(
    'wait-text rejects a timeout of %s up front instead of polling forever',
    async (timeoutMs) => {
      fake.evaluates(() => false)
      const app = await connect()
      await expect(app.waitText('Boot', timeoutMs)).rejects.toThrow(/timeout/)
      expect(fake.methods()).not.toContain('Runtime.evaluate')
    },
  )

  it('errors returns the collected list, or null when the debug hooks are absent', async () => {
    const collected = [{ kind: 'console.error', message: 'x', time: '2026-10-01T00:00:00Z' }]
    let installed = true
    fake.evaluates(() => (installed ? collected : null))
    const app = await connect()
    expect(await app.errors()).toEqual(collected)
    installed = false
    expect(await app.errors()).toBeNull()
  })

  it('key sends the events keyEvents describes, in order', async () => {
    const app = await connect()
    await app.key('KeyA', 'press')
    const sent = fake.calls.filter((call) => call.method === 'Input.dispatchKeyEvent')
    expect(sent.map((call) => call.params)).toEqual(keyEvents('KeyA', 'press'))
  })

  it('mouse sends one raw Input.dispatchMouseEvent (drags, wheel, double-clicks)', async () => {
    const app = await connect()
    const wheel = { type: 'mouseWheel', x: 10, y: 20, deltaX: 0, deltaY: -40, modifiers: 2 }
    await app.mouse(wheel)
    const sent = fake.calls.filter((call) => call.method === 'Input.dispatchMouseEvent')
    expect(sent.map((call) => call.params)).toEqual([wheel])
  })
})

/** Page.javascriptDialogOpening as Chromium sends it (all documented fields). */
function dialogOpening(type: string, message: string): Record<string, unknown> {
  return {
    url: RENDERER,
    frameId: 'FRAME',
    message,
    type,
    hasBrowserHandler: true,
    defaultPrompt: '',
  }
}

/**
 * A renderer whose next Runtime.evaluate opens a JS dialog: like the real one,
 * it answers that evaluate only once Page.handleJavaScriptDialog closes it.
 */
function openDialogOnEvaluate(type: string, message: string): void {
  let blocked: (() => void) | null = null
  const reply = { result: { result: { type: 'undefined' } } }
  fake.handlers['Runtime.evaluate'] = () => {
    fake.emit('Page.javascriptDialogOpening', dialogOpening(type, message))
    return new Promise<void>((release) => {
      blocked = release
    }).then(() => reply)
  }
  fake.handlers['Page.handleJavaScriptDialog'] = () => {
    setTimeout(() => blocked?.(), 10)
    return { result: {} }
  }
}

describe('AppDriver — JS dialogs', () => {
  it('enables the Page domain on connect, before any command (Chromium reports dialogs only to it)', async () => {
    const app = await connect()
    await app.eval('1')
    expect(fake.methods()).toEqual(['Page.enable', 'Runtime.evaluate'])
  })

  it('dismisses a dialog a command opens at once and reports it, so the command completes', async () => {
    openDialogOnEvaluate('confirm', 'Delete the preset?')
    const reported: unknown[] = []
    const app = await connectApp({
      port: fake.port,
      rendererUrl: RENDERER,
      timeoutMs: 2_000,
      callTimeoutMs: 1_000,
      onDialog: (dialog: unknown) => reported.push(dialog),
    })
    driver = app
    const { ms, error } = await settle(app.eval('confirm("Delete the preset?")'))
    expect(error).toBe('')
    expect(ms).toBeLessThan(1_000) // dismissed on the event, not at the call timeout
    expect(fake.call('Page.handleJavaScriptDialog')?.params).toEqual({ accept: false })
    expect(app.dialogs).toEqual([{ type: 'confirm', message: 'Delete the preset?' }])
    expect(reported).toEqual([{ type: 'confirm', message: 'Delete the preset?' }])
  })

  it('fails connect fast, naming a stuck JS dialog, when the renderer never answers Page.enable', async () => {
    fake.handlers['Page.enable'] = () => NO_REPLY
    const { ms, error } = await settle(
      connectApp({ port: fake.port, rendererUrl: RENDERER, timeoutMs: 2_000, callTimeoutMs: 300 }),
    )
    expect(error).toMatch(/Page\.enable.*300 ms.*JS dialog.*quit the app/)
    expect(ms).toBeLessThan(1_000)
  })
})

/** How long a promise took to settle, and its rejection — a hang shows up as a test timeout. */
async function settle(promise: Promise<unknown>): Promise<{ ms: number; error: string }> {
  const started = Date.now()
  try {
    await promise
    return { ms: Date.now() - started, error: '' }
  } catch (err) {
    return { ms: Date.now() - started, error: String(err) }
  }
}

/** A TCP listener that accepts and then says nothing: no HTTP response, no WS handshake. */
async function startMute(): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer(() => {})
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => sockets.add(socket))
  server.on('upgrade', () => {})
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        // closeAllConnections() skips sockets handed to 'upgrade'.
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

describe('AppDriver — a renderer or endpoint that stops answering', () => {
  it('wait-text rejects at its deadline when the renderer never answers a probe (frozen, or an alert() open)', async () => {
    fake.handlers['Runtime.evaluate'] = () => NO_REPLY
    const app = await connect()
    const { ms, error } = await settle(app.waitText('ready', 300))
    expect(error).toMatch(/300 ms.*"ready"/)
    expect(ms).toBeGreaterThanOrEqual(290)
    expect(ms).toBeLessThan(1_000)
  })

  it('wait-text fails at once, not at its deadline, when the page socket closes between polls', async () => {
    fake.evaluates(() => {
      setTimeout(() => fake.dropConnections(), 20) // after this reply: the app quit or crashed
      return false
    })
    const app = await connect()
    const { ms, error } = await settle(app.waitText('ready', 5_000))
    expect(error).toMatch(/closed/)
    expect(ms).toBeLessThan(1_000)
  })

  it('any command rejects after its call timeout when the renderer never replies', async () => {
    fake.handlers['Page.captureScreenshot'] = () => NO_REPLY
    const app = await connectApp({
      port: fake.port,
      rendererUrl: RENDERER,
      timeoutMs: 2_000,
      callTimeoutMs: 300,
    })
    driver = app
    const { ms, error } = await settle(app.screenshot(join(tmpdir(), 'usyn-never.png')))
    expect(error).toMatch(/Page\.captureScreenshot.*300 ms/)
    expect(ms).toBeGreaterThanOrEqual(290)
    expect(ms).toBeLessThan(1_000)
  })

  it('connect gives up at its deadline when the debug endpoint accepts but never answers', async () => {
    const mute = await startMute()
    try {
      const { ms, error } = await settle(
        connectApp({ port: mute.port, rendererUrl: RENDERER, timeoutMs: 300 }),
      )
      expect(error).toMatch(/within 300 ms/)
      expect(ms).toBeLessThan(1_000)
    } finally {
      await mute.close()
    }
  })

  it('connect gives up at its deadline when the page socket never completes its handshake', async () => {
    const mute = await startMute()
    try {
      fake.targets = [
        {
          ...fake.page('APP', RENDERER),
          webSocketDebuggerUrl: `ws://127.0.0.1:${mute.port}/devtools/page/APP`,
        },
      ]
      const { ms, error } = await settle(
        connectApp({ port: fake.port, rendererUrl: RENDERER, timeoutMs: 300 }),
      )
      expect(error).toMatch(/within 300 ms/)
      expect(ms).toBeLessThan(1_000)
    } finally {
      await mute.close()
    }
  })
})

describe('AppDriver — crashRenderer', () => {
  it('sends Page.crash after enabling Inspector, and resolves true on Inspector.targetCrashed without waiting for a reply', async () => {
    fake.handlers['Page.crash'] = () => {
      // Like Chromium: the renderer dies, so Page.crash is never answered.
      setTimeout(() => fake.emit('Inspector.targetCrashed', {}), 20)
      return NO_REPLY
    }
    const app = await connect()
    const started = Date.now()
    await expect(app.crashRenderer(2_000)).resolves.toBe(true)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(fake.methods()).toEqual(['Page.enable', 'Inspector.enable', 'Page.crash'])
  })

  it('resolves true when the page socket closes instead', async () => {
    fake.handlers['Page.crash'] = () => {
      setTimeout(() => fake.dropConnections(), 20)
      return NO_REPLY
    }
    const app = await connect()
    await expect(app.crashRenderer(2_000)).resolves.toBe(true)
  })

  it('resolves false at its deadline when the renderer neither crashes nor goes away', async () => {
    fake.handlers['Page.crash'] = () => NO_REPLY
    const app = await connect()
    const started = Date.now()
    await expect(app.crashRenderer(300)).resolves.toBe(false)
    const ms = Date.now() - started
    expect(ms).toBeGreaterThanOrEqual(290)
    expect(ms).toBeLessThan(1_000)
  })
})

describe('AppDriver — dropFiles', () => {
  it('drags the files from the OS onto the element’s centre: dragEnter, dragOver, drop', async () => {
    fake.evaluates(() => ({ x: 40, y: 60 }))
    const app = await connect()
    await expect(app.dropFiles('.sample-area', ['/tmp/a b.wav'])).resolves.toEqual({ x: 40, y: 60 })
    expect(String(fake.call('Runtime.evaluate')?.params.expression)).toContain('".sample-area"')
    const drags = fake.calls.filter((c) => c.method === 'Input.dispatchDragEvent')
    const data = { items: [], files: ['/tmp/a b.wav'], dragOperationsMask: 1 }
    expect(drags.map((c) => c.params)).toEqual([
      { type: 'dragEnter', x: 40, y: 60, data },
      { type: 'dragOver', x: 40, y: 60, data },
      { type: 'drop', x: 40, y: 60, data },
    ])
  })

  it('throws, dispatching nothing, when no element matches', async () => {
    fake.evaluates(() => null)
    const app = await connect()
    await expect(app.dropFiles('.nope', ['/tmp/a.wav'])).rejects.toThrow(/no element matches/)
    expect(fake.methods()).not.toContain('Input.dispatchDragEvent')
  })
})

describe('keyEvents', () => {
  it.each([
    ['KeyA', { key: 'a', text: 'a', windowsVirtualKeyCode: 65 }],
    ['KeyZ', { key: 'z', text: 'z', windowsVirtualKeyCode: 90 }],
    ['Digit1', { key: '1', text: '1', windowsVirtualKeyCode: 49 }],
    ['Semicolon', { key: ';', text: ';', windowsVirtualKeyCode: 186 }],
    ['Space', { key: ' ', text: ' ', windowsVirtualKeyCode: 32 }],
  ])('%s down is a text-producing keyDown', (code, expected) => {
    expect(keyEvents(code, 'down')).toEqual([{ type: 'keyDown', code, ...expected }])
  })

  it('Enter goes down as a keyDown carrying "\\r", as a real keyboard’s does — what submits a form', () => {
    expect(keyEvents('Enter', 'down')).toEqual([
      { type: 'keyDown', code: 'Enter', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    ])
  })

  it('a non-printing key goes down as rawKeyDown with no text', () => {
    expect(keyEvents('ArrowLeft', 'down')).toEqual([
      { type: 'rawKeyDown', code: 'ArrowLeft', key: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ])
  })

  it('a modifier carries its location (⌘ held is a stuck-note case)', () => {
    expect(keyEvents('MetaLeft', 'down')).toEqual([
      { type: 'rawKeyDown', code: 'MetaLeft', key: 'Meta', windowsVirtualKeyCode: 91, location: 1 },
    ])
  })

  it('up is a keyUp without text', () => {
    expect(keyEvents('KeyA', 'up')).toEqual([
      { type: 'keyUp', code: 'KeyA', key: 'a', windowsVirtualKeyCode: 65 },
    ])
  })

  it('press is down then up', () => {
    expect(keyEvents('KeyS', 'press').map((event: { type: string }) => event.type)).toEqual([
      'keyDown',
      'keyUp',
    ])
  })

  it('modifiers ride on every event as CDP’s bit mask (Option+Tab: Alt 1, Shift 8), and are left out at 0', () => {
    expect(keyEvents('Tab', 'press', 1 | 8)).toEqual([
      { type: 'rawKeyDown', code: 'Tab', key: 'Tab', windowsVirtualKeyCode: 9, modifiers: 9 },
      { type: 'keyUp', code: 'Tab', key: 'Tab', windowsVirtualKeyCode: 9, modifiers: 9 },
    ])
    expect(keyEvents('Tab', 'down', 0)).toEqual(keyEvents('Tab', 'down'))
  })

  it('rejects an unknown code or action instead of sending a dead event', () => {
    expect(() => keyEvents('KeyÆ', 'press')).toThrow(/unknown key code/)
    expect(() => keyEvents('KeyA', 'tap')).toThrow(/down\|up\|press/)
  })
})

describe('resolveCdpPort', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usyn-port-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('prefers USYN_CDP_PORT', async () => {
    expect(await resolveCdpPort({ USYN_CDP_PORT: '9444', USYN_APP_SUPPORT_DIR: dir })).toBe(9444)
  })

  it("reads a hermetic instance's DevToolsActivePort (launched with --remote-debugging-port=0)", async () => {
    await mkdir(join(dir, 'electron'))
    await writeFile(join(dir, 'electron/DevToolsActivePort'), '53140\n/devtools/browser/abc\n')
    expect(await resolveCdpPort({ USYN_APP_SUPPORT_DIR: dir })).toBe(53140)
  })

  it('falls back to 9333 without a hermetic dir', async () => {
    expect(await resolveCdpPort({})).toBe(9333)
  })

  it('rejects, rather than guessing 9333, while the hermetic instance has no port file yet', async () => {
    await expect(resolveCdpPort({ USYN_APP_SUPPORT_DIR: dir })).rejects.toThrow(
      /DevToolsActivePort/,
    )
  })

  it('rejects a malformed USYN_CDP_PORT', async () => {
    await expect(resolveCdpPort({ USYN_CDP_PORT: 'abc' })).rejects.toThrow(/USYN_CDP_PORT/)
  })
})

describe('connectApp — hermetic port file', () => {
  let dir: string
  const portFile = () => join(dir, 'electron/DevToolsActivePort')
  const writePort = (port: number) => writeFile(portFile(), `${port}\n/devtools/browser/x\n`)
  const hermeticPort = () => resolveCdpPort({ USYN_APP_SUPPORT_DIR: dir })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usyn-port-'))
    await mkdir(join(dir, 'electron'))
    fake.evaluates(() => 'ok')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('connects once a just-launched instance writes its port file', async () => {
    setTimeout(() => void writePort(fake.port), 200)
    driver = await connectApp({ port: hermeticPort, rendererUrl: RENDERER, timeoutMs: 3_000 })
    expect(await (driver as { eval(js: string): Promise<unknown> }).eval('1')).toBe('ok')
  })

  it('follows a stale port file (Electron leaves it after quit) once the new instance rewrites it', async () => {
    const dead = await FakeCdp.start()
    const deadPort = dead.port
    await dead.close()
    await writePort(deadPort)
    setTimeout(() => void writePort(fake.port), 200)
    driver = await connectApp({ port: hermeticPort, rendererUrl: RENDERER, timeoutMs: 3_000 })
    expect(await (driver as { eval(js: string): Promise<unknown> }).eval('1')).toBe('ok')
  })
})

describe('app-driver CLI', () => {
  function cli(args: string[]) {
    return run('node', [driverPath, ...args], {
      env: { ...process.env, USYN_CDP_PORT: String(fake.port), USYN_RENDERER_URL: RENDERER },
      timeout: 4_000, // a hung driver fails the test (killed, code null) instead of stalling it
    })
  }

  it('eval prints the JSON result', async () => {
    fake.evaluates(() => ({ sum: 2 }))
    const { stdout } = await cli(['eval', '({ sum: 1 + 1 })'])
    expect(JSON.parse(stdout)).toEqual({ sum: 2 })
  })

  it('js is eval under a name sandboxes do not refuse', async () => {
    fake.evaluates(() => ({ sum: 2 }))
    const { stdout } = await cli(['js', '({ sum: 1 + 1 })'])
    expect(JSON.parse(stdout)).toEqual({ sum: 2 })
  })

  it('errors exits 0 and prints [] when the page is clean', async () => {
    fake.evaluates(() => [])
    const { stdout } = await cli(['errors'])
    expect(JSON.parse(stdout)).toEqual([])
  })

  it('errors exits 1 when the page has errors', async () => {
    fake.evaluates(() => [{ kind: 'error', message: 'boom', time: 't' }])
    await expect(cli(['errors'])).rejects.toMatchObject({ code: 1 })
  })

  it('wait-text takes one quoted text and an optional timeout in ms', async () => {
    fake.evaluates(() => true)
    const { stdout } = await cli(['wait-text', 'Boot SC', '1000'])
    expect(stdout).toContain('found "Boot SC"')
    expect(String(fake.call('Runtime.evaluate')?.params.expression)).toContain('"Boot SC"')
  })

  it('a JS dialog the command opened is dismissed and named on stderr; the command still succeeds', async () => {
    openDialogOnEvaluate('alert', 'boom')
    const { stdout, stderr } = await cli(['js', 'alert("boom")'])
    expect(stdout.trim()).toBe('undefined')
    expect(stderr).toContain('[app-driver] dismissed a JS alert dialog the command opened: "boom"')
  })

  it.each([
    [['Boot', 'SC']], // unquoted multi-word text, written the way click-text accepts it
    [['Boot', 'SC', '1000']],
    [['ready', '3s']],
    [['ready', '-1']],
    [['ready', '']],
  ])('wait-text %j exits 2 with usage instead of hanging', async (args) => {
    fake.evaluates(() => false)
    await expect(cli(['wait-text', ...args])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringMatching(/wait-text needs <text> \[ms\].*quote multi-word text/),
    })
    expect(fake.methods()).not.toContain('Runtime.evaluate')
  })

  it('wait-text exits 1 with an [app-driver] message when the renderer never answers', async () => {
    fake.handlers['Runtime.evaluate'] = () => NO_REPLY
    await expect(cli(['wait-text', 'ready', '300'])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/\[app-driver\] .*300 ms.*"ready"/),
    })
  })

  it('wait-text exits 1 with an [app-driver] message when the page socket closes mid-wait', async () => {
    fake.evaluates(() => {
      setTimeout(() => fake.dropConnections(), 20) // the app quit or crashed between polls
      return false
    })
    await expect(cli(['wait-text', 'ready', '3000'])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/\[app-driver\] .*closed/),
    })
  })

  it('drop without a selector and a file exits 2 with usage', async () => {
    await expect(cli(['drop', '.sample-area'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('drop needs <selector> <file>...'),
    })
  })

  it('an unknown command exits 2 with usage', async () => {
    await expect(cli(['dance'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('usage'),
    })
  })

  it('run right after launch, waits for the hermetic port file instead of giving up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-cli-'))
    try {
      await mkdir(join(dir, 'electron'))
      fake.evaluates(() => 'hermetic')
      const { USYN_CDP_PORT: _unset, ...env } = process.env
      const pending = run('node', [driverPath, 'eval', '1'], {
        env: { ...env, USYN_APP_SUPPORT_DIR: dir, USYN_RENDERER_URL: RENDERER },
      })
      setTimeout(
        () => void writeFile(join(dir, 'electron/DevToolsActivePort'), `${fake.port}\n`),
        300,
      )
      expect(JSON.parse((await pending).stdout)).toBe('hermetic')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
