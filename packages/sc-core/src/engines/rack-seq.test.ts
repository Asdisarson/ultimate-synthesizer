import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OscMessage } from '../osc/types.js'
import { type ClockTimers, PerformanceClock } from '../perform/clock.js'
import {
  BufnumAllocator,
  createEffectNodeIdAllocator,
  MonotonicAllocator,
} from '../server/allocators.js'
import { createSessionBuses } from '../server/layout.js'
import type { BufferInfo } from '../server/sc-server.js'
import type { RecordingResult, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { ENGINE_IDS } from './catalog.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import { emptyPattern } from './perform/pattern.js'
import { SEQ_APPLY_ORDER, type SeqParams } from './perform/seq-request.js'
import { EngineRack, type EngineRackOptions, type RackPort } from './rack.js'
import { EngineStore } from './store.js'
import type { SynthDefFailure } from './synthdefs.js'

/**
 * The sequencer request (#136) on the rack: `rack.seq` over the sequencer, the
 * recorder, the metronome and the store, checked whole, applied in
 * `SEQ_APPLY_ORDER`, answering the state and the position.
 */
class FakePort extends TypedEmitter<ScSessionEvents> implements RackPort {
  state: SessionState = 'ready'
  readonly synthDefFailures: SynthDefFailure[] = []
  readonly bufnums = new BufnumAllocator()
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = createEffectNodeIdAllocator()
  readonly audioDir = '/nonexistent/usyn-audio'
  readonly resourceDir: string | null = null
  masterNodeId: number | null = 1000
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }
  sNew(): void {}
  nSet(): void {}
  nFree(): void {}
  sendBundle(): number {
    return 1
  }
  setMasterSection(patch: MasterPatch): MasterSection {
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

const START = 1_700_000_000_000

/** The clock's and the sequencer's time, driven by hand. */
function handTime() {
  let now = START
  let id = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const api: ClockTimers = {
    setTimeout: (fn, ms) => {
      timers.set(++id, { at: now + Math.max(0, ms), fn })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
  }
  return {
    now: () => now,
    timers: api,
    advanceTo(to: number) {
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= to)
          .sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].fn()
      }
      now = to
    },
  }
}

let dir: string
let racks: EngineRack[]
let stores: EngineStore[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-rack-seq-'))
  racks = []
  stores = []
})

afterEach(async () => {
  for (const rack of racks) rack.dispose()
  for (const store of stores) await store.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

async function setup(opts: { live?: boolean } = {}) {
  const store = await EngineStore.open(dir, { debounceMs: 60_000, onError: () => {} })
  stores.push(store)
  const time = handTime()
  const clock = new PerformanceClock({ now: time.now, timers: time.timers })
  const rack = new EngineRack({
    nodeIds: new MonotonicAllocator(1000, 9999),
    store,
    clock,
    sequencer: { timers: time.timers },
  } satisfies EngineRackOptions)
  racks.push(rack)
  if (opts.live !== false) rack.attach(new FakePort())
  const events: string[] = []
  rack.on('seq', () => events.push('seq'))
  return { rack, store, time, events }
}

const note = (value: number, velocity = 100, gate = 0.5) => ({ note: value, velocity, gate })
const kick = (...indexes: number[]): SeqParams['steps'] =>
  indexes.map((index) => ({
    op: 'step' as const,
    engine: 'drum' as const,
    index,
    notes: [note(36, 110)],
  }))

describe('EngineRack.seq (#136): reading', () => {
  it('answers the state with no argument and changes nothing: no event, no store write', async () => {
    const { rack, store, events } = await setup()
    const state = await rack.seq({})
    expect(state).toMatchObject({
      playing: false,
      countingIn: false,
      current: 0,
      queued: null,
      chainPosition: null,
      following: true,
      recordArmed: false,
      kept: 0,
      sets: [],
      position: null,
    })
    expect(state.slots).toHaveLength(16)
    expect(state.slots[0]).toEqual({ empty: true, bars: 1 })
    expect(Object.keys(state.mutes).sort()).toEqual([...ENGINE_IDS].sort())
    expect(Object.values(state.mutes).every((muted) => !muted)).toBe(true)
    expect(state.chain).toEqual({ links: [], loop: true })
    expect(state.metronome).toEqual({ on: false, level: -12 })
    expect(state.pattern.tracks.drum.length).toBe(16)
    expect(events).toEqual([])
    expect(store.sequencer().patterns[0]?.tracks.drum.steps).toEqual([])
  })

  it('carries the live pattern in full and any slot’s on request, never both slots at once', async () => {
    const { rack } = await setup()
    await rack.seq({ steps: [{ op: 'step', slot: 3, engine: 'fm', index: 0, notes: [note(60)] }] })
    const live = await rack.seq({ pattern: 3 })
    expect(live.read?.slot).toBe(3)
    expect(live.read?.pattern.tracks.fm.steps[0]?.notes[0]?.note).toBe(60)
    expect(live.pattern.tracks.fm.steps).toEqual([])
    expect(live.slots[3]).toEqual({ empty: false, bars: 1 })
    expect((await rack.seq({})).read).toBeUndefined()
  })

  it('refuses a request the schema does not know', async () => {
    const { rack } = await setup()
    await expect(rack.seq({ steps: [] })).rejects.toThrow()
    await expect(rack.seq({ nope: 1 })).rejects.toThrow()
    await expect(rack.seq({ pattern: 16 })).rejects.toThrow()
  })
})

describe('EngineRack.seq (#136): writing steps', () => {
  it('sets a step on the live slot, then merges later fields over it, then clears it', async () => {
    const { rack, store } = await setup()
    await rack.seq({ steps: kick(0, 4, 8, 12) })
    let state = await rack.seq({})
    expect(state.pattern.tracks.drum.steps[4]?.notes[0]?.note).toBe(36)
    expect(state.slots[0]?.empty).toBe(false)
    await rack.seq({
      steps: [{ op: 'step', engine: 'drum', index: 4, probability: 0.5, locks: [] }],
    })
    state = await rack.seq({})
    expect(state.pattern.tracks.drum.steps[4]).toEqual({
      notes: [note(36, 110)],
      probability: 0.5,
      nudge: 0,
    })
    // The store has it too: the rack syncs the bank.
    expect(store.sequencer().patterns[0]?.tracks.drum.steps[4]?.probability).toBe(0.5)
    await rack.seq({ steps: [{ op: 'clearStep', engine: 'drum', index: 12 }] })
    state = await rack.seq({})
    // The last step cleared: the track's written steps end at the last one that holds something.
    expect(state.pattern.tracks.drum.steps).toHaveLength(9)
    await rack.seq({ steps: [{ op: 'clearStep', engine: 'drum', index: 63 }] })
    expect((await rack.seq({})).pattern.tracks.drum.steps).toHaveLength(9)
  })

  it('sets a track’s length and division, the pattern’s bars, and replaces or clears a whole pattern', async () => {
    const { rack } = await setup()
    await rack.seq({
      steps: [
        { op: 'track', engine: 'fm', length: 32, division: '1/8t' },
        { op: 'bars', bars: 4 },
        { op: 'step', slot: 2, engine: 'fm', index: 1, notes: [note(64)] },
      ],
    })
    let state = await rack.seq({})
    expect(state.pattern.tracks.fm).toMatchObject({ length: 32, division: '1/8t' })
    expect(state.slots[0]).toEqual({ empty: true, bars: 4 })
    const whole = (await rack.seq({ pattern: 2 })).read?.pattern
    expect(whole?.tracks.fm.steps[1]?.notes[0]?.note).toBe(64)
    await rack.seq({ steps: [{ op: 'pattern', slot: 5, pattern: whole as never }] })
    expect((await rack.seq({ pattern: 5 })).read?.pattern).toEqual(whole)
    await rack.seq({ steps: [{ op: 'clearPattern', slot: 5 }, { op: 'clearPattern' }] })
    state = await rack.seq({})
    expect(state.slots[0]).toEqual({ empty: true, bars: 1 })
    expect(state.pattern.tracks.fm).toMatchObject({ length: 16, division: '1/16' })
    expect(state.slots[5]).toEqual({ empty: true, bars: 1 })
  })

  it('plays the edits in order, so a step set and cleared in one request is gone', async () => {
    const { rack } = await setup()
    await rack.seq({
      steps: [
        ...(kick(0) ?? []),
        { op: 'clearStep', engine: 'drum', index: 0 },
        { op: 'step', engine: 'drum', index: 1, notes: [note(38)] },
      ],
    })
    const steps = (await rack.seq({})).pattern.tracks.drum.steps
    expect(steps[0]?.notes).toEqual([])
    expect(steps[1]?.notes[0]?.note).toBe(38)
  })
})

describe('EngineRack.seq (#136): checked whole, nothing moves on a bad part', () => {
  /** Everything a request could have moved, to compare before and after. */
  async function fingerprint(rack: EngineRack, store: EngineStore) {
    const state = await rack.seq({ pattern: 1 })
    return JSON.stringify({
      state: { ...state, position: null },
      stored: store.sequencer(),
      sets: await rack.patternSets(),
    })
  }

  const good: SeqParams = {
    steps: kick(0),
    chain: { links: [{ pattern: 1, repeats: 2 }] },
    mutes: { fm: true },
    metronome: { on: true },
    record: true,
  }

  it.each([
    [
      'a step lock on a param the engine lacks, second edit',
      {
        steps: [
          ...(kick(0) ?? []),
          { op: 'step', engine: 'fm', index: 0, locks: [{ param: 'cutoff', value: 1 }] },
        ],
      },
    ],
    [
      'a note-on param lock',
      {
        steps: [{ op: 'step', engine: 'fm', index: 0, locks: [{ param: 'algorithm', value: 1 }] }],
      },
    ],
    [
      'a lock out of range',
      { steps: [{ op: 'step', engine: 'fm', index: 0, locks: [{ param: 'index', value: 1e9 }] }] },
    ],
    ['a schema error in the last part', { transport: { play: true, stop: true } }],
    ['an unknown set to load', { set: { load: 'nothing here' } }],
    ['an unknown set to delete', { set: { delete: 'nothing here' } }],
    ['an empty set name to save', { set: { save: '   ' } }],
    ['a play with SC off', { transport: { play: true } }],
  ] as [string, unknown][])('%s: the parts before it never land', async (_name, bad) => {
    const { rack, store } = await setup({ live: false })
    await rack.savePatternSet('Taken')
    const before = await fingerprint(rack, store)
    await expect(rack.seq({ ...good, ...(bad as object) })).rejects.toThrow()
    expect(await fingerprint(rack, store)).toBe(before)
    expect(rack.recordArmed).toBe(false)
    expect(rack.metronome.on).toBe(false)
    expect(rack.sequencer.mutes.size).toBe(0)
  })

  it('a set name that looks like another’s, last in the order, still stops the steps before it', async () => {
    const { rack, store } = await setup()
    await rack.savePatternSet('Bell')
    const before = await fingerprint(rack, store)
    await expect(
      rack.seq({ steps: kick(0, 4), mutes: { drum: true }, set: { save: 'BeII' } }),
    ).rejects.toThrow(/looks like/)
    expect(await fingerprint(rack, store)).toBe(before)
    expect(rack.sequencer.mutes.size).toBe(0)
  })

  it('a bad step in a request that loads a set leaves the bank as it was', async () => {
    const { rack, store } = await setup()
    await rack.seq({ steps: kick(0) })
    await rack.savePatternSet('Kick')
    await rack.seq({ steps: [{ op: 'clearPattern' }] })
    const before = await fingerprint(rack, store)
    await expect(
      rack.seq({
        set: { load: 'Kick' },
        steps: [{ op: 'step', engine: 'fm', index: 0, locks: [{ param: 'nope', value: 1 }] }],
      }),
    ).rejects.toThrow(/steps\[0\]/)
    expect(await fingerprint(rack, store)).toBe(before)
  })
})

describe('EngineRack.seq (#136): the apply order', () => {
  it('is written down: load, steps, chain, mutes, metronome, record, keep, save, delete, transport', () => {
    expect([...SEQ_APPLY_ORDER]).toEqual([
      'set.load',
      'steps',
      'chain',
      'mutes',
      'metronome',
      'record',
      'keep',
      'set.save',
      'set.delete',
      'transport',
    ])
  })

  it('arms record before the transport, so a play from stopped counts in', async () => {
    const { rack } = await setup()
    const state = await rack.seq({ record: true, transport: { play: true } })
    expect(state.playing).toBe(true)
    expect(state.recordArmed).toBe(true)
    expect(state.countingIn).toBe(true)
    expect(state.position).toMatchObject({ countingIn: true, bar: 0 })
  })

  it('loads a set first: the steps edit the loaded bank', async () => {
    const { rack } = await setup()
    await rack.seq({ steps: kick(0) })
    await rack.savePatternSet('Kick')
    await rack.seq({ steps: [{ op: 'clearPattern' }] })
    const state = await rack.seq({
      set: { load: 'Kick' },
      steps: [{ op: 'step', engine: 'drum', index: 1, notes: [note(38)] }],
    })
    const steps = state.pattern.tracks.drum.steps
    expect([steps[0]?.notes[0]?.note, steps[1]?.notes[0]?.note]).toEqual([36, 38])
  })

  it('saves after the steps, so a write-then-save saves the result', async () => {
    const { rack } = await setup()
    const state = await rack.seq({ steps: kick(0, 8), set: { save: 'Four' } })
    expect(state.sets).toEqual(['Four'])
    await rack.seq({ steps: [{ op: 'clearPattern' }] })
    const loaded = await rack.seq({ set: { load: 'four' } })
    expect(loaded.pattern.tracks.drum.steps[8]?.notes[0]?.note).toBe(36)
    const deleted = await rack.seq({ set: { delete: 'FOUR' } })
    expect(deleted.sets).toEqual([])
  })

  it('mutes and sets the chain before the transport starts', async () => {
    const { rack } = await setup()
    const state = await rack.seq({
      steps: kick(0),
      chain: {
        links: [
          { pattern: 0, repeats: 1 },
          { pattern: 1, repeats: 3 },
        ],
        loop: false,
      },
      mutes: { drum: true },
      transport: { play: true },
    })
    expect(state.mutes.drum).toBe(true)
    expect(state.playing).toBe(true)
    expect(state.chainPosition).toEqual({ link: 0, repeat: 1 })
    expect(state.chain.loop).toBe(false)
    expect(state.chain.links).toHaveLength(2)
  })
})

describe('EngineRack.seq (#136): review fixes', () => {
  it('chain { loop } alone changes the flag and leaves a hand-picked pattern hand-picked', async () => {
    const { rack } = await setup()
    await rack.seq({ chain: { links: [{ pattern: 0, repeats: 1 }], loop: true } })
    expect((await rack.seq({})).following).toBe(true)
    await rack.seq({ transport: { queue: 2 } })
    const picked = await rack.seq({})
    expect(picked.following).toBe(false)
    const after = await rack.seq({ chain: { loop: false } })
    expect(after.chain.loop).toBe(false)
    expect(after.chain.links).toHaveLength(1)
    expect(after.following).toBe(false)
    // New links do put the player on the chain.
    expect((await rack.seq({ chain: { links: [{ pattern: 1, repeats: 1 }] } })).following).toBe(
      true,
    )
  })

  it('reloads the sets file for a read and for a set part, never for a request told not to', async () => {
    const { rack, store } = await setup()
    const reload = vi.spyOn(store, 'reloadPresets')
    await rack.seq({})
    expect(reload).toHaveBeenCalledTimes(1)
    await rack.seq({}, { reload: false })
    await rack.seq({ mutes: { fm: true } }, { reload: false })
    expect(reload).toHaveBeenCalledTimes(1)
    await rack.seq({ set: { save: 'A' } }, { reload: false })
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('announces every bank change as a seqBank event (the host decides what to send)', async () => {
    const { rack } = await setup()
    const changes: string[] = []
    rack.on('seqBank', () => changes.push('bank'))
    await rack.seq({ steps: kick(0) })
    expect(changes).toHaveLength(1)
    rack.sequencer.setPattern(emptyPattern())
    expect(changes).toHaveLength(2)
  })
})

describe('EngineRack.seq (#136): the transport, the queue, the metronome, Keep', () => {
  it('plays, reads a position that advances with the clock, queues, cancels and stops', async () => {
    const { rack, time } = await setup()
    await rack.seq({ steps: kick(0, 4, 8, 12) })
    let state = await rack.seq({ transport: { play: true } })
    expect(state.playing).toBe(true)
    time.advanceTo(START + 1200)
    state = await rack.seq({})
    expect(state.position?.bar).toBe(1)
    expect(state.position?.steps.drum).not.toBeNull()
    const early = state.position?.steps.drum as number
    time.advanceTo(START + 1700)
    expect((await rack.seq({})).position?.steps.drum).not.toBe(early)
    state = await rack.seq({ transport: { queue: 3 } })
    expect(state.queued).toBe(3)
    expect(state.current).toBe(0)
    state = await rack.seq({ transport: { queue: null } })
    expect(state.queued).toBeNull()
    state = await rack.seq({ transport: { stop: true } })
    expect(state).toMatchObject({ playing: false, position: null, queued: null })
  })

  it('a queue while stopped chooses the pattern at once', async () => {
    const { rack } = await setup()
    const state = await rack.seq({ transport: { queue: 5 } })
    expect(state).toMatchObject({ current: 5, queued: null, following: false })
  })

  it('sets the metronome and record, and keeps the notes in Keep’s buffer', async () => {
    const { rack } = await setup()
    const state = await rack.seq({ metronome: { on: true, level: -20 }, record: true })
    expect(state.metronome).toEqual({ on: true, level: -20 })
    expect(state.recordArmed).toBe(true)
    expect((await rack.seq({ record: false })).recordArmed).toBe(false)
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    expect((await rack.seq({})).kept).toBe(1)
    const kept = await rack.seq({ keep: true })
    expect(kept.keep).toMatchObject({ written: 1, dropped: 0 })
    expect(kept.kept).toBe(0)
    expect(kept.slots[0]?.empty).toBe(false)
  })

  it('mutes are the sequencer’s, never stored: a second rack on the same files starts with none', async () => {
    const { rack, store } = await setup()
    await rack.seq({ mutes: { fm: true, drum: true } })
    await rack.seq({ mutes: { drum: false } })
    expect((await rack.seq({})).mutes).toMatchObject({ fm: true, drum: false })
    await store.flush()
    rack.dispose()
    await store.dispose()
    const second = new EngineRack({
      nodeIds: new MonotonicAllocator(1000, 9999),
      store: await EngineStore.open(dir, { debounceMs: 60_000, onError: () => {} }),
    })
    racks.push(second)
    expect(Object.values((await second.seq({})).mutes).some(Boolean)).toBe(false)
  })
})

describe('EngineRack: the seq event (#136)', () => {
  it('fires when the transport changes by itself, never for a read', async () => {
    const { rack, time, events } = await setup()
    await rack.seq({})
    expect(events).toEqual([])
    rack.sequencer.play()
    expect(events).toEqual(['seq'])
    time.advanceTo(START + 300)
    rack.sequencer.stop()
    expect(events).toEqual(['seq', 'seq'])
  })

  it('fires when a queued pattern lands, and only then, not per step', async () => {
    const { rack, time, events } = await setup()
    await rack.seq({ steps: kick(0, 4, 8, 12) })
    rack.sequencer.play()
    events.length = 0
    rack.sequencer.queue(2)
    time.advanceTo(START + 1900)
    expect(events).toEqual([])
    time.advanceTo(START + 2600)
    expect(events).toEqual(['seq'])
    expect((await rack.seq({})).current).toBe(2)
  })
})
