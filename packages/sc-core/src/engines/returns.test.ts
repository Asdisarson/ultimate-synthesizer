import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { MonotonicAllocator } from '../server/allocators.js'
import { createSessionBuses, RETURNS_GROUP } from '../server/layout.js'
import { DEFAULT_RETURNS } from './mix/returns.js'
import { RETURN_FREE_AFTER_MS, ReturnNodes, type ReturnPort } from './returns.js'
import type { SynthDefFailure } from './synthdefs.js'

type Sent =
  | {
      op: '/s_new'
      def: string
      node: number
      action: number
      target: number
      params: Record<string, number>
    }
  | { op: '/n_set'; node: number; params: Record<string, number> }
  | { op: 'bundle'; timetag: bigint; messages: readonly OscMessage[] }
  | { op: '/n_free'; node: number }

class FakePort implements ReturnPort {
  readonly sent: Sent[] = []
  synthDefFailures: readonly SynthDefFailure[] = []
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = new MonotonicAllocator(7000, 7999)
  sNew(
    def: string,
    node: number,
    action: number,
    target: number,
    params: Record<string, number> = {},
  ) {
    this.sent.push({ op: '/s_new', def, node, action, target, params: { ...params } })
  }
  nSet(node: number, params: Record<string, number>) {
    this.sent.push({ op: '/n_set', node, params: { ...params } })
  }
  bundleError: Error | null = null
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    if (this.bundleError) throw this.bundleError
    this.sent.push({ op: 'bundle', timetag, messages })
    return 1
  }
  nFree(node: number) {
    this.sent.push({ op: '/n_free', node })
  }
}

const NOW = 1_000_000
const [REVERB_BUS, DELAY_BUS, DRIVE_BUS] = createSessionBuses(2).returnBuses as [
  number,
  number,
  number,
]
const ENGINE_BUSES = createSessionBuses(2).engineBuses
/** The first control bus a tree's view hands out: the duck detector's (#187). */
const DUCK_BUS = createSessionBuses(2).control.view().alloc()

function returns(port: FakePort | null = new FakePort()) {
  const nodes = new ReturnNodes({ port: () => port, now: () => NOW })
  return { nodes, port: port as FakePort }
}

describe('ReturnNodes (#91)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('spawns the reverb, the delay and the drive return at the returns’ tail on their buses, silent, then fades them in; the duck detector last, at the head', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    expect(port.sent).toEqual([
      {
        op: '/s_new',
        def: 'usyn-return-freeverb',
        node: 7000,
        action: 1,
        target: RETURNS_GROUP,
        params: {
          size: 0.6,
          damp: 0.5,
          levelDb: 0,
          duck: 0,
          duckBus: DUCK_BUS,
          bus: REVERB_BUS,
          on: 0,
        },
      },
      { op: '/n_set', node: 7000, params: { on: 1 } },
      {
        op: '/s_new',
        def: 'usyn-return-delay',
        node: 7001,
        action: 1,
        target: RETURNS_GROUP,
        params: {
          delayTime: 0.25,
          feedback: 0.4,
          pingPong: 0,
          dampHz: 6000,
          levelDb: 0,
          freeze: 0,
          brake: 0,
          bus: DELAY_BUS,
          on: 0,
        },
      },
      { op: '/n_set', node: 7001, params: { on: 1 } },
      // The drive return (#189), on the third return bus.
      {
        op: '/s_new',
        def: 'usyn-return-drive',
        node: 7002,
        action: 1,
        target: RETURNS_GROUP,
        params: { driveDb: 18, levelDb: 0, bus: DRIVE_BUS, on: 0 },
      },
      { op: '/n_set', node: 7002, params: { on: 1 } },
      // The duck detector (#187): last to be spawned, first in the group, reading every engine's bus.
      {
        op: '/s_new',
        def: 'usyn-return-duck',
        node: 7003,
        action: 0,
        target: RETURNS_GROUP,
        params: {
          ...Object.fromEntries(ENGINE_BUSES.map((bus, index) => [`in${index}`, bus])),
          bus: DUCK_BUS,
        },
      },
    ])
    expect(nodes.state()).toEqual(DEFAULT_RETURNS)
  })

  it('a knob is one /n_set of what moved; a new division is a new time', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    nodes.setReverb({ damp: 0.2 })
    nodes.setDelay({ division: '1/4', pingPong: true })
    expect(port.sent).toEqual([
      { op: '/n_set', node: 7000, params: { damp: 0.2 } },
      { op: '/n_set', node: 7001, params: { delayTime: 0.5, pingPong: 1 } },
    ])
  })

  it('a tempo change re-times the delay; the same tempo again sends nothing', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    nodes.setTempo(60)
    nodes.setTempo(60)
    expect(port.sent).toEqual([{ op: '/n_set', node: 7001, params: { delayTime: 0.5 } }])
  })

  it('freeze (#185): the node is told, a tempo or division change is held back while frozen, and lands on unfreeze', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    expect(nodes.setDelay({ freeze: true }).freeze).toBe(true)
    expect(port.sent).toEqual([{ op: '/n_set', node: 7001, params: { freeze: 1 } }])
    port.sent.length = 0
    // Frozen: the loop keeps its time whatever the clock or the division does.
    nodes.setTempo(60)
    nodes.setDelay({ division: '1/4' })
    expect(port.sent).toEqual([])
    // Unfrozen: the time of now (a quarter at 60 BPM) goes with it.
    nodes.setDelay({ freeze: false })
    expect(port.sent).toEqual([{ op: '/n_set', node: 7001, params: { delayTime: 1, freeze: 0 } }])
  })

  it('brake (#186): held, the node is told and a tempo change waits; released, the change lands', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    nodes.setDelay({ brake: true })
    expect(port.sent).toEqual([{ op: '/n_set', node: 7001, params: { brake: 1 } }])
    port.sent.length = 0
    nodes.setTempo(60)
    expect(port.sent).toEqual([])
    nodes.setDelay({ brake: false })
    expect(port.sent).toEqual([{ op: '/n_set', node: 7001, params: { delayTime: 0.5, brake: 0 } }])
    // Other knobs still move while it is held.
    port.sent.length = 0
    nodes.setDelay({ brake: true })
    nodes.setDelay({ feedback: 0.7 })
    expect(port.sent).toEqual([
      { op: '/n_set', node: 7001, params: { brake: 1 } },
      { op: '/n_set', node: 7001, params: { feedback: 0.7 } },
    ])
  })

  it('small tempo steps add up: the delay time is sent once it has moved from the time last sent', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    // 120 → 125 BPM in 0.01 steps: each moves an eighth by ≈ 0.02 ms, under the jitter threshold.
    for (let bpm = 120.01; bpm < 125.005; bpm += 0.01) nodes.setTempo(bpm)
    const times = port.sent.map((s) => (s.op === '/n_set' ? s.params.delayTime : null))
    expect(times.length).toBeGreaterThan(5)
    expect(times.at(-1)).toBeCloseTo(60 / 125 / 2, 3)
  })

  it('a reverb type change crossfades: the new node fades in, the old fades out and is freed after', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    nodes.setReverb({ type: 'gverb' })
    expect(port.sent).toEqual([
      expect.objectContaining({
        op: '/s_new',
        def: 'usyn-return-gverb',
        node: 7004,
        params: expect.objectContaining({ duckBus: DUCK_BUS }),
      }),
      { op: '/n_set', node: 7004, params: { on: 1 } },
      { op: '/n_set', node: 7000, params: { on: 0 } },
      {
        op: 'bundle',
        timetag: ntpTimetag(NOW + RETURN_FREE_AFTER_MS),
        messages: [{ address: '/n_free', args: [7000] }],
      },
    ])
    // GVerb's room is fixed per node: a size change rebuilds it the same way —
    // but at most once per fade: the next size waits for the fade, then builds.
    port.sent.length = 0
    nodes.setReverb({ size: 0.9 })
    expect(port.sent).toEqual([])
    vi.advanceTimersByTime(RETURN_FREE_AFTER_MS)
    expect(port.sent[0]).toEqual(
      expect.objectContaining({
        op: '/s_new',
        def: 'usyn-return-gverb',
        params: expect.objectContaining({ size: 0.9 }),
      }),
    )
    // FreeVerb's isn't: a size change is a knob.
    nodes.setReverb({ type: 'freeverb' })
    port.sent.length = 0
    nodes.setReverb({ size: 0.3 })
    expect(port.sent).toEqual([{ op: '/n_set', node: 7006, params: { size: 0.3 } }])
  })

  it('with SC off it keeps the state; between a CmdPeriod and the rebuilt tree it only updates it', () => {
    const { nodes } = returns(null)
    nodes.setDelay({ feedback: 0.7 })
    expect(nodes.state().delay.feedback).toBe(0.7)
    const live = returns()
    live.nodes.spawnAll()
    live.nodes.treeGone()
    live.port.sent.length = 0
    live.nodes.setReverb({ type: 'gverb' })
    live.nodes.setTempo(90)
    expect(live.port.sent).toEqual([])
    live.nodes.spawnAll()
    expect(live.port.sent.map((s) => (s.op === '/s_new' ? s.def : s.op))).toEqual([
      'usyn-return-gverb',
      '/n_set',
      'usyn-return-delay',
      '/n_set',
      'usyn-return-drive',
      '/n_set',
      'usyn-return-duck',
    ])
    const delay = live.port.sent[2]
    expect(delay.op === '/s_new' && delay.params.delayTime).toBeCloseTo(60 / 90 / 2)
  })

  it('duck (#187): a knob like the others; without a detector def the reverb is spawned with no duck and no detector', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    expect(nodes.setReverb({ duck: 0.8 }).duck).toBe(0.8)
    expect(port.sent).toEqual([{ op: '/n_set', node: 7000, params: { duck: 0.8 } }])
    const off = new FakePort()
    off.synthDefFailures = [{ def: 'usyn-return-duck', error: 'boom' }]
    const bare = returns(off)
    bare.nodes.setReverb({ duck: 0.8 })
    off.sent.length = 0
    bare.nodes.spawnAll()
    const spawned = off.sent.flatMap((s) => (s.op === '/s_new' ? [s] : []))
    expect(spawned.map((s) => s.def)).toEqual([
      'usyn-return-freeverb',
      'usyn-return-delay',
      'usyn-return-drive',
    ])
    expect(spawned[0]?.params.duck).toBe(0)
    expect(spawned[0]?.params.duckBus).toBeUndefined()
    // A knob move on that tree sends nothing: the node keeps its 0 (its bus input reads no detector).
    off.sent.length = 0
    bare.nodes.setReverb({ duck: 0.5 })
    expect(off.sent).toEqual([])
    // The state keeps the knob: the next tree with a detector ducks by it.
    expect(bare.nodes.state().reverb.duck).toBe(0.5)
  })

  it('the drive return (#189): its knobs are /n_sets of what moved; a bad patch changes nothing', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    expect(nodes.setDrive({ driveDb: 30 })).toEqual({ driveDb: 30, levelDb: 0 })
    nodes.setDrive({ driveDb: 30, levelDb: -6 })
    expect(port.sent).toEqual([
      { op: '/n_set', node: 7002, params: { driveDb: 30 } },
      { op: '/n_set', node: 7002, params: { levelDb: -6 } },
    ])
    expect(() => nodes.setDrive({ driveDb: 99 })).toThrow()
    expect(nodes.state().drive).toEqual({ driveDb: 30, levelDb: -6 })
  })

  it('retireAll fades the returns out and frees them after the fade; the detector at once', () => {
    const { nodes, port } = returns()
    nodes.spawnAll()
    port.sent.length = 0
    nodes.retireAll()
    expect(port.sent).toEqual([
      { op: '/n_set', node: 7000, params: { on: 0 } },
      { op: '/n_set', node: 7001, params: { on: 0 } },
      { op: '/n_set', node: 7002, params: { on: 0 } },
      {
        op: 'bundle',
        timetag: ntpTimetag(NOW + RETURN_FREE_AFTER_MS),
        messages: [
          { address: '/n_free', args: [7000] },
          { address: '/n_free', args: [7001] },
          { address: '/n_free', args: [7002] },
        ],
      },
      // The detector makes no sound: freed at once.
      { op: 'bundle', timetag: 1n, messages: [{ address: '/n_free', args: [7003] }] },
    ])
  })

  it('refuses a bad patch or a reverb whose def failed to install, changing nothing', () => {
    const { nodes, port } = returns()
    port.synthDefFailures = [{ def: 'usyn-return-gverb', error: 'boom' }]
    expect(() => nodes.setReverb({ type: 'gverb' })).toThrow(/unavailable: boom/)
    expect(() => nodes.setDelay({ feedback: 1 })).toThrow()
    expect(nodes.state()).toEqual(DEFAULT_RETURNS)
    expect(port.sent).toEqual([])
  })
})
