import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLockfile, TypedEmitter } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import type { AppUiState, IpcEvent } from '../shared/ipc-contract.js'
import { type ControlHost, ControlServer } from './control-server.js'

/** Every port a WebSocketServer was asked to listen on, in order (servers are real: call-through). */
const listenedPorts = vi.hoisted(() => [] as (number | undefined)[])
vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>()
  class RecordingServer extends actual.WebSocketServer {
    constructor(...args: ConstructorParameters<typeof actual.WebSocketServer>) {
      listenedPorts.push(args[0]?.port)
      super(...args)
    }
  }
  return { ...actual, WebSocketServer: RecordingServer }
})

class FakeHost extends TypedEmitter<{ event: (event: IpcEvent) => void }> implements ControlHost {
  state: AppUiState = { sessionState: 'ready', booted: true, masterVolumeDb: 0, lastEval: null }
  getState = () => this.state
  serverStatus = () => ({ numSynths: 1 })
  boot = vi.fn(async () => this.state)
  eval = vi.fn(async (code: string) => ({
    ok: true as const,
    result: `ran:${code}`,
    durationMs: 1,
  }))
  stopAll = vi.fn(async () => {})
  setVolume = vi.fn((db: number) => {
    this.state = { ...this.state, masterVolumeDb: db }
  })
  record = vi.fn(async () => ({ path: '/tmp/r.wav', seconds: 1, analysis: {} }) as never)
  postLog = vi.fn(() => ['post line'])

  trigger(event: IpcEvent): void {
    this.emit('event', event)
  }
}

let dir: string
let host: FakeHost
let server: ControlServer

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-ctl-'))
  host = new FakeHost()
  // Ephemeral, like a hermetic instance: the suite leaves the user's 47110 alone.
  server = await ControlServer.start(host, dir, 0)
})

afterEach(async () => {
  await server.close()
  await rm(dir, { recursive: true, force: true })
})

function connect(opts: { token?: string; origin?: string } = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (opts.token) headers['x-usyn-token'] = opts.token
    if (opts.origin) headers.origin = opts.origin
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, { headers })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('unexpected-response', () => reject(new Error('rejected at upgrade')))
  })
}

function request(
  ws: WebSocket,
  method: string,
  params?: unknown,
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 100000)
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>
      if (frame.id === id) {
        ws.off('message', onMessage)
        resolve(frame)
      }
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

describe('ControlServer port choice', () => {
  it('given port 0 (a hermetic instance), listens on an ephemeral port and never tries 47110', async () => {
    listenedPorts.length = 0
    const hermeticDir = await mkdtemp(join(tmpdir(), 'usyn-ctl-hermetic-'))
    const hermetic = await ControlServer.start(new FakeHost(), hermeticDir, 0)
    try {
      expect(listenedPorts).toEqual([0])
      expect(hermetic.port).toBeGreaterThan(0)
      expect(hermetic.port).not.toBe(47110)
      expect((await readLockfile(hermeticDir))?.port).toBe(hermetic.port)
    } finally {
      await hermetic.close()
      await rm(hermeticDir, { recursive: true, force: true })
    }
  })

  it("by default (the user's instance), tries the well-known 47110 first", async () => {
    listenedPorts.length = 0
    const userDir = await mkdtemp(join(tmpdir(), 'usyn-ctl-user-'))
    const user = await ControlServer.start(new FakeHost(), userDir)
    try {
      expect(listenedPorts[0]).toBe(47110)
      // 47110 if it was free; otherwise the ephemeral fallback the lockfile names.
      expect(listenedPorts.slice(1)).toEqual(user.port === 47110 ? [] : [0])
    } finally {
      await user.close()
      await rm(userDir, { recursive: true, force: true })
    }
  })
})

describe('ControlServer', () => {
  it('writes a valid lockfile and removes it on close', async () => {
    const lockfile = await readLockfile(dir)
    expect(lockfile?.port).toBe(server.port)
    expect(lockfile?.token).toBe(server.token)
    expect(lockfile?.pid).toBe(process.pid)
    await server.close()
    expect(await readLockfile(dir)).toBeNull()
  })

  it('rejects upgrades without the token', async () => {
    await expect(connect()).rejects.toThrow()
  })

  it('rejects upgrades with a wrong token', async () => {
    await expect(connect({ token: 'wrong' })).rejects.toThrow()
  })

  it('rejects browser upgrades (Origin header) even with a valid token', async () => {
    await expect(connect({ token: server.token, origin: 'https://evil.example' })).rejects.toThrow()
  })

  it('relays boot onto the host (sc_boot must work in app mode)', async () => {
    const ws = await connect({ token: server.token })
    const result = await request(ws, 'boot')
    expect(host.boot).toHaveBeenCalledOnce()
    expect((result.result as Record<string, unknown>).sessionState).toBe('ready')
    ws.close()
  })

  it('plumbs eval timeoutMs through to the host', async () => {
    const ws = await connect({ token: server.token })
    await request(ws, 'eval', { code: '1+1', timeoutMs: 5000 })
    expect(host.eval).toHaveBeenCalledWith('1+1', 5000)
    ws.close()
  })

  it('closes connections that hello with a wrong protocol version', async () => {
    const ws = await connect({ token: server.token })
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
    ws.send(JSON.stringify({ type: 'hello', token: server.token, version: 999 }))
    expect(await closed).toBe(1002)
  })

  it('dispatches status/eval/postLog for authenticated clients', async () => {
    const ws = await connect({ token: server.token })
    const status = await request(ws, 'status')
    expect((status.result as Record<string, unknown>).sessionState).toBe('ready')

    const evalResult = await request(ws, 'eval', { code: '1+1' })
    expect((evalResult.result as Record<string, unknown>).result).toBe('ran:1+1')

    const log = await request(ws, 'postLog', {})
    expect(log.result).toEqual(['post line'])
    ws.close()
  })

  it('setParams maps masterVolumeDb onto the host and rejects unknown params', async () => {
    const ws = await connect({ token: server.token })
    await request(ws, 'setParams', { params: { masterVolumeDb: -12 } })
    expect(host.setVolume).toHaveBeenCalledWith(-12)

    const bad = await request(ws, 'setParams', { params: { filterCutoff: 1000 } })
    expect((bad.error as Record<string, unknown>).message).toContain('unknown param')
    ws.close()
  })

  it('answers invalid params with an error, not silence', async () => {
    const ws = await connect({ token: server.token })
    const bad = await request(ws, 'setVolume', { db: 999 })
    expect(bad.error).toBeDefined()
    ws.close()
  })

  it('broadcasts host events to connected clients', async () => {
    const ws = await connect({ token: server.token })
    const received = new Promise<Record<string, unknown>>((resolve) => {
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as Record<string, unknown>
        if (frame.event) resolve(frame)
      })
    })
    host.trigger({ kind: 'post', line: 'hello from sclang' })
    const frame = await received
    expect(frame.event).toBe('post')
    expect((frame.data as Record<string, unknown>).line).toBe('hello from sclang')
    ws.close()
  })
})
