import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

interface FakeSession {
  state: string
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

vi.mock('@usyn/sc-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@usyn/sc-core')>()
  return {
    ...actual,
    ScSession: {
      create: vi.fn(async () => fake),
    },
  }
})

const { writeLockfile } = await import('@usyn/sc-core')
const { BackendManager } = await import('./backend-manager.js')

const TOKEN = 'unit-test-token-123'

function startFakeApp(): Promise<{ port: number; close: () => void; seen: string[] }> {
  return new Promise((resolve) => {
    const seen: string[] = []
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
          close: () => wss.close(),
          seen,
        })
      },
    )
    wss.on('connection', (ws, req) => {
      if (req.headers['x-usyn-token'] !== TOKEN) {
        ws.close(4001, 'bad token')
        return
      }
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as { type?: string; id?: number; method?: string }
        if (frame.type === 'hello') return
        seen.push(frame.method ?? '?')
        if (frame.method === 'status') {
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

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-'))
  fake = makeFakeSession()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  vi.clearAllMocks()
})

const lockfileFor = (port: number, pid = process.pid, token = TOKEN) => ({
  pid,
  port,
  token,
  startedAt: new Date().toISOString(),
  version: 1,
})

describe('BackendManager arbitration', () => {
  it('returns null with no lockfile and ensure:false (sc_status must not boot SC)', async () => {
    const manager = new BackendManager(dir)
    expect(await manager.resolve({ ensure: false })).toBeNull()
  })

  it('boots headless with no lockfile and ensure:true', async () => {
    const manager = new BackendManager(dir)
    const backend = await manager.resolve({ ensure: true })
    expect(backend?.mode).toBe('headless')
    expect((await backend?.status())?.sessionState).toBe('ready')
  })

  it('treats a dead-pid lockfile as stale and deletes it', async () => {
    await writeLockfile(dir, lockfileFor(50000, 9_999_999))
    const manager = new BackendManager(dir)
    expect(await manager.resolve({ ensure: false })).toBeNull()
    const { readLockfile } = await import('@usyn/sc-core')
    expect(await readLockfile(dir)).toBeNull()
  })

  it('relays through the app when the lockfile leads to a live control server', async () => {
    const app = await startFakeApp()
    try {
      await writeLockfile(dir, lockfileFor(app.port))
      const manager = new BackendManager(dir)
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
      await writeLockfile(dir, lockfileFor(app.port, process.pid, 'wrong-token-value'))
      const manager = new BackendManager(dir)
      const backend = await manager.resolve({ ensure: true })
      expect(backend?.mode).toBe('headless')
    } finally {
      app.close()
    }
  })

  it('falls back to headless when nothing listens on the advertised port', async () => {
    await writeLockfile(dir, lockfileFor(1)) // port 1: nothing listens
    const manager = new BackendManager(dir)
    const backend = await manager.resolve({ ensure: true })
    expect(backend?.mode).toBe('headless')
  })

  it('hands over: disposes the headless session when the app appears', async () => {
    const manager = new BackendManager(dir)
    const headless = await manager.resolve({ ensure: true })
    expect(headless?.mode).toBe('headless')

    const app = await startFakeApp()
    try {
      await writeLockfile(dir, lockfileFor(app.port))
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
      await writeLockfile(dir, lockfileFor(app.port))
      const manager = new BackendManager(dir)
      const first = await manager.resolve({ ensure: false })
      const second = await manager.resolve({ ensure: false })
      expect(second).toBe(first)
    } finally {
      app.close()
    }
  })
})
