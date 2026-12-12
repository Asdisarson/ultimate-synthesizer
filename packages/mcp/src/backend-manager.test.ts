import { mkdtemp, rm } from 'node:fs/promises'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { WebSocketServer } from 'ws'

interface FakeSession {
  state: string
  /** What the engine rack (headless) runs — the rack attached to this session hands every command here. */
  engines: { execute: Mock<(cmd: unknown) => Promise<unknown>> }
  scsynthPort: number
  masterVolumeDb: number
  status: ReturnType<typeof vi.fn>
  eval: ReturnType<typeof vi.fn>
  stopAll: ReturnType<typeof vi.fn>
  setMasterVolume: ReturnType<typeof vi.fn>
  record: ReturnType<typeof vi.fn>
  postLog: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
}

function makeFakeSession(): FakeSession {
  const session: FakeSession = {
    state: 'ready',
    engines: {
      execute: vi.fn(async (cmd: unknown) => ({
        state: { activeEngine: 'subtractive', unavailable: {} },
        op: (cmd as { op: string }).op,
      })),
    },
    scsynthPort: 57117,
    masterVolumeDb: 0,
    status: vi.fn(async () => ({ numSynths: 1 })),
    eval: vi.fn(async () => ({ ok: true, result: '2', durationMs: 1 })),
    stopAll: vi.fn(async () => {}),
    setMasterVolume: vi.fn(),
    record: vi.fn(async () => ({ path: '/tmp/x.wav', seconds: 1, analysis: {} })),
    postLog: vi.fn(() => ['a line']),
    dispose: vi.fn(async () => {
      session.state = 'disposed'
    }),
  }
  return session
}

let fake: FakeSession
/** Every rack and store the headless manager opened, in order. */
const racks: FakeRack[] = []
const stores: FakeStore[] = []
/** The order rack, session and store teardown happened in. */
const teardown: string[] = []

interface FakeStore {
  dir: string
  flush: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  changedOnDisk: ReturnType<typeof vi.fn>
}

/** Test hooks for the fake store: hold an open back, say the files changed under it. */
const storeHooks: {
  openGate: Promise<void> | null
  changedOnDisk: boolean
} = { openGate: null, changedOnDisk: false }

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

class FakeRack {
  attached: FakeSession[] = []
  disposed = false
  readonly store: FakeStore
  constructor(opts: { store: FakeStore }) {
    this.store = opts.store
    racks.push(this)
  }
  attach(session: FakeSession) {
    // Like the real rack: a disposed one refuses.
    if (this.disposed) throw new Error('the engine rack is disposed')
    if (this.attached.at(-1) !== session) this.attached.push(session)
  }
  dispose() {
    this.disposed = true
    teardown.push('rack.dispose')
  }
  snapshot() {
    return { activeEngine: 'subtractive', unavailable: {} }
  }
  on() {}
  off() {}
  /** Like the real rack: commands go to the session it plays on (SC off: the fake's). */
  execute(cmd: unknown) {
    return (this.attached.at(-1) ?? fake).engines.execute(cmd)
  }
}

vi.mock('@usyn/sc-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@usyn/sc-core')>()
  return {
    ...actual,
    ScSession: {
      create: vi.fn(async () => fake),
    },
    EngineRack: FakeRack,
    // The rack brings a Bench with it (#237); these sessions are no ports for a real one.
    Bench: class {
      attach() {}
      detach() {}
      on() {}
      off() {}
      load() {}
      patch() {
        return {}
      }
    },
    EngineStore: {
      ...actual.EngineStore,
      open: vi.fn(async (dir: string) => {
        teardown.push('store.open')
        if (storeHooks.openGate) await storeHooks.openGate
        const store: FakeStore = {
          dir,
          flush: vi.fn(async () => {
            teardown.push('store.flush')
          }),
          dispose: vi.fn(async () => {
            teardown.push('store.dispose')
          }),
          changedOnDisk: vi.fn(async () => storeHooks.changedOnDisk),
        }
        Object.assign(store, { loadOutcome: {}, readOnly: false })
        stores.push(store)
        return store
      }),
    },
  }
})

const { writeLockfile, ScSession, EngineStore } = await import('@usyn/sc-core')
const { PROTOCOL_VERSION } = await import('@usyn/sc-core/protocol')
const { BackendManager } = await import('./backend-manager.js')
const { mcpPathsUnder } = await import('./paths.js')

const TOKEN = 'unit-test-token-123'

interface FakeApp {
  port: number
  close: () => void
  /** Methods received; engine commands as `engine:<op>`. */
  seen: string[]
  /** Send a frame to every connected client. */
  push: (frame: unknown) => void
}

type Handler = (
  frame: { id: number; method: string; params?: unknown },
  ws: import('ws').WebSocket,
) => unknown

function startFakeApp(handlers: Record<string, Handler> = {}): Promise<FakeApp> {
  return new Promise((resolve) => {
    const seen: string[] = []
    const sockets = new Set<import('ws').WebSocket>()
    // Contract with the real control server: bad tokens are rejected at the
    // UPGRADE, so a client's 'open' event never fires for them.
    const wss = new WebSocketServer(
      {
        host: '127.0.0.1',
        port: 0,
        verifyClient: (info: { req: { headers: Record<string, unknown> } }) =>
          info.req.headers['x-usyn-token'] === TOKEN,
      },
      () => {
        resolve({
          port: (wss.address() as AddressInfo).port,
          close: () => {
            for (const ws of sockets) ws.terminate()
            wss.close()
          },
          seen,
          push: (frame) => {
            for (const ws of sockets) ws.send(JSON.stringify(frame))
          },
        })
      },
    )
    wss.on('connection', (ws, req) => {
      if (req.headers['x-usyn-token'] !== TOKEN) {
        ws.close(4001, 'bad token')
        return
      }
      sockets.add(ws)
      ws.on('close', () => sockets.delete(ws))
      ws.on('message', async (raw) => {
        const frame = JSON.parse(String(raw)) as {
          type?: string
          id: number
          method: string
          params?: { op?: string }
        }
        if (frame.type === 'hello') {
          handlers.hello?.(frame, ws)
          return
        }
        seen.push(frame.method === 'engine' ? `engine:${frame.params?.op}` : frame.method)
        const handler = handlers[frame.method]
        if (handler) {
          ws.send(JSON.stringify({ id: frame.id, result: await handler(frame, ws) }))
        } else if (frame.method === 'status') {
          ws.send(JSON.stringify({ id: frame.id, result: { state: 'ready', app: true } }))
        } else if (frame.method === 'eval') {
          ws.send(
            JSON.stringify({ id: frame.id, result: { ok: true, result: '4', durationMs: 2 } }),
          )
        } else {
          ws.send(JSON.stringify({ id: frame.id, error: { code: 'NO', message: 'unsupported' } }))
        }
      })
    })
  })
}

let dir: string
/** The app run dir the manager watches — hermetic, under `dir`. */
let runDir: string
let paths: ReturnType<typeof mcpPathsUnder>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-'))
  paths = mcpPathsUnder(dir)
  runDir = paths.appRunDir
  fake = makeFakeSession()
  racks.length = 0
  stores.length = 0
  teardown.length = 0
  storeHooks.openGate = null
  storeHooks.changedOnDisk = false
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
  vi.clearAllMocks()
})

const lockfileFor = (
  port: number,
  pid = process.pid,
  token = TOKEN,
  version = PROTOCOL_VERSION,
) => ({
  pid,
  port,
  token,
  startedAt: new Date().toISOString(),
  version,
})

describe('BackendManager arbitration', () => {
  it('returns null with no lockfile and ensure:false (sc_status must not boot SC)', async () => {
    const manager = new BackendManager(paths)
    expect(await manager.resolve({ ensure: false })).toBeNull()
  })

  it('boots headless with no lockfile and ensure:true', async () => {
    const manager = new BackendManager(paths)
    const backend = await manager.resolve({ ensure: true })
    expect(backend?.mode).toBe('headless')
    expect((await backend?.status())?.sessionState).toBe('ready')
  })

  it('treats a dead-pid lockfile as stale and deletes it', async () => {
    await writeLockfile(runDir, lockfileFor(50000, 9_999_999))
    const manager = new BackendManager(paths)
    expect(await manager.resolve({ ensure: false })).toBeNull()
    const { readLockfile } = await import('@usyn/sc-core')
    expect(await readLockfile(runDir)).toBeNull()
  })

  it('relays through the app when the lockfile leads to a live control server', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const backend = await manager.resolve({ ensure: false })
      expect(backend?.mode).toBe('app')
      const status = await backend?.status()
      expect(status?.app).toBe(true)
      const result = await backend?.eval('2+2')
      expect(result?.result).toBe('4')
      expect(app.seen).toEqual(['status', 'eval'])
    } finally {
      app.close()
    }
  })

  it('falls back to headless when the lockfile token is rejected', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port, process.pid, 'wrong-token-value'))
      const manager = new BackendManager(paths)
      const backend = await manager.resolve({ ensure: true })
      expect(backend?.mode).toBe('headless')
    } finally {
      app.close()
    }
  })

  it('falls back to headless when nothing listens on the advertised port', async () => {
    await writeLockfile(runDir, lockfileFor(1)) // port 1: nothing listens
    const manager = new BackendManager(paths)
    const backend = await manager.resolve({ ensure: true })
    expect(backend?.mode).toBe('headless')
  })

  it('hands over: disposes the headless session when the app appears', async () => {
    const manager = new BackendManager(paths)
    const headless = await manager.resolve({ ensure: true })
    expect(headless?.mode).toBe('headless')

    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const backend = await manager.resolve({ ensure: false })
      expect(backend?.mode).toBe('app')
      expect(fake.dispose).toHaveBeenCalledOnce()
    } finally {
      app.close()
    }
  })

  it('reuses the open app connection on subsequent calls', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const first = await manager.resolve({ ensure: false })
      const second = await manager.resolve({ ensure: false })
      expect(second).toBe(first)
    } finally {
      app.close()
    }
  })

  it('overlapping calls share one connection to the app', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const [first, second] = await Promise.all([
        manager.resolve({ ensure: false }),
        manager.resolve({ ensure: false }),
      ])
      expect(first?.mode).toBe('app')
      expect(second).toBe(first)
    } finally {
      app.close()
    }
  })

  it('a call that read a newer lockfile does not inherit a failed connect to the old one', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = await startFakeApp()
    try {
      // The old lockfile's port accepts a connection and never answers the handshake.
      const hang = createServer((socket) => socket.on('error', () => {}))
      await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r))
      const hangPort = (hang.address() as { port: number }).port
      try {
        await writeLockfile(runDir, lockfileFor(hangPort))
        const manager = new BackendManager(paths)
        const first = manager.resolve({ ensure: false })
        await new Promise((r) => setTimeout(r, 50))
        await writeLockfile(runDir, lockfileFor(app.port))
        const second = await manager.resolve({ ensure: false })
        expect(second?.mode).toBe('app')
        // The old connect fails after its handshake timeout; a failure is never cached.
        await first
        expect((await manager.resolve({ ensure: false }))?.mode).toBe('app')
      } finally {
        hang.closeAllConnections?.()
        hang.close()
      }
    } finally {
      errors.mockRestore()
      app.close()
    }
  }, 15_000)

  it('a headless teardown that fails at handover is surfaced, never a fall back to a second SC owner', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: true })).engine({ op: 'list' })
    stores[0]?.dispose.mockRejectedValueOnce(
      new Error('EACCES: permission denied, open state.json'),
    )
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      await expect(manager.resolve({ ensure: true })).rejects.toThrow(
        /handed over to the app.*EACCES: permission denied/,
      )
      expect(fake.dispose).toHaveBeenCalledOnce()
      // The app owns SC now: the next call relays, and no headless SC was booted again.
      const backend = await manager.resolve({ ensure: true })
      expect(backend?.mode).toBe('app')
      expect((await manager.engineBackend({ ensure: true })).mode).toBe('app')
      expect(ScSession.create).toHaveBeenCalledOnce()
    } finally {
      app.close()
    }
  })

  it('a headless engine reopened while the app is connected is dropped on the next call', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      expect((await manager.resolve({ ensure: false }))?.mode).toBe('app')
      // A HeadlessBackend handed out before the app appeared still reaches the rack.
      await manager.headless.engine({ op: 'list' })
      expect(manager.headless.holdsAnything).toBe(true)
      expect((await manager.resolve({ ensure: false }))?.mode).toBe('app')
      expect(manager.headless.holdsAnything).toBe(false)
      expect(stores[0]?.dispose).toHaveBeenCalledOnce()
    } finally {
      app.close()
    }
  })

  it('a stale lockfile of another version (nothing answers) is no app: headless, and stderr names it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await writeLockfile(runDir, lockfileFor(1, process.pid, TOKEN, 1)) // port 1: nothing listens
      const manager = new BackendManager(paths)
      expect((await manager.resolve({ ensure: true }))?.mode).toBe('headless')
      expect((await manager.engineBackend({ ensure: false })).mode).toBe('headless')
      const notes = errors.mock.calls.map((args) => String(args[0]))
      const stale = notes.filter((line) => line.includes(join(runDir, 'control.json')))
      expect(stale).toHaveLength(1) // said once, not on every call
      expect(stale[0]).toMatch(/protocol v1/)
      expect(ScSession.create).toHaveBeenCalledOnce()
    } finally {
      errors.mockRestore()
    }
  })

  it('a lockfile of another version whose port answers but refuses its token is stale too', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = await startFakeApp() // someone else's listener: our token is not its token
    try {
      await writeLockfile(
        runDir,
        lockfileFor(app.port, process.pid, 'stale-token-from-an-old-app', PROTOCOL_VERSION - 1),
      )
      const manager = new BackendManager(paths)
      expect((await manager.resolve({ ensure: true }))?.mode).toBe('headless')
    } finally {
      app.close()
      errors.mockRestore()
    }
  })

  it('refuses a live app of another protocol version, without a hello or booting headless', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(runDir, lockfileFor(app.port, process.pid, TOKEN, PROTOCOL_VERSION - 1))
      const manager = new BackendManager(paths)
      await expect(manager.resolve({ ensure: true })).rejects.toThrow(
        new RegExp(`protocol v${PROTOCOL_VERSION - 1}, this MCP server v${PROTOCOL_VERSION}`),
      )
      await expect(manager.engineBackend({ ensure: false })).rejects.toThrow(
        /APP_PROTOCOL_MISMATCH/,
      )
      expect(app.seen).toEqual([])
      expect(ScSession.create).not.toHaveBeenCalled()
      expect(EngineStore.open).not.toHaveBeenCalled()
    } finally {
      app.close()
    }
  })

  it("says why the app closed the connection (its 1002 reason), not just 'closed'", async () => {
    const app = await startFakeApp({
      hello: (_frame, ws) => ws.close(1002, 'protocol version mismatch (server speaks v9)'),
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const backend = await manager.resolve({ ensure: false })
      await expect(backend?.status()).rejects.toThrow(
        /1002 protocol version mismatch \(server speaks v9\)/,
      )
    } finally {
      app.close()
    }
  })

  it('app_set_params gets back what the app stored, clamped', async () => {
    const app = await startFakeApp({
      setParams: () => ({ applied: { 'fm.index': 10 } }),
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const backend = await manager.resolve({ ensure: false })
      expect(await backend?.setParams?.({ 'fm.index': 25 })).toEqual({ 'fm.index': 10 })
    } finally {
      app.close()
    }
  })
})

describe('BackendManager engine commands', () => {
  const list: EngineCommandInput = { op: 'list' }
  const play: EngineCommandInput = {
    op: 'playNotes',
    notes: [{ note: 60, start: 0, duration: 0.1 }],
  }

  it('headless with SC off: runs on the rack without booting SC, the store in the hermetic dir', async () => {
    const manager = new BackendManager(paths)
    const backend = await manager.engineBackend({ ensure: false })
    expect(backend.mode).toBe('headless')
    await backend.engine({ op: 'select', engine: 'fm' })
    expect(fake.engines.execute).toHaveBeenCalledWith({ op: 'select', engine: 'fm' })
    expect(ScSession.create).not.toHaveBeenCalled()
    expect(stores.map((store) => store.dir)).toEqual([paths.stateDir])
    expect(paths.stateDir).toBe(dir)
  })

  it('with ensure: boots, and the rack plays on that session', async () => {
    vi.stubEnv('USYN_TEST_AUDIO_DEVICE', '') // a smoke's test-only pin (65.7) is not this test's
    const manager = new BackendManager(paths)
    const backend = await manager.engineBackend({ ensure: true })
    expect(backend.mode).toBe('headless')
    await backend.engine(play)
    expect(ScSession.create).toHaveBeenCalledOnce()
    expect(ScSession.create).toHaveBeenCalledWith({
      runDir: paths.headlessRunDir,
      audioDir: paths.audioDir,
      stateDir: paths.stateDir,
      outputDevice: null, // 65.6: the system default, never a pin (the env pin is test-only)
    })
    expect(racks).toHaveLength(1)
    expect(racks[0]?.attached).toEqual([fake])
    expect(fake.engines.execute).toHaveBeenCalledWith(play)
  })

  it('a rack opened before the boot attaches to the session once it exists', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: false })).engine(list)
    expect(racks[0]?.attached).toEqual([])
    await (await manager.engineBackend({ ensure: true })).engine(play)
    expect(racks).toHaveLength(1)
    expect(racks[0]?.attached).toEqual([fake])
  })

  it('a crashed session is replaced, and the same rack moves to the new one', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: true })).engine(list)
    const first = fake
    first.state = 'crashed'
    fake = makeFakeSession()
    await (await manager.engineBackend({ ensure: true })).engine(play)
    expect(racks).toHaveLength(1)
    expect(racks[0]?.attached).toEqual([first, fake])
    expect(first.dispose).toHaveBeenCalledOnce()
    expect(fake.engines.execute).toHaveBeenCalledWith(play)
  })

  it('sc_* tools never open the engine store', async () => {
    const manager = new BackendManager(paths)
    const backend = await manager.resolve({ ensure: true })
    await backend?.eval('1+1')
    await backend?.status()
    expect(EngineStore.open).not.toHaveBeenCalled()
    expect(racks).toHaveLength(0)
  })

  it('HeadlessBackend.engine is the same rack as the SC-off path', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: false })).engine(list)
    const backend = await manager.resolve({ ensure: true })
    await backend?.engine(play)
    expect(racks).toHaveLength(1)
    expect(fake.engines.execute).toHaveBeenLastCalledWith(play)
  })

  it('disposes flush the store first, then rack, then SC — and the store even if SC teardown fails', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: true })).engine(list)
    fake.dispose.mockImplementationOnce(async () => {
      teardown.push('session.dispose')
      throw new Error('scsynth would not die')
    })
    await expect(manager.dispose()).rejects.toThrow(/would not die/)
    expect(teardown).toEqual([
      'store.open',
      'store.flush',
      'rack.dispose',
      'session.dispose',
      'store.dispose',
    ])
  })

  it('hands over to the app: drops the headless rack and store (no session needed), then relays', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: false })).engine({ op: 'select', engine: 'fm' })
    expect(ScSession.create).not.toHaveBeenCalled()

    const app = await startFakeApp({
      engine: (frame) => ({ state: { activeEngine: 'fm', unavailable: {} }, sent: frame.params }),
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const backend = await manager.engineBackend({ ensure: false })
      expect(backend.mode).toBe('app')
      expect(racks[0]?.disposed).toBe(true)
      expect(stores[0]?.flush).toHaveBeenCalledOnce()
      expect(stores[0]?.dispose).toHaveBeenCalledOnce()
      const result = (await backend.engine({ op: 'select', engine: 'wavetable' })) as unknown as {
        sent: unknown
      }
      expect(result.sent).toEqual({ op: 'select', engine: 'wavetable' })
      expect(app.seen).toEqual(['engine:select'])
    } finally {
      app.close()
    }
  })

  it('after the app quits, headless re-opens the store from disk — never the copy from before', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: false })).engine(list)
    const app = await startFakeApp()
    await writeLockfile(runDir, lockfileFor(app.port))
    expect((await manager.engineBackend({ ensure: false })).mode).toBe('app')
    app.close()
    const { removeLockfile } = await import('@usyn/sc-core')
    await removeLockfile(runDir)

    const backend = await manager.engineBackend({ ensure: false })
    expect(backend.mode).toBe('headless')
    await backend.engine(list)
    expect(stores).toHaveLength(2)
    expect(racks).toHaveLength(2)
    expect(racks[0]?.disposed).toBe(true)
    expect(racks[1]?.disposed).toBe(false)
  })

  it('app mode: a play waits for its engine to finish preparing (the app’s engine events), then plays', async () => {
    let pushedReady = false
    let app: FakeApp | null = null
    app = await startFakeApp({
      engine: (frame) => {
        const op = (frame.params as { op: string }).op
        if (op === 'list') {
          // Still building the wavetables; the app's next engine event says they're done.
          setTimeout(() => {
            pushedReady = true
            app?.push({
              event: 'engine',
              data: { kind: 'engine', state: { activeEngine: 'wavetable', unavailable: {} } },
            })
          }, 50)
          return {
            state: {
              activeEngine: 'wavetable',
              unavailable: { wavetable: 'installing wavetables…' },
            },
          }
        }
        return {
          state: { activeEngine: 'wavetable', unavailable: {} },
          playedAfterReady: pushedReady,
        }
      },
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const backend = await new BackendManager(paths).engineBackend({ ensure: false })
      const result = (await backend.engine(play)) as unknown as { playedAfterReady: boolean }
      expect(result.playedAfterReady).toBe(true)
      expect(app.seen).toEqual(['engine:list', 'engine:playNotes'])
    } finally {
      app.close()
    }
  })
})

describe('a play waiting for a preparing engine is released when its side goes away (L2)', () => {
  const play: EngineCommandInput = {
    op: 'playNotes',
    notes: [{ note: 60, start: 0, duration: 0.1 }],
  }
  const preparing = {
    activeEngine: 'wavetable',
    unavailable: { wavetable: 'installing wavetables…' },
  }

  it('app mode: the connection closing ends the wait with why, at once', async () => {
    const app = await startFakeApp({
      engine: (frame, ws) => {
        if ((frame.params as { op: string }).op === 'list') {
          setTimeout(() => ws.close(1001, 'app quitting'), 30)
          return { state: preparing }
        }
        return { state: preparing }
      },
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const backend = await new BackendManager(paths).engineBackend({ ensure: false })
      const started = Date.now()
      await expect(backend.engine(play)).rejects.toThrow(
        /app connection closed \(1001 app quitting\)/,
      )
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(app.seen).toEqual(['engine:list'])
    } finally {
      app.close()
    }
  })

  it('headless: a dispose (sc_quit, handover) ends the wait with a clear error, at once', async () => {
    const manager = new BackendManager(paths)
    await manager.headless.engine({ op: 'list' })
    const rack = racks[0] as FakeRack
    rack.snapshot = () => preparing
    const started = Date.now()
    const waiting = manager.headless.engine(play)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await manager.dispose()
    await expect(waiting).rejects.toThrow(/headless engine rack was closed/)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(fake.engines.execute).not.toHaveBeenCalledWith(play)
  })
})

describe('HeadlessManager: files changed under the headless store (M1)', () => {
  const list: EngineCommandInput = { op: 'list' }

  it('flushes and drops the stale rack and store, and a fresh rack plays on the live session', async () => {
    const manager = new BackendManager(paths)
    await (await manager.engineBackend({ ensure: true })).engine(list)
    expect(stores[0]?.changedOnDisk).toHaveBeenCalledOnce()
    stores[0]?.changedOnDisk.mockResolvedValueOnce(true)
    teardown.length = 0
    await (await manager.engineBackend({ ensure: false })).engine({ op: 'select', engine: 'fm' })
    expect(teardown).toEqual(['rack.dispose', 'store.dispose', 'store.open'])
    expect(racks).toHaveLength(2)
    expect(racks[0]?.disposed).toBe(true)
    expect(racks[1]?.attached).toEqual([fake])
    expect(fake.engines.execute).toHaveBeenLastCalledWith({ op: 'select', engine: 'fm' })
    expect(fake.dispose).not.toHaveBeenCalled()
    // Unchanged since: the same rack keeps playing.
    await (await manager.engineBackend({ ensure: false })).engine(list)
    expect(racks).toHaveLength(2)
  })
})

describe('HeadlessManager: dispose racing the engines (M3)', () => {
  const list: EngineCommandInput = { op: 'list' }
  const play: EngineCommandInput = {
    op: 'playNotes',
    notes: [{ note: 60, start: 0, duration: 0.1 }],
  }

  it('a dispose while the store is opening leaves no disposed rack behind', async () => {
    const gate = deferred()
    storeHooks.openGate = gate.promise
    const { headless } = new BackendManager(paths)
    const first = headless.engine(list).catch((err: Error) => err)
    await vi.waitFor(() => expect(EngineStore.open).toHaveBeenCalledOnce())
    const disposing = headless.dispose()
    storeHooks.openGate = null
    gate.resolve()
    await disposing
    await first

    // The next boot attaches to no stale rack, and the next command opens a fresh one.
    await expect(headless.ensure()).resolves.toBe(fake)
    await headless.engine(play)
    expect(racks).toHaveLength(2)
    expect(racks[0]?.disposed).toBe(true)
    expect(racks[1]?.disposed).toBe(false)
    expect(racks[1]?.attached).toEqual([fake])
    expect(fake.engines.execute).toHaveBeenLastCalledWith(play)
  })

  it('an engine command during a dispose opens the store only after the old flush lands', async () => {
    const { headless } = new BackendManager(paths)
    await headless.engine(list)
    const flushed = deferred()
    stores[0]?.flush.mockImplementationOnce(async () => {
      await flushed.promise
      teardown.push('store.flush')
    })
    teardown.length = 0
    const disposing = headless.dispose()
    const next = headless.engine(list)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(EngineStore.open).toHaveBeenCalledOnce()
    flushed.resolve()
    await disposing
    await next
    // The held flush logs when it lands, after the rack's dispose; the open comes last.
    expect(teardown).toEqual(['rack.dispose', 'store.flush', 'store.dispose', 'store.open'])
    expect(stores).toHaveLength(2)
  })

  it('a boot asked for during a dispose waits for it, then boots afresh', async () => {
    const { headless } = new BackendManager(paths)
    await headless.ensure()
    const first = fake
    const released = deferred()
    first.dispose.mockImplementationOnce(async () => {
      await released.promise
      first.state = 'disposed'
    })
    const disposing = headless.dispose()
    fake = makeFakeSession()
    const booting = headless.ensure()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ScSession.create).toHaveBeenCalledOnce()
    released.resolve()
    await disposing
    await expect(booting).resolves.toBe(fake)
    expect(ScSession.create).toHaveBeenCalledTimes(2)
  })
})

describe('BackendManager perform and clock in app mode (#58)', () => {
  it('relays perform and clock requests to the app as sent, and answers with its result', async () => {
    const received: { method: string; params: unknown }[] = []
    const app = await startFakeApp({
      perform: (frame) => {
        received.push({ method: frame.method, params: frame.params })
        return { engine: 'fm', performance: {}, transpose: 3 }
      },
      clock: (frame) => {
        received.push({ method: frame.method, params: frame.params })
        return { bpm: 99, source: 'internal', locked: true, running: true, sync: 'internal' }
      },
      mix: (frame) => {
        received.push({ method: frame.method, params: frame.params })
        return { strips: { fm: { levelDb: -6 } } }
      },
      mod: (frame) => {
        received.push({ method: frame.method, params: frame.params })
        return { macros: [0.5] }
      },
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const backend = await manager.engineBackend({ ensure: false })
      expect(backend.mode).toBe('app')
      const set = { action: 'set', engine: 'fm', transpose: 3 } as const
      expect((await backend.perform(set)).transpose).toBe(3)
      expect((await backend.clock({ action: 'tap' })).bpm).toBe(99)
      const mixSet = { action: 'set', strips: { fm: { levelDb: -6 } } } as const
      expect((await backend.mix(mixSet)).strips.fm.levelDb).toBe(-6)
      expect((await backend.mod({ action: 'get' })).macros[0]).toBe(0.5)
      expect(received).toEqual([
        { method: 'perform', params: set },
        { method: 'clock', params: { action: 'tap' } },
        { method: 'mix', params: mixSet },
        { method: 'mod', params: { action: 'get' } },
      ])
      expect(ScSession.create).not.toHaveBeenCalled()
      await manager.dispose()
    } finally {
      app.close()
    }
  })
})

describe('BackendManager seq in app mode (#136)', () => {
  it('relays a seq request to the app as sent, and answers with its state', async () => {
    const received: { method: string; params: unknown }[] = []
    const app = await startFakeApp({
      seq: (frame) => {
        received.push({ method: frame.method, params: frame.params })
        return { playing: true, current: 2, position: { bar: 1, beat: 3 } }
      },
    })
    try {
      await writeLockfile(runDir, lockfileFor(app.port))
      const manager = new BackendManager(paths)
      const backend = await manager.engineBackend({ ensure: false })
      expect(backend.mode).toBe('app')
      const request = { transport: { queue: 2 }, mutes: { drum: true } } as const
      expect(await backend.seq(request)).toMatchObject({ playing: true, current: 2 })
      expect(await backend.seq({})).toMatchObject({ position: { bar: 1, beat: 3 } })
      expect(received).toEqual([
        { method: 'seq', params: request },
        { method: 'seq', params: {} },
      ])
      expect(ScSession.create).not.toHaveBeenCalled()
      await manager.dispose()
    } finally {
      app.close()
    }
  })
})
