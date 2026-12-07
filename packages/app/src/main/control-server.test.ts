import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type EngineResult, readLockfile, TypedEmitter } from '@usyn/sc-core'
import {
  DEFAULT_MODULATION,
  DEFAULT_PERFORMANCE,
  defaultMixState,
  emptySeqSnapshot,
} from '@usyn/sc-core/engines'
import { type PerformState, PROTOCOL_VERSION, serverFrameSchema } from '@usyn/sc-core/protocol'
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
  state: AppUiState = {
    sessionState: 'ready',
    booted: true,
    masterVolumeDb: 0,
    masterMono: false,
    masterMonoNote: null,
    lastEval: null,
    activeEngine: 'subtractive',
    perform: { engine: 'subtractive', performance: DEFAULT_PERFORMANCE, transpose: 0 },
    clock: { bpm: 120, source: 'internal', locked: true, running: true, sync: 'internal' },
    mix: defaultMixState(),
    mod: DEFAULT_MODULATION,
  }
  getState = () => this.state
  mix = vi.fn((_request: unknown) => this.state.mix)
  bench = vi.fn(async (command: unknown) => ({ ran: command }) as never)
  mod = vi.fn((_request: unknown) => this.state.mod)
  seq = vi.fn(async (request: unknown) => ({ ran: request }) as never)
  perform = vi.fn(
    (engine = 'subtractive'): PerformState => ({ ...this.state.perform, engine: engine as never }),
  )
  setPerform = vi.fn(
    (set: { engine?: string; transpose?: number }): PerformState => ({
      ...this.state.perform,
      engine: (set.engine ?? 'subtractive') as never,
      transpose: set.transpose ?? 0,
    }),
  )
  clockStatus = vi.fn(() => this.state.clock)
  setClock = vi.fn((patch: { bpm?: number }) => ({ ...this.state.clock, ...patch }) as never)
  tapClock = vi.fn(() => this.state.clock as never)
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
  /**
   * Answers as the rack would: `state` holds the active engine and, after a
   * setParams, the stored values — clamped here to ≤ 10 so a read-back shows.
   */
  engine = vi.fn(async (cmd: unknown) => {
    const { op, engine, params } = cmd as {
      op: string
      engine?: string
      params?: Record<string, number>
    }
    const stored =
      op === 'setParams' && engine && params
        ? {
            [engine]: Object.fromEntries(
              Object.entries(params).map(([id, value]) => [id, Math.min(value, 10)]),
            ),
          }
        : {}
    return { state: { activeEngine: 'fm', params: stored } } as never as EngineResult
  })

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

  it('survives a frame of null and a frame over the size cap', async () => {
    const ws = await connect({ token: server.token })
    ws.send('null')
    expect((await request(ws, 'getState')).result).toBeDefined()
    // Over the cap: the server ends that socket, and nothing throws in the host process.
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    ws.on('error', () => {})
    ws.send('x'.repeat(2 * 1024 * 1024))
    await closed
    const again = await connect({ token: server.token })
    expect((await request(again, 'getState')).result).toBeDefined()
    again.close()
  })

  it('broadcasts host events to connected clients', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    host.trigger({ kind: 'post', line: 'hello from sclang' })
    expect(await received).toEqual([
      { event: 'post', data: { kind: 'post', line: 'hello from sclang' } },
    ])
    ws.close()
  })
})

/** The next `count` event frames (responses skipped), in arrival order. */
function nextEvents(ws: WebSocket, count: number): Promise<Record<string, unknown>[]> {
  return new Promise((resolve) => {
    const frames: Record<string, unknown>[] = []
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>
      if (!('event' in frame)) return
      frames.push(frame)
      if (frames.length === count) {
        ws.off('message', onMessage)
        resolve(frames)
      }
    }
    ws.on('message', onMessage)
  })
}

const closeCode = (ws: WebSocket) =>
  new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))

describe('ControlServer protocol version', () => {
  it('advertises the protocol version in the lockfile', async () => {
    expect((await readLockfile(dir))?.version).toBe(PROTOCOL_VERSION)
  })

  it('rejects a v1 hello: closed 1002, and a request sent right behind it is never run', async () => {
    const ws = await connect({ token: server.token })
    const closed = closeCode(ws)
    // Same tick: the request reaches the server while the socket is closing.
    ws.send(JSON.stringify({ type: 'hello', token: server.token, version: 1 }))
    ws.send(JSON.stringify({ id: 7, method: 'setVolume', params: { db: -20 } }))
    ws.send(JSON.stringify({ id: 8, method: 'engine', params: { op: 'select', engine: 'fm' } }))
    expect(await closed).toBe(1002)
    expect(host.setVolume).not.toHaveBeenCalled()
    expect(host.engine).not.toHaveBeenCalled()
  })

  it('serves a client that says hello with the current version', async () => {
    const ws = await connect({ token: server.token })
    ws.send(JSON.stringify({ type: 'hello', token: server.token, version: PROTOCOL_VERSION }))
    const status = await request(ws, 'status')
    expect((status.result as Record<string, unknown>).sessionState).toBe('ready')
    expect(ws.readyState).toBe(WebSocket.OPEN)
    ws.close()
  })
})

describe('ControlServer engine method', () => {
  it('refuses the MIDI learn ops: learn, unlearn and cc never reach the host (75.8)', async () => {
    const ws = await connect({ token: server.token })
    const target = { kind: 'macro', index: 0 }
    for (const cmd of [
      { op: 'learn', target },
      { op: 'unlearn', target },
      { op: 'cc', channel: 1, controller: 74, value: 64 },
    ]) {
      const reply = await request(ws, 'engine', cmd)
      expect((reply.error as Record<string, unknown>).message, cmd.op).toMatch(
        /MIDI learn and the velocity curve are not exposed/,
      )
    }
    expect(host.engine).not.toHaveBeenCalled()
    ws.close()
  })

  it('refuses the velocity curve: the hardware setup’s, like MIDI learn, never set from a WS client (#168)', async () => {
    const ws = await connect({ token: server.token })
    for (const cmd of [
      { op: 'velocityCurve', curve: 'hard' },
      { op: 'velocityCurve', curve: 'fixed', fixed: 90 },
    ]) {
      const reply = await request(ws, 'engine', cmd)
      expect((reply.error as Record<string, unknown>).message, cmd.curve).toMatch(
        /engine op 'velocityCurve' is the window's alone/,
      )
    }
    expect(host.engine).not.toHaveBeenCalled()
    ws.close()
  })

  it('dispatches the engine command to the host as sent and answers with its result', async () => {
    const ws = await connect({ token: server.token })
    const cmd = { op: 'select', engine: 'fm' }
    const reply = await request(ws, 'engine', cmd)
    // From Claude: the params events it causes say so, and the window mirrors them as such.
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(cmd, 'mcp')
    expect(reply.result).toEqual({ state: { activeEngine: 'fm', params: {} } })
    ws.close()
  })

  it('a sustain with no source from a WS client works the `mcp` pedal, not the default one (#33 review, M1)', async () => {
    const ws = await connect({ token: server.token })
    await request(ws, 'engine', { op: 'sustain', on: true })
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(
      { op: 'sustain', on: true, source: 'mcp' },
      'mcp',
    )
    ws.close()
  })

  it('a sostenuto or soft with no source works the `mcp` pedal too (#169)', async () => {
    const ws = await connect({ token: server.token })
    await request(ws, 'engine', { op: 'sostenuto', on: true })
    await request(ws, 'engine', { op: 'soft', on: false })
    await request(ws, 'engine', { op: 'soft', on: true, source: 'looper' })
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'sostenuto', on: true, source: 'mcp' }, 'mcp'],
      [{ op: 'soft', on: false, source: 'mcp' }, 'mcp'],
      [{ op: 'soft', on: true, source: 'looper' }, 'mcp'],
    ])
    ws.close()
  })

  it('a sustain naming its source keeps it', async () => {
    const ws = await connect({ token: server.token })
    await request(ws, 'engine', { op: 'sustain', on: false, source: 'looper' })
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(
      { op: 'sustain', on: false, source: 'looper' },
      'mcp',
    )
    ws.close()
  })

  it('answers bad params on a known method as EBADREQUEST naming the first issue, like a malformed frame', async () => {
    const ws = await connect({ token: server.token })
    for (const [method, params] of [
      ['setVolume', { db: 99 }],
      ['eval', { code: '' }],
      ['record', { seconds: 'ten' }],
      ['postLog', { lines: 0.5 }],
    ] as const) {
      const { error } = (await request(ws, method, params)) as {
        error?: { code: string; message: string }
      }
      expect(error?.code, method).toBe('EBADREQUEST')
      expect(error?.message, method).not.toMatch(/^\s*\[/)
    }
    expect(host.setVolume).not.toHaveBeenCalled()
    expect(host.eval).not.toHaveBeenCalled()
    ws.close()
  })

  it('answers a command the host rejects with an error naming why', async () => {
    host.engine.mockRejectedValueOnce(new Error("engine 'fm' has no param 'wobble'"))
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'engine', { op: 'setParams', params: { wobble: 1 } })
    expect(reply.error).toEqual({ code: 'EFAILED', message: "engine 'fm' has no param 'wobble'" })
    ws.close()
  })
})

describe('ControlServer namespaced setParams', () => {
  it('routes engine.param keys to the rack through the engine command, one per engine', async () => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'setParams', {
      params: { 'fm.index': 5, 'fm.ratio': 2, 'subtractive.cutoff': 800 },
    })
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'setParams', engine: 'fm', params: { index: 5, ratio: 2 } }, 'mcp'],
      [{ op: 'setParams', engine: 'subtractive', params: { cutoff: 800 } }, 'mcp'],
    ])
    expect(host.setVolume).not.toHaveBeenCalled()
    // What the rack stored (clamped), not what was asked for.
    expect(reply.result).toEqual({
      applied: { 'fm.index': 5, 'fm.ratio': 2, 'subtractive.cutoff': 10 },
    })
    ws.close()
  })

  it('still sets masterVolumeDb beside engine params', async () => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'setParams', { params: { masterVolumeDb: -6, 'fm.index': 3 } })
    expect(host.setVolume).toHaveBeenCalledExactlyOnceWith(-6)
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(
      { op: 'setParams', engine: 'fm', params: { index: 3 } },
      'mcp',
    )
    expect(reply.result).toEqual({ applied: { masterVolumeDb: -6, 'fm.index': 3 } })
    ws.close()
  })

  it.each([
    ['an unknown param on a real engine', { 'fm.nope': 1 }],
    ['an engine outside the catalog', { 'theremin.index': 1 }],
    ['a bare engine param', { cutoff: 800 }],
  ])('rejects %s and applies nothing — not even the valid keys before it', async (_, bad) => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'setParams', {
      params: { masterVolumeDb: -6, 'fm.index': 3, ...bad },
    })
    expect((reply.error as Record<string, unknown>).message).toContain('unknown param')
    expect(host.setVolume).not.toHaveBeenCalled()
    expect(host.engine).not.toHaveBeenCalled()
    ws.close()
  })
})

describe('ControlServer broadcast', () => {
  it('broadcasts engine and voices events in frames the MCP client accepts', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 2)
    const engine: IpcEvent = { kind: 'engine', state: { activeEngine: 'fm' } as never }
    const voices: IpcEvent = {
      kind: 'voices',
      voices: [{ engine: 'fm', nodeId: 1_500_000_001, note: 60 } as never],
    }
    host.trigger(engine)
    host.trigger(voices)
    const frames = await received
    expect(frames).toEqual([
      { event: 'engine', data: engine },
      { event: 'voices', data: voices },
    ])
    for (const frame of frames) expect(serverFrameSchema.safeParse(frame).success).toBe(true)
    ws.close()
  })

  it('keeps sending state changes as stateChanged', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    host.trigger({ kind: 'state', state: host.state })
    expect((await received)[0]?.event).toBe('stateChanged')
    ws.close()
  })

  it('never sends meter frames (20 Hz) to the MCP — only the allowlisted kinds', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 2)
    host.trigger({ kind: 'meter', meter: { peak: [0.1], rms: [0.05] } as never })
    host.trigger({ kind: 'status', status: { numSynths: 1 } as never })
    host.trigger({ kind: 'meter', meter: { peak: [0.2], rms: [0.1] } as never })
    host.trigger({ kind: 'post', line: 'after the meters' })
    // Frames arrive in send order: a meter that got through would come first.
    expect((await received).map((frame) => frame.event)).toEqual(['status', 'post'])
    ws.close()
  })

  it('never sends scope frames (the display slot’s, ≤ 30 Hz) to the MCP (#38)', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    const frame = { samples: new Float32Array(2048), sampleRate: 48_000 }
    host.trigger({ kind: 'scope', frame })
    host.trigger({ kind: 'scope', frame })
    host.trigger({ kind: 'post', line: 'after the scope frames' })
    expect((await received).map((f) => f.event)).toEqual(['post'])
    ws.close()
  })

  it('keeps params events (the window’s echo bookkeeping) in the app — the MCP gets the engine state', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    host.trigger({ kind: 'params', engine: 'fm', params: { index: 3 }, origin: 'ui' })
    host.trigger({ kind: 'post', line: 'after the params' })
    expect((await received).map((frame) => frame.event)).toEqual(['post'])
    ws.close()
  })

  it('keeps clock events (one a beat) in the app — not on the MCP broadcast (46.7)', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    const clock = { bpm: 120, source: 'internal', beat: 4 } as never
    host.trigger({ kind: 'clock', clock })
    host.trigger({ kind: 'clock', clock })
    host.trigger({ kind: 'post', line: 'after the clock' })
    expect((await received).map((frame) => frame.event)).toEqual(['post'])
    ws.close()
  })
})

describe('ControlServer perform and clock methods (#58, 50.7)', () => {
  it('perform get answers the active engine’s state, or a named engine’s', async () => {
    const ws = await connect({ token: server.token })
    const active = await request(ws, 'perform', { action: 'get' })
    expect(active.result).toEqual(host.state.perform)
    const fm = await request(ws, 'perform', { action: 'get', engine: 'fm' })
    expect((fm.result as PerformState).engine).toBe('fm')
    expect(host.perform).toHaveBeenLastCalledWith('fm')
    ws.close()
  })

  it('perform set hands the host the patch and transpose, without the action', async () => {
    const ws = await connect({ token: server.token })
    const set = { engine: 'fm', performance: { arp: { on: true } }, transpose: -5 }
    const reply = await request(ws, 'perform', { action: 'set', ...set })
    expect(host.setPerform).toHaveBeenCalledWith(set)
    expect((reply.result as PerformState).transpose).toBe(-5)
    ws.close()
  })

  it.each([
    ['no action', {}],
    ['a set that changes nothing', { action: 'set' }],
    ['an arp field out of range', { action: 'set', performance: { arp: { octaves: 9 } } }],
    ['a transpose past ±24', { action: 'set', transpose: 30 }],
  ])('answers a perform with %s as EBADREQUEST, running nothing', async (_what, params) => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'perform', params)
    expect((reply.error as Record<string, unknown>).code).toBe('EBADREQUEST')
    expect(host.setPerform).not.toHaveBeenCalled()
    ws.close()
  })

  it('clock get, set and tap reach the host; set and tap answer with the status', async () => {
    const ws = await connect({ token: server.token })
    expect((await request(ws, 'clock', { action: 'get' })).result).toEqual(host.state.clock)
    const set = await request(ws, 'clock', { action: 'set', bpm: 98 })
    expect(host.setClock).toHaveBeenCalledWith({ bpm: 98 })
    expect(set.result).toEqual({ ...host.state.clock, bpm: 98 })
    await request(ws, 'clock', { action: 'tap' })
    expect(host.tapClock).toHaveBeenCalledOnce()
    ws.close()
  })

  it.each([
    ['a tempo out of range', { action: 'set', bpm: 400 }],
    ['an unknown action', { action: 'start' }],
  ])('answers a clock with %s as EBADREQUEST', async (_what, params) => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'clock', params)
    expect((reply.error as Record<string, unknown>).code).toBe('EBADREQUEST')
    expect(host.setClock).not.toHaveBeenCalled()
    ws.close()
  })

  it('a bench command reaches the host checked; a malformed one is refused before it (#233)', async () => {
    const ws = await connect({ token: server.token })
    const add = { op: 'add', type: 'gen', params: { freq: 220 } }
    expect((await request(ws, 'bench', add)).result).toEqual({ ran: add })
    expect(host.bench).toHaveBeenLastCalledWith(add)
    host.bench.mockClear()
    for (const bad of [undefined, {}, { op: 'explode' }, { op: 'add', type: 'gen', extra: 1 }]) {
      expect((await request(ws, 'bench', bad)).error, JSON.stringify(bad)).toBeDefined()
    }
    expect(host.bench).not.toHaveBeenCalled()
    ws.close()
  })

  it('mix and mod get and set reach the host checked, and answer with its state (#95)', async () => {
    const ws = await connect({ token: server.token })
    expect((await request(ws, 'mix', { action: 'get' })).result).toEqual(host.state.mix)
    expect(host.mix).toHaveBeenLastCalledWith({ action: 'get' })
    const mixSet = { action: 'set', strips: { fm: { levelDb: -6 } }, master: { highDb: -3 } }
    await request(ws, 'mix', mixSet)
    expect(host.mix).toHaveBeenLastCalledWith(mixSet)
    expect((await request(ws, 'mod', { action: 'get' })).result).toEqual(host.state.mod)
    const modSet = { action: 'set', macros: [{ index: 0, value: 0.5 }] }
    await request(ws, 'mod', modSet)
    expect(host.mod).toHaveBeenLastCalledWith(modSet)
    ws.close()
  })

  it.each([
    ['mix', 'no action', {}],
    ['mix', 'a set that changes nothing', { action: 'set' }],
    ['mix', 'a strip level past +6 dB', { action: 'set', strips: { fm: { levelDb: 7 } } }],
    [
      'mix',
      'an insert type the strip lacks',
      { action: 'set', inserts: { fm: [{ slot: 0, type: 'plate' }] } },
    ],
    ['mod', 'a set that changes nothing', { action: 'set' }],
    ['mod', 'a macro past 7', { action: 'set', macros: [{ index: 8, value: 0 }] }],
    [
      'mod',
      'a depth past ±1',
      {
        action: 'set',
        assign: [
          {
            source: { kind: 'follower' },
            target: { kind: 'strip', engine: 'fm', control: 'pan' },
            depth: 2,
          },
        ],
      },
    ],
  ])('answers a %s with %s as EBADREQUEST, running nothing', async (method, _what, params) => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, method, params)
    expect((reply.error as Record<string, unknown>).code).toBe('EBADREQUEST')
    expect(host.mix).not.toHaveBeenCalled()
    expect(host.mod).not.toHaveBeenCalled()
    ws.close()
  })

  it('broadcasts mix and mod events to the MCP, in frames it accepts (#95)', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 2)
    const mix: IpcEvent = { kind: 'mix', mix: host.state.mix }
    const mod: IpcEvent = { kind: 'mod', mod: host.state.mod }
    host.trigger(mix)
    host.trigger(mod)
    const frames = await received
    expect(frames).toEqual([
      { event: 'mix', data: mix },
      { event: 'mod', data: mod },
    ])
    for (const frame of frames) expect(serverFrameSchema.safeParse(frame).success).toBe(true)
    ws.close()
  })

  it('answers a seq request with what the host answers, run checked (#136)', async () => {
    const ws = await connect({ token: server.token })
    expect((await request(ws, 'seq', {})).result).toEqual({ ran: {} })
    const go = { steps: [{ op: 'clearStep', engine: 'drum', index: 0 }], transport: { play: true } }
    expect((await request(ws, 'seq', go)).result).toEqual({ ran: go })
    ws.close()
  })

  it.each([
    ['an unknown part', { holdStep: true }],
    ['play and stop together', { transport: { play: true, stop: true } }],
    ['an empty steps list', { steps: [] }],
    ['a slot past 15', { transport: { queue: 16 } }],
    ['two set actions', { set: { save: 'a', load: 'b' } }],
  ])('answers a seq with %s as EBADREQUEST, running nothing (#136)', async (_what, params) => {
    const ws = await connect({ token: server.token })
    const reply = await request(ws, 'seq', params)
    expect((reply.error as Record<string, unknown>).code).toBe('EBADREQUEST')
    expect(host.seq).not.toHaveBeenCalled()
    ws.close()
  })

  it('broadcasts seq events to the MCP, in frames it accepts (#136)', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    const seq: IpcEvent = { kind: 'seq', sequencer: emptySeqSnapshot() }
    host.trigger(seq)
    const frames = await received
    // The live pattern stays out of the broadcast: the MCP reads one on demand (synth_seq).
    const { pattern: _pattern, ...without } = (seq as { sequencer: object }).sequencer as {
      pattern: unknown
    }
    expect(frames).toEqual([{ event: 'seq', data: { kind: 'seq', sequencer: without } }])
    expect(JSON.stringify(frames)).not.toContain('"tracks"')
    // The event the host emitted is untouched: the window's keeps its pattern.
    expect((seq as { sequencer: { pattern: unknown } }).sequencer.pattern).toBeDefined()
    expect(serverFrameSchema.safeParse(frames[0]).success).toBe(true)
    ws.close()
  })

  it('broadcasts perform events to the MCP, in frames it accepts (50.9)', async () => {
    const ws = await connect({ token: server.token })
    const received = nextEvents(ws, 1)
    const perform: IpcEvent = { kind: 'perform', perform: host.state.perform }
    host.trigger(perform)
    const frames = await received
    expect(frames).toEqual([{ event: 'perform', data: perform }])
    expect(serverFrameSchema.safeParse(frames[0]).success).toBe(true)
    ws.close()
  })
})

describe('ControlServer stuck-note safety for live notes (#58)', () => {
  /** A connected client past its hello. */
  async function client(): Promise<WebSocket> {
    const ws = await connect({ token: server.token })
    ws.send(JSON.stringify({ type: 'hello', token: server.token, version: PROTOCOL_VERSION }))
    return ws
  }
  const noteOn = (note: number, source = 'mcp') => ({ op: 'noteOn', note, velocity: 90, source })

  it('a client that goes away releases the notes it pressed and still holds — one note-off each', async () => {
    const ws = await client()
    await request(ws, 'engine', noteOn(60))
    await request(ws, 'engine', noteOn(64))
    await request(ws, 'engine', noteOn(64))
    await request(ws, 'engine', { op: 'select', engine: 'fm' })
    host.engine.mockClear()
    ws.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(2))
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'noteOff', note: 60, source: 'mcp' }, 'mcp'],
      [{ op: 'noteOff', note: 64, source: 'mcp' }, 'mcp'],
    ])
  })

  it("never releases a whole source on close: another client's notes on the same source ring on (#62)", async () => {
    const a = await client()
    const b = await client()
    await request(a, 'engine', noteOn(60))
    await request(b, 'engine', noteOn(64))
    // The user's own typing, which a client may also name.
    await request(b, 'engine', noteOn(72, 'typing'))
    host.engine.mockClear()
    a.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine.mock.calls).toEqual([[{ op: 'noteOff', note: 60, source: 'mcp' }, 'mcp']])
    host.engine.mockClear()
    b.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(2))
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'noteOff', note: 64, source: 'mcp' }, 'mcp'],
      [{ op: 'noteOff', note: 72, source: 'typing' }, 'mcp'],
    ])
  })

  it('a note the client released itself, or a source it released, is not released again (#62)', async () => {
    const ws = await client()
    await request(ws, 'engine', noteOn(60))
    await request(ws, 'engine', noteOn(64))
    await request(ws, 'engine', { op: 'noteOff', note: 64, source: 'mcp' })
    await request(ws, 'engine', noteOn(50, 'mcp:b'))
    await request(ws, 'engine', { op: 'releaseSource', source: 'mcp:b' })
    host.engine.mockClear()
    ws.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine.mock.calls).toEqual([[{ op: 'noteOff', note: 60, source: 'mcp' }, 'mcp']])
  })

  it('a note-on the host refused left nothing to release (#62)', async () => {
    const ws = await client()
    host.engine.mockRejectedValueOnce(new Error('SC is not running'))
    const reply = await request(ws, 'engine', noteOn(60))
    expect((reply.error as Record<string, unknown>).code).toBe('EFAILED')
    host.engine.mockClear()
    ws.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine).not.toHaveBeenCalled()
  })

  it('a pedal the client left down goes up after its notes are released; one it lifted stays alone (#62)', async () => {
    const ws = await client()
    await request(ws, 'engine', { op: 'sustain', on: true })
    await request(ws, 'engine', noteOn(60))
    await request(ws, 'engine', { op: 'sustain', on: true, source: 'mcp:b' })
    await request(ws, 'engine', { op: 'sustain', on: false, source: 'mcp:b' })
    host.engine.mockClear()
    ws.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'noteOff', note: 60, source: 'mcp' }, 'mcp'],
      [{ op: 'sustain', on: false, source: 'mcp' }, 'mcp'],
    ])
  })

  it('a sostenuto or soft pedal the client left down goes up when it goes, after the sustain pedal (#169)', async () => {
    const ws = await client()
    await request(ws, 'engine', { op: 'soft', on: true })
    await request(ws, 'engine', { op: 'sostenuto', on: true })
    await request(ws, 'engine', { op: 'sustain', on: true })
    await request(ws, 'engine', { op: 'sostenuto', on: true, source: 'mcp:b' })
    await request(ws, 'engine', { op: 'sostenuto', on: false, source: 'mcp:b' })
    host.engine.mockClear()
    ws.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'sustain', on: false, source: 'mcp' }, 'mcp'],
      [{ op: 'sostenuto', on: false, source: 'mcp' }, 'mcp'],
      [{ op: 'soft', on: false, source: 'mcp' }, 'mcp'],
    ])
  })

  it('releaseSource forgets the sostenuto and soft pedals it lifted (#169)', async () => {
    const ws = await client()
    await request(ws, 'engine', { op: 'sostenuto', on: true })
    await request(ws, 'engine', { op: 'soft', on: true })
    await request(ws, 'engine', { op: 'releaseSource', source: 'mcp' })
    host.engine.mockClear()
    ws.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine).not.toHaveBeenCalled()
  })

  it('a chord pad the client still holds is let go when it goes, after its notes (#164)', async () => {
    const ws = await client()
    const pad = (degree: number, source = 'mcp') => ({
      op: 'pad',
      degree,
      on: true,
      octave: 4,
      velocity: 90,
      source,
    })
    await request(ws, 'engine', pad(1))
    await request(ws, 'engine', pad(5))
    await request(ws, 'engine', pad(5))
    await request(ws, 'engine', noteOn(60))
    await request(ws, 'engine', pad(2))
    await request(ws, 'engine', { op: 'pad', degree: 2, on: false, source: 'mcp' })
    await request(ws, 'engine', pad(3, 'mcp:b'))
    await request(ws, 'engine', { op: 'releaseSource', source: 'mcp:b' })
    host.engine.mockClear()
    ws.close()
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine.mock.calls).toEqual([
      [{ op: 'noteOff', note: 60, source: 'mcp' }, 'mcp'],
      [{ op: 'pad', degree: 1, on: false, source: 'mcp' }, 'mcp'],
      [{ op: 'pad', degree: 5, on: false, source: 'mcp' }, 'mcp'],
    ])
  })

  it('allNotesOff forgets the pads too (#164)', async () => {
    const ws = await client()
    await request(ws, 'engine', {
      op: 'pad',
      degree: 1,
      on: true,
      octave: 4,
      velocity: 90,
      source: 'mcp',
    })
    await request(ws, 'engine', { op: 'allNotesOff' })
    host.engine.mockClear()
    ws.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine).not.toHaveBeenCalled()
  })

  it('a close while a note-on is still running releases that note too', async () => {
    const ws = await client()
    let finish = (): void => {}
    host.engine.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ state: { activeEngine: 'fm', params: {} } } as never)
        }),
    )
    ws.send(JSON.stringify({ id: 1, method: 'engine', params: noteOn(60) }))
    await vi.waitFor(() => expect(host.engine).toHaveBeenCalledTimes(1))
    ws.close()
    await vi.waitFor(() =>
      expect(host.engine).toHaveBeenLastCalledWith(
        { op: 'noteOff', note: 60, source: 'mcp' },
        'mcp',
      ),
    )
    finish()
  })

  it('a client that pressed no note releases nothing when it goes', async () => {
    const ws = await connect({ token: server.token })
    await request(ws, 'engine', { op: 'select', engine: 'fm' })
    host.engine.mockClear()
    ws.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.engine).not.toHaveBeenCalled()
  })
})
