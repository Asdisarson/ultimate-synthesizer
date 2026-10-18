import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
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
    EngineStore: {
      ...actual.EngineStore,
      open: vi.fn(async (dir: string) => {
        const store: FakeStore = {
          dir,
          flush: vi.fn(async () => {
            teardown.push('store.flush')
          }),
          dispose: vi.fn(async () => {
            teardown.push('store.dispose')
          }),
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
})

afterEach(async () => {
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

  it('refuses an app of another protocol version, without connecting or booting headless', async () => {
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
    const manager = new BackendManager(paths)
    const backend = await manager.engineBackend({ ensure: true })
    expect(backend.mode).toBe('headless')
    await backend.engine(play)
    expect(ScSession.create).toHaveBeenCalledOnce()
    expect(ScSession.create).toHaveBeenCalledWith({
      runDir: paths.headlessRunDir,
      audioDir: paths.audioDir,
      stateDir: paths.stateDir,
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
    expect(teardown).toEqual(['store.flush', 'rack.dispose', 'session.dispose', 'store.dispose'])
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
