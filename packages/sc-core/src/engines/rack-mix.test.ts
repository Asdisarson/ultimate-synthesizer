import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OscMessage } from '../osc/types.js'
import {
  BufnumAllocator,
  createEffectNodeIdAllocator,
  MonotonicAllocator,
} from '../server/allocators.js'
import { createSessionBuses, stripNodeId } from '../server/layout.js'
import type { BufferInfo } from '../server/sc-server.js'
import type { RecordingResult, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import { defaultMixState } from './mix/mix-state.js'
import { DEFAULT_MODULATION } from './mix/modulation.js'
import { DEFAULT_RETURNS } from './mix/returns.js'
import { DEFAULT_STRIP } from './mix/strip.js'
import { EngineRack, type EngineRackOptions, type RackPort } from './rack.js'
import { EngineStore } from './store.js'
import type { SynthDefFailure } from './synthdefs.js'

/**
 * The mix and the modulation as one request each (#95): `rack.mix` and
 * `rack.mod` over the holders, checked whole; the master section kept by the
 * rack and handed to every session it attaches to.
 */
class FakePort extends TypedEmitter<ScSessionEvents> implements RackPort {
  state: SessionState = 'ready'
  readonly synthDefFailures: SynthDefFailure[] = []
  readonly bufnums = new BufnumAllocator()
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = createEffectNodeIdAllocator()
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }
  masterNodeId: number | null = 1000
  /** `/n_set`s to strip nodes (#88), by node. */
  readonly stripSets: { nodeId: number; params: Record<string, number> }[] = []
  /** The master section patches the rack sent, in order. */
  readonly masterSections: MasterPatch[] = []
  /** Every `/n_set`, in order. */
  readonly sets: { nodeId: number; params: Record<string, number> }[] = []
  readonly audioDir = '/nonexistent/usyn-audio'
  readonly resourceDir: string | null = null

  sNew(): void {}

  nSet(nodeId: number, params: Record<string, number>): void {
    this.sets.push({ nodeId, params: { ...params } })
    if (nodeId >= stripNodeId('subtractive') && nodeId <= stripNodeId('physical')) {
      this.stripSets.push({ nodeId, params: { ...params } })
    }
  }

  nFree(): void {}

  sendBundle(): number {
    return 1
  }

  setMasterSection(patch: MasterPatch): MasterSection {
    this.masterSections.push({ ...patch })
    return { ...DEFAULT_MASTER_SECTION, ...patch }
  }

  record(): Promise<RecordingResult> {
    return Promise.reject(new Error('no recorder in this fake'))
  }

  async bufferCommand(_msg: OscMessage): Promise<void> {}

  async bufferInfo(bufnum: number): Promise<BufferInfo> {
    return { bufnum, frames: 0, channels: 0, sampleRate: 0 }
  }

  async bufferGetn(): Promise<Float32Array> {
    return new Float32Array()
  }
}

let racks: EngineRack[]

beforeEach(() => {
  racks = []
})

afterEach(() => {
  for (const rack of racks) rack.dispose()
})

function makeRack(opts: EngineRackOptions = {}): EngineRack {
  const rack = new EngineRack({ nodeIds: new MonotonicAllocator(1000, 9999), ...opts })
  racks.push(rack)
  return rack
}

const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const
const FM_PAN = { kind: 'strip', engine: 'fm', control: 'pan' } as const

describe('EngineRack.mix (#95)', () => {
  it('get answers the default mix with no tree, the same the state carries', () => {
    const rack = makeRack()
    expect(rack.mix({ action: 'get' })).toEqual(defaultMixState())
    expect(rack.mixState()).toEqual(rack.mix({ action: 'get' }))
    expect(rack.snapshot().master).toEqual(DEFAULT_MASTER_SECTION)
  })

  it('set moves strips, insert slots, the returns and the master section in one request, through the holders', () => {
    const rack = makeRack()
    const port = new FakePort()
    rack.attach(port)
    port.stripSets.length = 0
    const after = rack.mix({
      action: 'set',
      strips: { fm: { levelDb: -6, mute: true }, physical: { sendReverb: 0.4 } },
      inserts: {
        fm: [
          { slot: 0, type: 'chorus', params: { rateHz: 0.3 } },
          { slot: 2, type: 'drive' },
          { slot: 2, bypass: true },
        ],
      },
      returns: { reverb: { type: 'gverb', size: 0.8 }, delay: { division: '1/4', pingPong: true } },
      master: { highDb: -3, compRatio: 2 },
    })
    expect(after.strips.fm).toEqual({ ...DEFAULT_STRIP, levelDb: -6, mute: true })
    expect(after.strips.physical).toEqual({ ...DEFAULT_STRIP, sendReverb: 0.4 })
    expect(after.inserts.fm.map((slot) => slot?.type ?? null)).toEqual([
      'chorus',
      null,
      'drive',
      null,
    ])
    expect(after.inserts.fm[0]?.params.rateHz).toBe(0.3)
    expect(after.inserts.fm[2]?.bypass).toBe(true)
    expect(after.returns.reverb).toEqual({ ...DEFAULT_RETURNS.reverb, type: 'gverb', size: 0.8 })
    expect(after.returns.delay).toEqual({
      ...DEFAULT_RETURNS.delay,
      division: '1/4',
      pingPong: true,
    })
    expect(after.master).toEqual({ ...DEFAULT_MASTER_SECTION, highDb: -3, compRatio: 2 })
    // The holders did it: the strip nodes and the session heard.
    expect(port.stripSets.some((set) => set.nodeId === stripNodeId('fm'))).toBe(true)
    expect(port.masterSections.at(-1)).toEqual({ highDb: -3, compRatio: 2 })
    expect(rack.snapshot().inserts.fm[0]?.type).toBe('chorus')
    expect(rack.snapshot().master.highDb).toBe(-3)
  })

  it('moves an insert after the slot changes: a set can put an effect in and place it', () => {
    const rack = makeRack()
    rack.setInsert('fm', 0, { type: 'drive' })
    rack.setInsert('fm', 1, { type: 'eq' })
    const after = rack.mix({
      action: 'set',
      inserts: { fm: [{ slot: 2, type: 'gate' }] },
      moves: { fm: [{ from: 2, to: 0 }] },
    })
    expect(after.inserts.fm.map((slot) => slot?.type ?? null)).toEqual([
      'gate',
      'drive',
      'eq',
      null,
    ])
    expect(rack.snapshot().inserts.fm[0]?.type).toBe('gate')
  })

  it('clears a slot, and a clear of an empty slot is nothing', () => {
    const rack = makeRack()
    rack.setInsert('fm', 1, { type: 'gate' })
    const after = rack.mix({
      action: 'set',
      inserts: {
        fm: [
          { slot: 1, clear: true },
          { slot: 3, clear: true },
        ],
      },
    })
    expect(after.inserts.fm).toEqual([null, null, null, null])
  })

  it.each([
    [
      'a param the insert type lacks',
      { inserts: { fm: [{ slot: 0, type: 'drive', params: { rateHz: 1 } }] } },
    ],
    [
      'a param out of its range',
      { inserts: { fm: [{ slot: 0, type: 'drive', params: { driveDb: 99 } }] } },
    ],
    ['params for an empty slot', { inserts: { fm: [{ slot: 1, params: { driveDb: 6 } }] } }],
    ['a strip level past +6 dB', { strips: { fm: { levelDb: 7 } } }],
    ['a master ratio under 1', { master: { compRatio: 0.5 } }],
    ['an unknown part', { volume: -6 }],
  ])('a set with %s is refused whole: the strip beside it never moves', (_what, fields) => {
    const rack = makeRack()
    rack.setInsert('fm', 0, { type: 'drive' })
    expect(() =>
      rack.mix({ action: 'set', strips: { physical: { levelDb: -12 } }, ...fields }),
    ).toThrow()
    expect(rack.strips().physical).toEqual(DEFAULT_STRIP)
    expect(rack.inserts().fm[0]).toMatchObject({ type: 'drive', params: { driveDb: 12 } })
  })

  it('a slot change later in the list sees the one before it: a type, then its params', () => {
    const rack = makeRack()
    const after = rack.mix({
      action: 'set',
      inserts: {
        fm: [
          { slot: 0, type: 'drive' },
          { slot: 0, params: { driveDb: 20 } },
        ],
      },
    })
    expect(after.inserts.fm[0]).toMatchObject({ type: 'drive', params: { driveDb: 20 } })
  })

  it('refuses a malformed request before anything changes', () => {
    const rack = makeRack()
    expect(() => rack.mix({ action: 'set', strips: { fm: { gain: 1 } } })).toThrow()
    expect(() => rack.mix({ action: 'reset' })).toThrow()
    expect(() => rack.mix(null)).toThrow()
    expect(rack.mix({ action: 'get' })).toEqual(defaultMixState())
  })
})

describe('EngineRack.mix delta listen (#174)', () => {
  const FM0 = { engine: 'fm', slot: 0 } as const

  function live() {
    const rack = makeRack()
    const port = new FakePort()
    rack.attach(port)
    rack.setInsert('fm', 0, { type: 'drive' })
    rack.setInsert('fm', 1, { type: 'eq' })
    port.sets.length = 0
    return { rack, port }
  }

  const deltaSets = (port: FakePort) => port.sets.filter((set) => 'delta' in set.params)

  it('is off in the default mix; a set turns it on for one insert, and the node hears it', () => {
    const { rack, port } = live()
    expect(rack.mixState().delta).toBeNull()
    const after = rack.mix({ action: 'set', delta: FM0 })
    expect(after.delta).toEqual(FM0)
    expect(deltaSets(port)).toEqual([{ nodeId: expect.any(Number), params: { delta: 1 } }])
    const second = rack.mix({ action: 'set', delta: { engine: 'fm', slot: 1 } })
    expect(second.delta).toEqual({ engine: 'fm', slot: 1 })
    expect(deltaSets(port).map((set) => set.params.delta)).toEqual([1, 0, 1])
    expect(rack.mix({ action: 'set', delta: null }).delta).toBeNull()
  })

  it('applies after the slot changes and moves: one set can put an insert in, place it and listen to it', () => {
    const { rack } = live()
    const after = rack.mix({
      action: 'set',
      inserts: { fm: [{ slot: 3, type: 'gate' }] },
      moves: { fm: [{ from: 3, to: 2 }] },
      delta: { engine: 'fm', slot: 2 },
    })
    expect(after.inserts.fm[2]?.type).toBe('gate')
    expect(after.delta).toEqual({ engine: 'fm', slot: 2 })
  })

  it('a bypass in the same set as the delta leaves it on: that delta is silence', () => {
    const { rack } = live()
    const after = rack.mix({
      action: 'set',
      inserts: { fm: [{ slot: 0, bypass: true }] },
      delta: FM0,
    })
    expect(after.delta).toEqual(FM0)
    // A bypass on its own ends it.
    rack.mix({ action: 'set', inserts: { fm: [{ slot: 0, bypass: false }] } })
    expect(rack.mixState().delta).toBeNull()
  })

  it.each([
    ['an empty slot', { delta: { engine: 'fm', slot: 3 } }],
    ['a slot the same set empties', { inserts: { fm: [{ slot: 0, clear: true }] }, delta: FM0 }],
    ['a slot a move in the same set empties', { moves: { fm: [{ from: 2, to: 0 }] }, delta: FM0 }],
    ['a slot past the last', { delta: { engine: 'fm', slot: 4 } }],
  ])('a delta on %s is refused whole: the strip beside it never moves', (_what, fields) => {
    const { rack } = live()
    expect(() =>
      rack.mix({ action: 'set', strips: { physical: { levelDb: -12 } }, ...fields }),
    ).toThrow()
    expect(rack.strips().physical).toEqual(DEFAULT_STRIP)
    expect(rack.inserts().fm[0]?.type).toBe('drive')
    expect(rack.mixState().delta).toBeNull()
  })

  it('needs SuperCollider: with no tree the whole set is refused', () => {
    const rack = makeRack()
    rack.setInsert('fm', 0, { type: 'drive' })
    expect(() =>
      rack.mix({ action: 'set', strips: { physical: { levelDb: -12 } }, delta: FM0 }),
    ).toThrow(/SuperCollider/)
    expect(rack.strips().physical).toEqual(DEFAULT_STRIP)
    expect(rack.mix({ action: 'set', delta: null }).delta).toBeNull()
  })

  it('ends when its insert is cleared, replaced or moved, or the rack leaves the tree', () => {
    const { rack } = live()
    const ends: [string, () => void][] = [
      ['cleared', () => rack.clearInsert('fm', 0)],
      ['replaced', () => rack.setInsert('fm', 0, { type: 'tape' })],
      ['moved', () => rack.moveInsert('fm', 1, 0)],
      ['detached', () => rack.detach()],
    ]
    for (const [what, end] of ends) {
      if (!rack.inserts().fm[0]) rack.setInsert('fm', 0, { type: 'drive' })
      rack.mix({ action: 'set', delta: FM0 })
      expect(rack.mixState().delta, what).toEqual(FM0)
      end()
      expect(rack.mixState().delta, what).toBeNull()
    }
  })

  it('ends when SuperCollider stops under an attached rack: never reported on with SC off', () => {
    const { rack, port } = live()
    rack.mix({ action: 'set', delta: FM0 })
    port.state = 'crashed'
    port.emit('state', 'crashed')
    expect(rack.mixState().delta).toBeNull()
  })

  it('a preset load ends it on its engine', async () => {
    const { rack } = live()
    rack.mix({ action: 'set', delta: FM0 })
    await rack.execute({ op: 'presets', action: 'init', engine: 'fm' })
    expect(rack.mixState().delta).toBeNull()
  })

  it('is never stored and never marks the preset dirty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-rack-delta-'))
    try {
      const store = await EngineStore.open(dir, { debounceMs: 60_000, onError: () => {} })
      const rack = makeRack({ store })
      const port = new FakePort()
      rack.attach(port)
      rack.setInsert('fm', 0, { type: 'drive' })
      await rack.execute({ op: 'presets', action: 'save', engine: 'fm', name: 'Driven' })
      const before = JSON.stringify(store.effects('fm'))
      rack.mix({ action: 'set', delta: FM0 })
      expect(rack.snapshot().presets.fm.dirty).toBe(false)
      expect(JSON.stringify(store.effects('fm'))).toBe(before)
      expect(JSON.stringify(store.mix())).not.toContain('delta')
      rack.dispose()
      await store.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('EngineRack.modulate (#95)', () => {
  it('get answers the default modulation', () => {
    const rack = makeRack()
    expect(rack.modulate({ action: 'get' })).toEqual(DEFAULT_MODULATION)
  })

  it('set changes LFOs and macros by index, the follower, and assigns', () => {
    const rack = makeRack()
    const after = rack.modulate({
      action: 'set',
      lfos: [
        { index: 0, shape: 'square', sync: '1/2' },
        { index: 3, rateHz: 0.2 },
      ],
      follower: { engine: 'fm', attackMs: 5 },
      macros: [
        { index: 0, value: 0.5 },
        { index: 7, value: 1 },
      ],
      assign: [
        { source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 },
        { source: { kind: 'macro', index: 0 }, target: FM_PAN, depth: -1 },
      ],
    })
    expect(after.lfos[0]).toEqual({ shape: 'square', rateHz: 1, sync: '1/2' })
    expect(after.lfos[3]).toEqual({ shape: 'sine', rateHz: 0.2, sync: null })
    expect(after.follower).toEqual({ engine: 'fm', attackMs: 5, releaseMs: 100 })
    expect(after.macros).toEqual([0.5, 0, 0, 0, 0, 0, 0, 1])
    expect(after.assignments.map((a) => a.target)).toEqual([CUTOFF, FM_PAN])
    expect(rack.modulation()).toEqual(after)
  })

  it('unassigns by id or by target, before the additions, so one set moves an assignment', () => {
    const rack = makeRack()
    const first = rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
    rack.assign({ source: { kind: 'follower' }, target: FM_PAN, depth: 0.2 })
    const after = rack.modulate({
      action: 'set',
      unassign: [first.id, FM_PAN],
      assign: [{ source: { kind: 'lfo', index: 1 }, target: CUTOFF, depth: -0.3 }],
    })
    expect(after.assignments).toHaveLength(1)
    expect(after.assignments[0]).toMatchObject({
      source: { kind: 'lfo', index: 1 },
      target: CUTOFF,
      depth: -0.3,
    })
    expect(after.assignments[0]?.id).not.toBe(first.id)
  })

  it.each([
    ['an id with no assignment', { unassign: ['a999'] }],
    ['a target with no assignment', { unassign: [FM_PAN] }],
    [
      'a param that can’t be modulated',
      {
        assign: [
          {
            source: { kind: 'lfo', index: 0 },
            target: { kind: 'param', engine: 'subtractive', param: 'unison' }, // an int pick: not continuous
            depth: 1,
          },
        ],
      },
    ],
    [
      'an insert param of an empty slot',
      {
        assign: [
          {
            source: { kind: 'lfo', index: 0 },
            target: { kind: 'insert', engine: 'fm', slot: 0, param: 'driveDb' },
            depth: 1,
          },
        ],
      },
    ],
    ['an LFO past 3', { lfos: [{ index: 4, shape: 'sine' }] }],
    ['an unknown part', { pitch: 1 }],
  ])('a set with %s is refused whole: the macro beside it never moves', (_what, fields) => {
    const rack = makeRack()
    expect(() =>
      rack.modulate({ action: 'set', macros: [{ index: 1, value: 0.9 }], ...fields }),
    ).toThrow()
    expect(rack.modulation()).toEqual(DEFAULT_MODULATION)
  })

  it('the same removal twice is one removal', () => {
    const rack = makeRack()
    const a = rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
    expect(rack.modulate({ action: 'set', unassign: [a.id, CUTOFF] }).assignments).toEqual([])
  })
})

describe('EngineRack master section (#89, #95)', () => {
  it('hands every session it attaches to the whole section, and each change after', () => {
    const rack = makeRack()
    expect(rack.setMasterSection({ highDb: -6 })).toEqual({ ...DEFAULT_MASTER_SECTION, highDb: -6 })
    const first = new FakePort()
    rack.attach(first)
    expect(first.masterSections).toEqual([{ ...DEFAULT_MASTER_SECTION, highDb: -6 }])
    rack.setMasterSection({ compRatio: 4 })
    expect(first.masterSections.at(-1)).toEqual({ compRatio: 4 })
    const second = new FakePort()
    rack.attach(second)
    expect(second.masterSections).toEqual([{ ...DEFAULT_MASTER_SECTION, highDb: -6, compRatio: 4 }])
    expect(() => rack.setMasterSection({ compRatio: 0 })).toThrow()
    expect(rack.masterSection().compRatio).toBe(4)
    expect(rack.snapshot().master).toEqual(rack.masterSection())
  })

  it('starts from the stored section and writes every change back, without a tree', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-rack-master-'))
    try {
      const opts = { debounceMs: 60_000, onError: () => {} }
      const first = await EngineStore.open(dir, opts)
      const rack = makeRack({ store: first })
      rack.setMasterSection({ highDb: -6, compRatio: 4 })
      rack.mix({ action: 'set', master: { lowDb: 3 } })
      rack.dispose()
      await first.dispose()

      const second = await EngineStore.open(dir, opts)
      const reopened = makeRack({ store: second })
      expect(reopened.masterSection()).toEqual({
        ...DEFAULT_MASTER_SECTION,
        highDb: -6,
        compRatio: 4,
        lowDb: 3,
      })
      expect(second.mix().master).toEqual(reopened.masterSection())
      await second.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
