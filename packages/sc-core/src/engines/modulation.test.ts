import { describe, expect, it } from 'vitest'
import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { MonotonicAllocator } from '../server/allocators.js'
import {
  createSessionBuses,
  engineGroupId,
  MODULATION_GROUP,
  stripNodeId,
} from '../server/layout.js'
import { ENGINE_IDS, type EngineId, getEngine } from './catalog.js'
import type { InsertType } from './mix/inserts.js'
import { DEFAULT_MODULATION, type ModTarget } from './mix/modulation.js'
import { type ModPort, Modulation } from './modulation.js'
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
  | { op: '/n_free'; node: number }
  | { op: 'bundle'; timetag: bigint; messages: readonly OscMessage[] }

class FakePort implements ModPort {
  readonly sent: Sent[] = []
  synthDefFailures: readonly SynthDefFailure[] = []
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = new MonotonicAllocator(9000, 9999)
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
  nFree(node: number) {
    this.sent.push({ op: '/n_free', node })
  }
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    this.sent.push({ op: 'bundle', timetag, messages })
    return 1
  }
  spawns() {
    return this.sent.flatMap((s) => (s.op === '/s_new' ? [s] : []))
  }
  maps(): OscMessage[] {
    return this.sent.flatMap((s) =>
      s.op === 'bundle' ? s.messages.filter((m) => m.address === '/n_map') : [],
    )
  }
}

const BUSES = createSessionBuses(2).engineBuses
const bases: Record<string, number> = {}
/** The insert in fm's slot 1, the one filled slot these tests have. */
let fmSlot1: InsertType = 'drive'

function modulation(port: FakePort | null = new FakePort(), bpm = 120) {
  const mod = new Modulation({
    port: () => port,
    bus: (engine: EngineId) => BUSES[ENGINE_IDS.indexOf(engine)] as number,
    insertNode: (engine, slot) => (engine === 'fm' && slot === 1 ? 5555 : null),
    insertType: (engine, slot) => (engine === 'fm' && slot === 1 ? fmSlot1 : null),
    paramRange: (engine, param) => {
      const spec = getEngine(engine).params.find((p) => p.id === param)
      return spec && spec.kind === 'continuous' ? [spec.min, spec.max] : null
    },
    baseOf: (target: ModTarget) => bases[JSON.stringify(target)] ?? 0.25,
    bpm: () => bpm,
  })
  return { mod, port: port as FakePort }
}

const CONTROL_START = createSessionBuses(2).control.start

describe('Modulation nodes (#92)', () => {
  it('spawns four LFOs, the follower after its strip, and eight macros, each on its own control bus', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    const spawns = port.spawns()
    expect(spawns.map((s) => s.def)).toEqual([
      ...Array(4).fill('usyn-lfo'),
      'usyn-follower',
      ...Array(8).fill('usyn-macro'),
    ])
    expect(new Set(spawns.map((s) => s.params.bus)).size).toBe(13)
    expect(Math.min(...spawns.map((s) => s.params.bus as number))).toBe(CONTROL_START)
    for (const s of spawns) {
      if (s.def === 'usyn-follower') {
        expect(s.action).toBe(3)
        expect(s.target).toBe(stripNodeId('subtractive'))
        expect(s.params.in).toBe(BUSES[0])
      } else {
        expect(s.target).toBe(MODULATION_GROUP)
      }
    }
    expect(mod.state()).toEqual(DEFAULT_MODULATION)
  })

  it('an assignment onto a strip control spawns an assign node and maps the strip to its bus', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    port.sent.length = 0
    const a = mod.assign({
      source: { kind: 'lfo', index: 1 },
      target: { kind: 'strip', engine: 'fm', control: 'pan' },
      depth: 0.5,
    })
    expect(a.id).toBe('a1')
    const [spawn] = port.spawns()
    expect(spawn).toMatchObject({
      def: 'usyn-assign',
      target: MODULATION_GROUP,
      params: { base: 0.25, depth: 0.5, lo: -1, hi: 1 },
    })
    expect(spawn?.params.src).toBe(CONTROL_START + 1) // LFO 1's bus
    expect(port.maps()).toEqual([
      { address: '/n_map', args: [stripNodeId('fm'), 'pan', spawn?.params.bus] },
    ])
    expect(mod.isMapped({ kind: 'strip', engine: 'fm', control: 'pan' })).toBe(true)
    expect(mod.mappedStripControls('fm')).toEqual(new Set(['pan']))
  })

  it('an assignment onto an engine param maps each new voice (voiceMaps) and shields the retune', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    mod.assign({
      source: { kind: 'macro', index: 2 },
      target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      depth: 1,
    })
    expect(port.maps()).toEqual([]) // nothing to map yet: voices map as they spawn
    const [map] = mod.voiceMaps('subtractive')
    expect(map?.param).toBe('cutoff')
    expect(map?.bus).toBeGreaterThanOrEqual(CONTROL_START)
    expect(mod.mappedParams('subtractive')).toEqual(new Set(['cutoff']))
    expect(mod.voiceMaps('fm')).toEqual([])
  })

  it('refuses a param that is not continuous or not known, changing nothing', () => {
    const { mod } = modulation()
    mod.spawnAll()
    expect(() =>
      mod.assign({
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'subtractive', param: 'nope' },
        depth: 1,
      }),
    ).toThrow(/can't be modulated/)
    expect(() =>
      mod.assign({
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'insert', engine: 'fm', slot: 0, param: 'driveDb' },
        depth: 1,
      }),
    ).toThrow(/no insert param/)
    expect(mod.state().assignments).toEqual([])
  })

  it('refuses an insert’s pick (the waveshaper’s curve), but takes its knobs (#140)', () => {
    fmSlot1 = 'shaper'
    try {
      const { mod } = modulation()
      mod.spawnAll()
      const onto = (param: string) =>
        ({
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'insert', engine: 'fm', slot: 1, param },
          depth: 1,
        }) as const
      expect(() => mod.assertAssignable(onto('curve'))).toThrow(/pick/)
      expect(() => mod.assign(onto('curve'))).toThrow(/pick/)
      expect(mod.state().assignments).toEqual([])
      mod.assign(onto('bias'))
      expect(mod.state().assignments).toHaveLength(1)
    } finally {
      fmSlot1 = 'drive'
    }
  })

  it('refuses the resonator’s ratio sets, a pick, but takes its root (#175)', () => {
    fmSlot1 = 'resonator'
    try {
      const { mod } = modulation()
      mod.spawnAll()
      const onto = (param: string) =>
        ({
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'insert', engine: 'fm', slot: 1, param },
          depth: 1,
        }) as const
      expect(() => mod.assertAssignable(onto('ratios'))).toThrow(/pick/)
      expect(() => mod.assign(onto('ratios'))).toThrow(/pick/)
      expect(mod.state().assignments).toEqual([])
      mod.assign(onto('rootHz'))
      expect(mod.state().assignments).toHaveLength(1)
    } finally {
      fmSlot1 = 'drive'
    }
  })

  it('a second assignment on the same target replaces the first, on the same bus, never unmapping it', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    const first = mod.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      depth: 0.2,
    })
    const [{ bus }] = mod.voiceMaps('subtractive')
    port.sent.length = 0
    const second = mod.assign({
      source: { kind: 'follower' },
      target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      depth: -0.3,
    })
    expect(mod.state().assignments.map((a) => a.id)).toEqual([second.id])
    expect(first.id).not.toBe(second.id)
    // The new node writes the bus the sounding voices already read; no group /n_set unmapped them.
    expect(port.spawns()[0]?.params.bus).toBe(bus)
    expect(mod.voiceMaps('subtractive')).toEqual([{ param: 'cutoff', bus }])
    expect(
      port.sent.some((s) => s.op === '/n_set' && s.node === engineGroupId('subtractive')),
    ).toBe(false)
    expect(port.sent.some((s) => s.op === '/n_free')).toBe(true)
  })

  it('a knob on a mapped target moves the assignment’s base; unassigning unmaps it and puts the knob back', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    const a = mod.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'strip', engine: 'fm', control: 'sendDelay' },
      depth: 1,
    })
    const node = port.spawns().at(-1)?.node as number
    port.sent.length = 0
    mod.baseChanged({ kind: 'strip', engine: 'fm', control: 'sendDelay' }, 0.7)
    expect(port.sent).toEqual([{ op: '/n_set', node, params: { base: 0.7 } }])
    port.sent.length = 0
    mod.unassign(a.id)
    expect(port.maps()).toEqual([{ address: '/n_map', args: [stripNodeId('fm'), 'sendDelay', -1] }])
    expect(port.sent).toContainEqual({
      op: '/n_set',
      node: stripNodeId('fm'),
      params: { sendDelay: 0.25 },
    })
    expect(port.sent).toContainEqual({ op: '/n_free', node })
    expect(mod.isMapped({ kind: 'strip', engine: 'fm', control: 'sendDelay' })).toBe(false)
  })

  it('an insert target maps the insert node, and again when the insert is rebuilt', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    port.sent.length = 0
    mod.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'insert', engine: 'fm', slot: 1, param: 'driveDb' },
      depth: 0.5,
    })
    const bus = port.spawns()[0]?.params.bus
    expect(port.maps()).toEqual([{ address: '/n_map', args: [5555, 'driveDb', bus] }])
    port.sent.length = 0
    mod.insertSpawned('fm', 1, 6666)
    expect(port.maps()).toEqual([{ address: '/n_map', args: [6666, 'driveDb', bus] }])
    expect(mod.mappedInsertParams('fm', 1)).toEqual(new Set(['driveDb']))
  })

  it('an LFO set free before the beat it was waiting for is not restarted', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    mod.setLfo(1, { sync: '1/4' }) // waits for the next beat
    mod.setLfo(1, { sync: null })
    port.sent.length = 0
    mod.beat(123_000)
    expect(port.sent).toEqual([])
  })

  it('a shape is sent as its place in LFO_SHAPES: the wander shapes are 5, 6 and 7 (#140)', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    const lfo0 = port.spawns()[0]?.node as number
    for (const [shape, index] of [
      ['random', 4],
      ['smooth', 5],
      ['drift', 6],
      ['lorenz', 7],
    ] as const) {
      port.sent.length = 0
      mod.setLfo(0, { shape })
      expect(port.sent).toEqual([{ op: '/n_set', node: lfo0, params: { shape: index, rateHz: 1 } }])
    }
  })

  it('LFO, follower and macro changes reach their nodes; a synced LFO follows the tempo and restarts on the beat', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    const lfo2 = port.spawns()[2]?.node as number
    const follower = port.spawns()[4]?.node as number
    const macro7 = port.spawns()[12]?.node as number
    port.sent.length = 0
    mod.setLfo(2, { shape: 'square', sync: '1/4' })
    expect(port.sent).toEqual([{ op: '/n_set', node: lfo2, params: { shape: 3, rateHz: 2 } }])
    port.sent.length = 0
    mod.setTempo(60)
    expect(port.sent).toEqual([{ op: '/n_set', node: lfo2, params: { rateHz: 1 } }])
    port.sent.length = 0
    mod.beat(123_000)
    expect(port.sent).toEqual([
      {
        op: 'bundle',
        timetag: ntpTimetag(123_000),
        messages: [{ address: '/n_set', args: [lfo2, 'reset', 1] }],
      },
    ])
    mod.beat(123_500)
    expect(port.sent).toHaveLength(1) // once per (re)start, not every beat
    mod.realign() // the clock's grid moved: the next beat restarts it
    mod.beat(124_000)
    expect(port.sent).toHaveLength(2)
    expect(port.sent[1]).toMatchObject({
      op: 'bundle',
      messages: [{ address: '/n_set', args: [lfo2, 'reset', 2] }],
    })
    port.sent.length = 0
    mod.setFollower({ attackMs: 5 })
    expect(port.sent).toEqual([
      { op: '/n_set', node: follower, params: { attackMs: 5, releaseMs: 100 } },
    ])
    port.sent.length = 0
    mod.setFollower({ engine: 'fm' })
    expect(port.sent[0]).toEqual({ op: '/n_free', node: follower })
    expect(port.spawns()[0]).toMatchObject({ def: 'usyn-follower', target: stripNodeId('fm') })
    port.sent.length = 0
    mod.setMacro(7, 0.4)
    expect(port.sent).toEqual([{ op: '/n_set', node: macro7, params: { value: 0.4 } }])
    expect(() => mod.setMacro(8, 0)).toThrow(RangeError)
    expect(() => mod.setLfo(0, { rateHz: 100 })).toThrow()
  })

  it('with SC off it keeps the state; a new tree gets every node, assignment and map back', () => {
    const { mod } = modulation(null)
    mod.setMacro(0, 0.9)
    const a = mod.assign({
      source: { kind: 'macro', index: 0 },
      target: { kind: 'strip', engine: 'fm', control: 'pan' },
      depth: 1,
    })
    expect(mod.state().assignments).toEqual([a])
    const live = modulation()
    live.mod.spawnAll()
    live.mod.setMacro(0, 0.9)
    live.mod.assign({
      source: { kind: 'macro', index: 0 },
      target: { kind: 'strip', engine: 'fm', control: 'pan' },
      depth: 1,
    })
    live.port.sent.length = 0
    live.mod.treeGone()
    live.mod.setMacro(1, 0.5)
    expect(live.port.sent).toEqual([])
    live.mod.spawnAll()
    expect(live.port.spawns().map((s) => s.def)).toEqual([
      ...Array(4).fill('usyn-lfo'),
      'usyn-follower',
      ...Array(8).fill('usyn-macro'),
      'usyn-assign',
    ])
    expect(live.port.spawns()[5]?.params.value).toBe(0.9)
    expect(live.port.maps()).toHaveLength(1)
  })

  it('freeAll frees every node at once and forgets them', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    mod.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'strip', engine: 'fm', control: 'pan' },
      depth: 1,
    })
    port.sent.length = 0
    mod.freeAll()
    const bundle = port.sent[0]
    expect(bundle?.op).toBe('bundle')
    expect(bundle?.op === 'bundle' && bundle.messages).toHaveLength(14)
    expect(mod.voiceMaps('fm')).toEqual([])
  })

  it('unassigning a param target unmaps its voices by a group /n_set of the knob value', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    bases[JSON.stringify({ kind: 'param', engine: 'subtractive', param: 'cutoff' })] = 2000
    const a = mod.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      depth: 1,
    })
    port.sent.length = 0
    mod.unassign(a.id)
    expect(port.sent[0]).toEqual({
      op: '/n_set',
      node: engineGroupId('subtractive'),
      params: { cutoff: 2000 },
    })
    expect(mod.voiceMaps('subtractive')).toEqual([])
  })

  it('an insert’s assignments follow a move, go with a clear, and drop when a rebuilt insert lacks the param', () => {
    const { mod, port } = modulation()
    mod.spawnAll()
    const a = mod.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'insert', engine: 'fm', slot: 1, param: 'driveDb' },
      depth: 0.5,
    })
    mod.insertsMoved('fm', 1, 3)
    expect(mod.state().assignments[0]?.target).toEqual({
      kind: 'insert',
      engine: 'fm',
      slot: 3,
      param: 'driveDb',
    })
    expect(mod.mappedInsertParams('fm', 3)).toEqual(new Set(['driveDb']))
    mod.insertsMoved('fm', 3, 1)
    // The rebuilt insert in slot 1 is still a drive: re-mapped with a fresh base.
    port.sent.length = 0
    mod.insertSpawned('fm', 1, 7777)
    expect(port.maps()).toEqual([
      { address: '/n_map', args: [7777, 'driveDb', expect.any(Number)] },
    ])
    // The rebuilt insert's range and knob are the assignment's again (a new type may differ).
    expect(port.sent[0]).toMatchObject({ op: '/n_set', params: { base: 0.25, lo: 0, hi: 36 } })
    mod.insertCleared('fm', 1)
    expect(mod.state().assignments).toEqual([])
    expect(mod.isMapped(a.target)).toBe(false)
  })
})
