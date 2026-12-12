import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OscMessage } from '../osc/types.js'
import { PerformanceClock } from '../perform/clock.js'
import {
  BufnumAllocator,
  createEffectNodeIdAllocator,
  MonotonicAllocator,
} from '../server/allocators.js'
import { createSessionBuses, ENGINES_GROUP, stripNodeId } from '../server/layout.js'
import type { BufferInfo } from '../server/sc-server.js'
import type { RecordingResult, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { ENGINE_IDS, type EngineId } from './catalog.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import { DEFAULT_PERFORMANCE, type PerformanceBlock } from './perform/schema.js'
import { EngineRack, type EngineRackOptions, type RackPort, type RackState } from './rack.js'
import { EngineStore, PRESETS_FILE, STATE_FILE } from './store.js'
import type { SynthDefFailure } from './synthdefs.js'

/**
 * EngineRack with an EngineStore: the rack starts from the store, writes
 * every engine choice and knob through to it, and runs the `presets` op on it.
 * A minimal fake session records the rack's sends; stores on disk debounce
 * for a minute, so only an explicit flush writes.
 */

type Sent =
  | { readonly op: '/s_new'; readonly def: string; readonly params: Record<string, number> }
  | { readonly op: '/n_set'; readonly nodeId: number; readonly params: Record<string, number> }

class FakePort extends TypedEmitter<ScSessionEvents> implements RackPort {
  state: SessionState = 'ready'
  readonly synthDefFailures: SynthDefFailure[] = []
  readonly sent: Sent[] = []
  readonly bufnums = new BufnumAllocator()
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = createEffectNodeIdAllocator()
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }

  /** The returns', inserts' and modulation's nodes (#90-#92), spawned on every tree: not the voices this fake watches. */
  readonly #returnNodes = new Set<number>()

  sNew(def: string, nodeId: number, _add: number, _target: number, params = {}): void {
    if (
      def.startsWith('usyn-return-') ||
      def.startsWith('usyn-insert-') ||
      ['usyn-lfo', 'usyn-follower', 'usyn-macro', 'usyn-assign'].includes(def)
    ) {
      this.#returnNodes.add(nodeId)
      return
    }
    this.sent.push({ op: '/s_new', def, params: { ...params } })
  }

  nSet(nodeId: number, params: Record<string, number>): void {
    if (this.#returnNodes.has(nodeId)) return
    this.sent.push({ op: '/n_set', nodeId, params: { ...params } })
  }

  nFree(nodeId: number): void {
    this.#returnNodes.delete(nodeId)
  }

  sendBundle(): number {
    return 1
  }

  record(): Promise<RecordingResult> {
    return Promise.reject(new Error('no recorder in this fake'))
  }

  /** The master section patches the rack sent (#95), in order. */
  readonly masterSections: MasterPatch[] = []

  setMasterSection(patch: MasterPatch): MasterSection {
    this.masterSections.push({ ...patch })
    return { ...DEFAULT_MASTER_SECTION, ...patch }
  }

  /** The rack's default wavetable install: every buffer command settles as on an instant `/done`. */
  async bufferCommand(_msg: OscMessage): Promise<void> {}

  /** No resource dir and no audio dir: the sample engines stay unplayable (sampler.test.ts plays them). */
  readonly audioDir = '/nonexistent/usyn-audio'
  readonly resourceDir: string | null = null

  async bufferInfo(bufnum: number): Promise<BufferInfo> {
    return { bufnum, frames: 0, channels: 0, sampleRate: 0 }
  }

  spawns() {
    return this.sent.filter((s): s is Extract<Sent, { op: '/s_new' }> => s.op === '/s_new')
  }

  groupSets(engine: EngineId) {
    const group = ENGINES_GROUP + 1 + ENGINE_IDS.indexOf(engine)
    return this.sent.filter(
      (s): s is Extract<Sent, { op: '/n_set' }> => s.op === '/n_set' && s.nodeId === group,
    )
  }
}

/** The subtractive engine's catalog defaults, read off catalog.ts by hand. */
const SUBTRACTIVE_DEFAULTS = {
  shape: 0,
  pw: 0.5,
  detune: 7,
  unison: 2,
  spread: 0,
  sub: 0.3,
  noise: 0,
  sync: 0,
  syncRatio: 2,
  syncEnv: 0.5,
  cutoff: 2000,
  res: 0.2,
  envAmt: 0.3,
  keyTrack: 0.5,
  attack: 0.01,
  decay: 0.3,
  sustain: 0.7,
  release: 0.4,
  level: 0,
  slew: 0.03,
}

/** "Acid Bass": its overrides on the defaults. */
const ACID_BASS = {
  ...SUBTRACTIVE_DEFAULTS,
  detune: 0,
  sub: 0.4,
  cutoff: 250,
  res: 0.85,
  envAmt: 0.8,
  keyTrack: 0.2,
  attack: 0.002,
  decay: 0.25,
  sustain: 0.2,
  release: 0.08,
}

const ALL_DEFS = [
  'usyn-subtractive',
  'usyn-fm',
  'usyn-phys-string',
  'usyn-phys-bar',
  'usyn-phys-tube',
]

let dir: string
let racks: EngineRack[]
let stores: EngineStore[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-rack-store-'))
  racks = []
  stores = []
})

afterEach(async () => {
  for (const rack of racks) rack.dispose()
  for (const store of stores) await store.dispose().catch(() => {})
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

async function openStore(): Promise<EngineStore> {
  const store = await EngineStore.open(dir, { debounceMs: 60_000, onError: () => {} })
  stores.push(store)
  return store
}

function makeRack(opts: EngineRackOptions = {}): EngineRack {
  const rack = new EngineRack({
    nodeIds: new MonotonicAllocator(1000, 9999),
    synthDefs: ALL_DEFS,
    ...opts,
  })
  racks.push(rack)
  return rack
}

function playing(opts: EngineRackOptions = {}): { rack: EngineRack; port: FakePort } {
  const rack = makeRack(opts)
  const port = new FakePort()
  rack.attach(port)
  return { rack, port }
}

describe('EngineRack restores from its store', () => {
  it('starts with the active engine and every engine’s params the store loaded from disk', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({
        version: 1,
        activeEngine: 'fm',
        engines: { fm: { params: { index: 7 } }, subtractive: { params: { cutoff: 640 } } },
      }),
      'utf8',
    )
    const rack = makeRack({ store: await openStore() })
    const { activeEngine, params } = rack.snapshot()
    expect(activeEngine).toBe('fm')
    expect(params.fm.index).toBe(7)
    expect(params.subtractive).toEqual({ ...SUBTRACTIVE_DEFAULTS, cutoff: 640 })
  })

  it('a restored engine plays its restored params from the first note', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({ version: 1, engines: { subtractive: { params: { cutoff: 640 } } } }),
      'utf8',
    )
    const { rack, port } = playing({ store: await openStore() })
    rack.noteOn(57, 64, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ cutoff: 640, shape: 0 })
  })
})

describe('EngineRack writes through to its store', () => {
  it('select and setParams land in the store, and on disk after a flush', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.select('fm')
    rack.setParams({ index: 7 })
    rack.setParams({ cutoff: 99_999 }, 'subtractive')
    expect(store.activeEngine).toBe('fm')
    expect(store.params('fm').index).toBe(7)
    expect(store.params('subtractive').cutoff).toBe(18_000)
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(disk.activeEngine).toBe('fm')
    expect(disk.engines.fm.params.index).toBe(7)
    expect(disk.engines.subtractive.params.cutoff).toBe(18_000)
  })

  it('a rejected setParams stores none of the change', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    expect(() => rack.setParams({ cutoff: 500, wobble: 1 })).toThrow(/wobble/)
    expect(store.params('subtractive').cutoff).toBe(2000)
  })

  it('the wheels and the pedal are never stored', async () => {
    const store = await openStore()
    const { rack } = playing({ store })
    rack.bend(1)
    rack.mod(0.5)
    rack.sustain(true)
    await store.flush()
    expect(existsSync(join(dir, STATE_FILE))).toBe(false)
  })

  it('a store that refuses the change leaves the rack unchanged too', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await store.dispose()
    expect(() => rack.setParams({ cutoff: 500 })).toThrow(/disposed/)
    expect(() => rack.select('fm')).toThrow(/disposed/)
    expect(rack.snapshot()).toMatchObject({ activeEngine: 'subtractive' })
    expect(rack.snapshot().params.subtractive.cutoff).toBe(2000)
  })

  it('without a store the rack keeps its state (and presets) in memory', async () => {
    const rack = makeRack()
    rack.setParams({ cutoff: 900 })
    const { presets } = await rack.execute({ op: 'presets', action: 'save', name: 'Scratch' })
    expect(presets?.user.map((preset) => preset.name)).toEqual(['Scratch'])
    expect(rack.snapshot().presets.subtractive).toEqual({
      name: 'Scratch',
      factory: false,
      dirty: false,
    })
  })
})

describe('EngineRack.execute presets', () => {
  it('list answers with the engine’s factory and user presets; the snapshot carries every engine’s status', async () => {
    const rack = makeRack({ store: await openStore() })
    const { presets, state } = await rack.execute({ op: 'presets', action: 'list' })
    expect(presets?.engine).toBe('subtractive')
    expect(presets?.factory.map((preset) => preset.name)).toEqual([
      'Warm Pad',
      'Acid Bass',
      'Bright Lead',
    ])
    expect(presets?.user).toEqual([])
    expect(Object.keys(state.presets)).toEqual([...ENGINE_IDS])
    expect(state.presets.subtractive).toEqual({ name: null, factory: false, dirty: false })
  })

  it('load replaces the engine’s params, retunes its live voices, and the next note uses them', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing({ store: await openStore() })
    rack.setParams({ shape: 0.9, cutoff: 7000 })
    vi.advanceTimersByTime(100)
    port.sent.length = 0
    const { state } = await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    expect(state.params.subtractive).toEqual(ACID_BASS)
    expect(state.presets.subtractive).toEqual({ name: 'Acid Bass', factory: true, dirty: false })
    vi.advanceTimersByTime(100)
    const retuned = Object.assign({}, ...port.groupSets('subtractive').map((s) => s.params))
    // `unison` picks the SynthDef (#140), so it waits for the next note: no retune carries it.
    const { unison: _nextNote, ...live } = ACID_BASS
    expect(retuned).toEqual(live)
    // Acid Bass arpeggiates since #57 (50.4): with its arp off, the key sounds at once.
    rack.setArpSettings({ on: false })
    rack.noteOn(45, 64, 'kbd')
    expect(port.spawns().at(-1)?.params).toMatchObject(ACID_BASS)
  })

  it('load of a model change waits for the next note: the note-on-scope param is not sent live', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing({ store: await openStore() })
    await rack.execute({ op: 'presets', action: 'load', engine: 'physical', name: 'Marimba' })
    vi.advanceTimersByTime(100)
    const sent = port.groupSets('physical').flatMap((s) => Object.keys(s.params))
    expect(sent).toContain('material')
    expect(sent).not.toContain('model')
    rack.select('physical')
    rack.noteOn(60, 64, 'kbd')
    expect(port.spawns().at(-1)?.def).toBe('usyn-phys-bar')
  })

  it('a unison change picks the next note’s SynthDef and never retunes the voices sounding (#140)', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing({
      store: await openStore(),
      synthDefs: [...ALL_DEFS, 'usyn-subtractive-u5'],
    })
    rack.noteOn(60, 64, 'kbd')
    expect(port.spawns().at(-1)?.def).toBe('usyn-subtractive')
    port.sent.length = 0
    rack.setParams({ unison: 5, spread: 0.8 })
    vi.advanceTimersByTime(100)
    const sent = port.groupSets('subtractive').flatMap((s) => Object.keys(s.params))
    expect(sent).toEqual(['spread'])
    rack.noteOn(64, 64, 'kbd')
    expect(port.spawns().at(-1)?.def).toBe('usyn-subtractive-u5')
    expect(port.spawns().at(-1)?.params).toMatchObject({ unison: 5, spread: 0.8 })
  })

  it('a roll is one set: stored, sent live but for the note-on params, dirty, and named by its seed (#142)', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing({ store: await openStore(), random: () => 0.5 })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    const pad = rack.snapshot().params.subtractive
    rack.setArpSettings({ on: false })
    rack.noteOn(60, 64, 'kbd')
    vi.advanceTimersByTime(100)
    port.sent.length = 0
    const { rolled, state } = await rack.execute({ op: 'randomize', mode: 'randomize', seed: 11 })
    if (!rolled) throw new Error('no roll')
    expect(rolled).toMatchObject({ engine: 'subtractive', mode: 'randomize', seed: 11 })
    expect(Object.keys(rolled.params).length).toBeGreaterThan(3)
    expect(state.params.subtractive).toMatchObject(rolled.params)
    // The envelope and the amp are locked unless the command says otherwise.
    const { attack, decay, sustain, release, level } = pad
    expect(state.params.subtractive).toMatchObject({ attack, decay, sustain, release, level })
    expect(state.presets.subtractive.dirty).toBe(true)
    expect(state.rollBack).toEqual(['subtractive'])
    vi.advanceTimersByTime(100)
    const sent = Object.assign({}, ...port.groupSets('subtractive').map((s) => s.params))
    const { unison: _nextNote, ...live } = rolled.params
    expect(sent).toEqual(live)
    // The same seed on the same params is the same roll.
    await rack.execute({ op: 'randomize', mode: 'back' })
    const again = await rack.execute({ op: 'randomize', mode: 'randomize', seed: 11 })
    expect(again.rolled?.params).toEqual(rolled.params)
  })

  it('back puts every param back as it was before the roll, once; a preset load forgets the step (#142)', async () => {
    const { rack } = playing({ store: await openStore(), random: () => 0.25 })
    rack.setParams({ cutoff: 900 })
    const before = rack.snapshot().params.subtractive
    const first = await rack.execute({ op: 'randomize', mode: 'mutate', locked: [] })
    expect(first.rolled?.seed).toBe(2 ** 30)
    rack.setParams({ shape: 0.9 }) // a knob turned after the roll goes back with it
    const back = await rack.execute({ op: 'randomize', mode: 'back' })
    expect(back.state.params.subtractive).toEqual(before)
    expect(back.state.rollBack).toEqual([])
    // Nothing kept: back changes nothing.
    const none = await rack.execute({ op: 'randomize', mode: 'back' })
    expect(none.rolled).toEqual({ engine: 'subtractive', mode: 'back', params: {} })
    expect(none.state.params.subtractive).toEqual(before)

    await rack.execute({ op: 'randomize', mode: 'randomize', engine: 'fm', seed: 3 })
    expect(rack.snapshot().rollBack).toEqual(['fm'])
    await rack.execute({ op: 'presets', action: 'load', engine: 'fm', name: 'Bell' })
    expect(rack.snapshot().rollBack).toEqual([])
  })

  it('an audition roll is the same roll and leaves the step back as it was (#143)', async () => {
    const { rack } = playing({ store: await openStore() })
    const start = rack.snapshot().params.subtractive
    const heard = await rack.execute({
      op: 'randomize',
      mode: 'randomize',
      seed: 11,
      locked: [],
      audition: true,
    })
    // Nothing kept: back after an audition changes nothing.
    expect(heard.state.rollBack).toEqual([])
    rack.setParams(start)
    const kept = await rack.execute({ op: 'randomize', mode: 'randomize', seed: 11, locked: [] })
    expect(heard.rolled?.params).toEqual(kept.rolled?.params)
    expect(heard.rolled?.params).not.toEqual({})
    // A step kept before an audition is still the one back takes.
    const afterRoll = rack.snapshot().params.subtractive
    await rack.execute({ op: 'randomize', mode: 'mutate', seed: 5, audition: true })
    rack.setParams(afterRoll)
    const back = await rack.execute({ op: 'randomize', mode: 'back' })
    expect(back.state.params.subtractive).toEqual(start)
  })

  it('a roll with every group locked changes nothing and keeps no step back (#142)', async () => {
    const { rack } = playing({ store: await openStore() })
    const { rolled, state } = await rack.execute({
      op: 'randomize',
      mode: 'randomize',
      seed: 1,
      locked: ['source', 'tone', 'motion', 'env', 'amp'],
    })
    expect(rolled?.params).toEqual({})
    expect(state.rollBack).toEqual([])
    expect(state.presets.subtractive.dirty).toBe(false)
  })

  it('save keeps the current knobs as a user preset and makes it current; a knob move makes it dirty', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setParams({ cutoff: 900 })
    const { presets, state } = await rack.execute({
      op: 'presets',
      action: 'save',
      name: 'Dark Saw',
    })
    expect(presets?.user).toEqual([
      expect.objectContaining({
        name: 'Dark Saw',
        params: { ...SUBTRACTIVE_DEFAULTS, cutoff: 900 },
      }),
    ])
    expect(state.presets.subtractive).toEqual({ name: 'Dark Saw', factory: false, dirty: false })
    rack.setParams({ cutoff: 950 })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(true)
    rack.setParams({ cutoff: 900 })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(false)
  })

  it('a preset op without an engine works on the active one; with one, on that engine', async () => {
    const rack = makeRack({ store: await openStore() })
    rack.select('fm')
    await rack.execute({ op: 'presets', action: 'save', name: 'On FM' })
    await rack.execute({ op: 'presets', action: 'save', engine: 'subtractive', name: 'On Sub' })
    const fm = await rack.execute({ op: 'presets', action: 'list' })
    expect(fm.presets?.user.map((preset) => preset.name)).toEqual(['On FM'])
    const sub = await rack.execute({ op: 'presets', action: 'list', engine: 'subtractive' })
    expect(sub.presets?.user.map((preset) => preset.name)).toEqual(['On Sub'])
  })

  it('save and delete refuse factory names; load and delete refuse unknown ones', async () => {
    const rack = makeRack({ store: await openStore() })
    await expect(rack.execute({ op: 'presets', action: 'save', name: 'warm pad' })).rejects.toThrow(
      /factory/,
    )
    await expect(
      rack.execute({ op: 'presets', action: 'delete', name: 'Warm Pad' }),
    ).rejects.toThrow(/factory/)
    await expect(rack.execute({ op: 'presets', action: 'load', name: 'Nope' })).rejects.toThrow(
      /no preset/,
    )
    await expect(rack.execute({ op: 'presets', action: 'delete', name: 'Nope' })).rejects.toThrow(
      /no user preset/,
    )
  })

  it('delete removes the user preset; deleting the current one leaves no preset', async () => {
    const rack = makeRack({ store: await openStore() })
    await rack.execute({ op: 'presets', action: 'save', name: 'Doomed' })
    const { presets, state } = await rack.execute({
      op: 'presets',
      action: 'delete',
      name: 'Doomed',
    })
    expect(presets?.user).toEqual([])
    expect(state.presets.subtractive).toEqual({ name: null, factory: false, dirty: false })
  })

  it('sees the presets another process saved or deleted since the rack’s store last looked', async () => {
    const other = await openStore()
    const rack = makeRack({ store: await openStore() })
    other.setParams('subtractive', { cutoff: 900 })
    other.savePreset('subtractive', 'From Elsewhere')
    other.savePreset('subtractive', 'Gone Soon')
    await other.flush()

    const { presets } = await rack.execute({ op: 'presets', action: 'list' })
    expect(presets?.user.map((preset) => preset.name)).toEqual(['From Elsewhere', 'Gone Soon'])
    const { state } = await rack.execute({ op: 'presets', action: 'load', name: 'from elsewhere' })
    expect(state.params.subtractive.cutoff).toBe(900)

    other.deletePreset('subtractive', 'Gone Soon')
    await other.flush()
    await expect(
      rack.execute({ op: 'presets', action: 'load', name: 'Gone Soon' }),
    ).rejects.toThrow(/no preset/)
  })

  it('a save after presets.json went bad keeps every user preset the rack’s store held', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'save', name: 'X' })
    await rack.execute({ op: 'presets', action: 'save', name: 'Y' })
    await store.flush()
    await writeFile(join(dir, PRESETS_FILE), '{ oops', 'utf8')

    const { presets } = await rack.execute({ op: 'presets', action: 'save', name: 'Z' })
    expect(presets?.user.map((preset) => preset.name)).toEqual(['X', 'Y', 'Z'])
    await store.flush()
    const reopened = await openStore()
    expect(reopened.presets('subtractive').user.map((preset) => preset.name)).toEqual([
      'X',
      'Y',
      'Z',
    ])
  })

  it('a preset change goes out as a state event', async () => {
    vi.useFakeTimers()
    const rack = makeRack({ store: await openStore() })
    vi.advanceTimersByTime(100)
    const events: RackState[] = []
    rack.on('state', (state) => events.push(state))
    await rack.execute({ op: 'presets', action: 'save', name: 'Evented' })
    vi.advanceTimersByTime(100)
    expect(events.at(-1)?.presets.subtractive.name).toBe('Evented')
    await rack.execute({ op: 'presets', action: 'delete', name: 'Evented' })
    vi.advanceTimersByTime(100)
    expect(events.at(-1)?.presets.subtractive.name).toBeNull()
  })
})

describe('EngineRack.execute presets init', () => {
  it('init sets the engine’s params to their defaults, clears its preset and retunes its live voices', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing({ store: await openStore() })
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    vi.advanceTimersByTime(100)
    port.sent.length = 0
    const { state, presets } = await rack.execute({ op: 'presets', action: 'init' })
    expect(state.params.subtractive).toEqual(SUBTRACTIVE_DEFAULTS)
    expect(state.presets.subtractive).toEqual({ name: null, factory: false, dirty: false })
    expect(presets?.current).toEqual({ name: null, factory: false, dirty: false })
    vi.advanceTimersByTime(100)
    const retuned = Object.assign({}, ...port.groupSets('subtractive').map((s) => s.params))
    expect(retuned).toMatchObject({ cutoff: SUBTRACTIVE_DEFAULTS.cutoff, res: 0.2 })
    rack.noteOn(45, 64, 'kbd')
    expect(port.spawns().at(-1)?.params).toMatchObject(SUBTRACTIVE_DEFAULTS)
  })

  it('after init, one edit still names no preset — the select never reads the old one again (#27 note)', async () => {
    const rack = makeRack({ store: await openStore() })
    await rack.execute({ op: 'presets', action: 'load', engine: 'fm', name: 'Bell' })
    await rack.execute({ op: 'presets', action: 'init', engine: 'fm' })
    rack.setParams({ index: 3 }, 'fm')
    expect(rack.snapshot().presets.fm).toEqual({ name: null, factory: false, dirty: false })
  })

  it('init returns a fresh user list: what another store saved since is in it (#41)', async () => {
    const rack = makeRack({ store: await openStore() })
    const other = await openStore()
    other.savePreset('subtractive', 'From Elsewhere')
    await other.flush()
    const { presets } = await rack.execute({ op: 'presets', action: 'init' })
    expect(presets?.user.map((preset) => preset.name)).toEqual(['From Elsewhere'])
  })

  it('init never waits on presets.json: with its lock held, init resolves at once with the list as last read', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await writeFile(
      join(dir, `${PRESETS_FILE}.lock`),
      JSON.stringify({ pid: process.pid, nonce: 'another-process' }),
    )
    // Fake timers: a wait on the lock would need the clock to move, and it never does.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { state, presets } = await rack.execute({ op: 'presets', action: 'init' })
    expect(state.presets.subtractive.name).toBeNull()
    expect(presets?.user).toEqual([])
  })

  it('init takes no name', async () => {
    const rack = makeRack({ store: await openStore() })
    await expect(
      rack.execute({ op: 'presets', action: 'init', name: 'Warm Pad' }),
    ).rejects.toThrow()
  })
})

describe('EngineRack state lists the user presets', () => {
  it('every engine’s user preset names, in the order first saved; a save and a delete show in the state', async () => {
    vi.useFakeTimers()
    const rack = makeRack({ store: await openStore() })
    expect(rack.snapshot().userPresets).toEqual(
      Object.fromEntries(ENGINE_IDS.map((engine) => [engine, []])),
    )
    const events: RackState[] = []
    rack.on('state', (state) => events.push(state))
    await rack.execute({ op: 'presets', action: 'save', name: 'B Side' })
    await rack.execute({ op: 'presets', action: 'save', name: 'A Side' })
    await rack.execute({ op: 'presets', action: 'save', engine: 'fm', name: 'On FM' })
    vi.advanceTimersByTime(100)
    expect(events.at(-1)?.userPresets.subtractive).toEqual(['B Side', 'A Side'])
    expect(events.at(-1)?.userPresets.fm).toEqual(['On FM'])
    await rack.execute({ op: 'presets', action: 'delete', name: 'b side' })
    vi.advanceTimersByTime(100)
    expect(events.at(-1)?.userPresets.subtractive).toEqual(['A Side'])
  })

  it('a rack restored from disk lists the presets saved before', async () => {
    const first = await openStore()
    first.savePreset('fm', 'Kept')
    await first.dispose()
    const rack = makeRack({ store: await openStore() })
    expect(rack.snapshot().userPresets.fm).toEqual(['Kept'])
  })
})

/** A stored block off every default the rack plays: mono with glide, D dorian, a triad, an arp. */
const STORED: PerformanceBlock = {
  voiceMode: 'mono',
  glide: 0.3,
  scale: { root: 2, name: 'dorian' },
  stepWheel: true,
  chord: { shape: 'triad', spread: 0, user: [0] },
  arp: { ...DEFAULT_PERFORMANCE.arp, on: true, mode: 'upDown', octaves: 2 },
}

/** Releases sent to single voices (a gate on a node that is not an engine group). */
function voiceReleases(port: FakePort): number {
  const groups = new Set(ENGINE_IDS.map((_, index) => ENGINES_GROUP + 1 + index))
  return port.sent.filter((s) => s.op === '/n_set' && !groups.has(s.nodeId) && 'gate' in s.params)
    .length
}

describe('the performance block is store-backed (#57, 50.3, 50.6)', () => {
  it('the rack starts from the stored block and transpose, and opening it writes nothing', async () => {
    const state = JSON.stringify({
      version: 1,
      activeEngine: 'subtractive',
      engines: { subtractive: { params: {}, preset: null, performance: STORED } },
      transpose: 5,
    })
    await writeFile(join(dir, STATE_FILE), state, 'utf8')
    const store = await openStore()
    const rack = makeRack({ store })
    expect(rack.voiceModeSettings()).toEqual({ voiceMode: 'mono', glide: 0.3 })
    expect(rack.scaleChordSettings()).toEqual({
      scale: STORED.scale,
      stepWheel: true,
      chord: STORED.chord,
    })
    expect(rack.arpSettings()).toEqual(STORED.arp)
    expect(rack.arpSettings('fm')).toEqual(DEFAULT_PERFORMANCE.arp)
    expect(rack.transpose).toBe(5)
    rack.dispose()
    await store.dispose()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(state)
  })

  it('a stored mono engine with glide plays mono, gliding, from the first note', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({
        version: 1,
        engines: {
          subtractive: {
            params: {},
            preset: null,
            performance: { ...DEFAULT_PERFORMANCE, voiceMode: 'mono', glide: 0.3 },
          },
        },
      }),
      'utf8',
    )
    const { rack, port } = playing({ store: await openStore() })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(64, 100, 'kbd')
    expect(port.spawns().map((spawn) => spawn.params.glide)).toEqual([0.3, 0.3])
    // Mono: the second key force-releases the first voice.
    expect(voiceReleases(port)).toBe(1)
  })

  it('every setter writes through to the store, and a change marks the preset dirty', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    expect(store.status('subtractive').dirty).toBe(false)
    rack.setArpSettings({ on: true, division: '1/8' })
    expect(store.performance('subtractive').arp).toMatchObject({ on: true, division: '1/8' })
    expect(store.status('subtractive').dirty).toBe(true)
    expect(rack.snapshot().presets.subtractive.dirty).toBe(true)
    rack.setVoiceModeSettings({ voiceMode: 'legato', glide: 1 })
    rack.setScaleChordSettings({
      scale: { root: 9, name: 'naturalMinor' },
      chord: { shape: 'fifth' },
    })
    expect(store.performance('subtractive')).toMatchObject({
      voiceMode: 'legato',
      glide: 1,
      scale: { root: 9, name: 'naturalMinor' },
      chord: { shape: 'fifth', spread: 0, user: [0] },
    })
    rack.setArpSettings({ gate: 0.3 }, 'fm')
    expect(store.performance('fm').arp.gate).toBe(0.3)
    rack.setTranspose(-12)
    expect(store.transpose).toBe(-12)
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(disk.transpose).toBe(-12)
    expect(disk.engines.subtractive.performance.voiceMode).toBe('legato')
  })

  it('a refused patch changes nothing in the store', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    expect(() => rack.setArpSettings({ gate: 3 })).toThrow()
    expect(() => rack.setTranspose(30)).toThrow()
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
    expect(store.transpose).toBe(0)
  })

  it('an arp change sends a state event with the preset dirty', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    const next = new Promise<RackState>((resolve) => rack.once('state', resolve))
    rack.setArpSettings({ on: true })
    expect((await next).presets.subtractive.dirty).toBe(true)
  })

  it('saving writes the block into the preset and clears dirty; loading it brings the block back', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setVoiceModeSettings({ voiceMode: 'legato' })
    rack.setArpSettings({ on: true, mode: 'random' })
    await rack.execute({ op: 'presets', action: 'save', name: 'Wander' })
    expect(store.status('subtractive')).toEqual({ name: 'Wander', factory: false, dirty: false })
    rack.setArpSettings({ on: false })
    rack.setVoiceModeSettings({ voiceMode: 'poly' })
    await rack.execute({ op: 'presets', action: 'load', name: 'Wander' })
    expect(rack.voiceModeSettings().voiceMode).toBe('legato')
    expect(rack.arpSettings()).toMatchObject({ on: true, mode: 'random' })
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, PRESETS_FILE), 'utf8'))
    expect(disk.user.subtractive[0].performance.arp).toMatchObject({ on: true, mode: 'random' })
  })

  it('loading a preset applies its block — voice mode and all; Init resets it to the defaults', async () => {
    const store = await openStore()
    const { rack, port } = playing({ store })
    rack.setVoiceModeSettings({ voiceMode: 'mono', glide: 0.5 })
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    expect(rack.arpSettings()).toMatchObject({ on: true, mode: 'up', division: '1/16', octaves: 1 })
    expect(rack.voiceModeSettings()).toEqual({ voiceMode: 'poly', glide: 0 })
    await rack.execute({ op: 'presets', action: 'init' })
    expect(rack.arpSettings()).toEqual(DEFAULT_PERFORMANCE.arp)
    rack.setVoiceModeSettings({ voiceMode: 'mono' })
    await rack.execute({ op: 'presets', action: 'init' })
    expect(rack.voiceModeSettings().voiceMode).toBe('poly')
    // Poly again in the voice manager too: two keys, no voice force-released.
    const before = voiceReleases(port)
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(64, 100, 'kbd')
    expect(voiceReleases(port)).toBe(before)
  })

  it('switching engines plays the new engine’s block (50.6)', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    await rack.execute({ op: 'presets', action: 'load', engine: 'additive', name: 'Shimmer Choir' })
    rack.select('additive')
    expect(rack.arpSettings().on).toBe(false)
    expect(rack.scaleChordSettings().chord).toMatchObject({ shape: 'triad', spread: 1 })
    rack.select('subtractive')
    expect(rack.arpSettings().on).toBe(true)
    expect(rack.scaleChordSettings().chord.shape).toBe('none')
  })
})

describe('the arp pattern is part of the stored block (#135, 74.11)', () => {
  const ROW = [
    { kind: 'play', accent: true },
    { kind: 'rest', accent: false },
    { kind: 'tie', accent: false },
  ] as const

  it('a row survives a restart and a user preset; a patch without one leaves it', async () => {
    const first = await openStore()
    const rack = makeRack({ store: first })
    rack.setArpSettings({ on: true, pattern: ROW })
    rack.setArpSettings({ gate: 0.3 })
    await rack.execute({ op: 'presets', action: 'save', name: 'Stutter Row' })
    rack.setArpSettings({ pattern: [] })
    expect(first.status('subtractive').dirty).toBe(true)
    rack.dispose()
    await first.dispose()
    const disk = JSON.parse(await readFile(join(dir, PRESETS_FILE), 'utf8'))
    expect(disk.user.subtractive[0].performance.arp.pattern).toEqual(ROW)
    const state = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(state.engines.subtractive.performance.arp).not.toHaveProperty('pattern')

    const second = await openStore()
    const again = makeRack({ store: second })
    expect('pattern' in again.arpSettings()).toBe(false)
    await again.execute({ op: 'presets', action: 'load', name: 'Stutter Row' })
    expect(again.arpSettings()).toEqual({
      ...DEFAULT_PERFORMANCE.arp,
      on: true,
      gate: 0.3,
      pattern: ROW,
    })
    expect(second.status('subtractive').dirty).toBe(false)
  })

  it('a row edit sends a state event with the preset dirty; Init clears the row', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    const next = new Promise<RackState>((resolve) => rack.once('state', resolve))
    rack.setArpSettings({ pattern: ROW })
    expect((await next).presets.subtractive.dirty).toBe(true)
    await rack.execute({ op: 'presets', action: 'init' })
    expect(rack.arpSettings()).toEqual(DEFAULT_PERFORMANCE.arp)
  })

  it('a factory preset has no row, and loading one over a row removes it', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setArpSettings({ pattern: ROW })
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    expect('pattern' in rack.arpSettings()).toBe(false)
    expect(store.status('subtractive').dirty).toBe(false)
  })

  it('an old state file whose arp has no row starts the rack with none, and opening it writes nothing', async () => {
    const state = JSON.stringify({
      version: 1,
      activeEngine: 'subtractive',
      engines: { subtractive: { params: {}, preset: null, performance: STORED } },
    })
    await writeFile(join(dir, STATE_FILE), state, 'utf8')
    const store = await openStore()
    const rack = makeRack({ store })
    expect(rack.arpSettings()).toEqual(STORED.arp)
    expect('pattern' in rack.arpSettings()).toBe(false)
    rack.dispose()
    await store.dispose()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(state)
  })
})

describe('no stuck note when a preset load or an engine switch flips the arp (#57)', () => {
  it('a key held through a load that turns the arp on is released at its key-up', async () => {
    const store = await openStore()
    const { rack } = playing({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    rack.noteOn(60, 100, 'kbd')
    expect(
      rack.snapshot().voices.filter((voice) => voice.state === 'held' || voice.state === 'pending'),
    ).toHaveLength(1)
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    rack.noteOff(60, 'kbd')
    expect(
      rack.snapshot().voices.filter((voice) => voice.state === 'held' || voice.state === 'pending'),
    ).toEqual([])
  })

  it('a key held into the arp, then a switch to an engine whose arp is off: its key-up leaves nothing held or stepping', async () => {
    vi.useFakeTimers()
    const store = await openStore()
    const { rack } = playing({ store })
    rack.setArpSettings({ on: true })
    rack.noteOn(60, 100, 'kbd')
    rack.select('fm')
    rack.noteOff(60, 'kbd')
    const spawned = rack.snapshot().voices.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(
      rack.snapshot().voices.filter((voice) => voice.state === 'held' || voice.state === 'pending'),
    ).toEqual([])
    // Nothing steps on: no voice spawned after the key-up.
    expect(rack.snapshot().voices.length).toBeLessThanOrEqual(spawned)
  })
})

describe('the clock’s settings are store-backed (#57, 50.5)', () => {
  it('the rack’s own clock starts at the stored tempo and source', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({ version: 1, clock: { bpm: 96.5, source: 'midi' } }),
      'utf8',
    )
    const rack = makeRack({ store: await openStore() })
    expect((rack.clock as PerformanceClock).settings).toEqual({ bpm: 96.5, source: 'midi' })
  })

  it('a tempo or source change, set or tapped, lands in the store', async () => {
    const store = await openStore()
    let now = 1000
    const clock = new PerformanceClock({ now: () => now })
    makeRack({ store, clock })
    clock.set({ bpm: 133.3, source: 'internal' })
    expect(store.clock()).toEqual({ bpm: 133.3, source: 'internal' })
    clock.set({ source: 'midi' })
    expect(store.clock()).toEqual({ bpm: 133.3, source: 'midi' })
    clock.set({ source: 'internal' })
    for (let tap = 0; tap < 4; tap++) {
      clock.tap(now)
      now += 400
    }
    expect(store.clock()).toEqual({ bpm: 150, source: 'internal' })
    clock.dispose()
  })
})

describe('the whole performance block, read and patched at once (#58, 50.7)', () => {
  it('reads an engine’s block (default: the active one’s)', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    expect(rack.performance()).toEqual(store.performance('subtractive'))
    expect(rack.performance().arp.on).toBe(true)
    expect(rack.performance('fm')).toEqual(DEFAULT_PERFORMANCE)
  })

  it('applies a partial patch across every slice in one change, and marks the preset dirty', async () => {
    const store = await openStore()
    const { rack, port } = playing({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    const block = rack.setPerformance({
      voiceMode: 'mono',
      glide: 0.25,
      scale: { root: 2, name: 'dorian' },
      stepWheel: true,
      chord: { spread: 1 },
      arp: { on: true, division: '1/8t' },
    })
    expect(block).toEqual({
      voiceMode: 'mono',
      glide: 0.25,
      scale: { root: 2, name: 'dorian' },
      stepWheel: true,
      chord: { ...DEFAULT_PERFORMANCE.chord, spread: 1 },
      arp: { ...DEFAULT_PERFORMANCE.arp, on: true, division: '1/8t' },
    })
    expect(store.performance('subtractive')).toEqual(block)
    expect(store.status('subtractive').dirty).toBe(true)
    // The voice manager took the voice mode and glide: a note spawns gliding, in mono.
    rack.setPerformance({ arp: { on: false } })
    rack.noteOn(62, 100, 'kbd')
    rack.noteOn(65, 100, 'kbd')
    expect(port.spawns().map((spawn) => spawn.params.glide)).toEqual([0.25, 0.25])
    expect(voiceReleases(port)).toBe(1)
  })

  it('patches a named engine, leaving the active one be', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setPerformance({ arp: { gate: 0.3 } }, 'fm')
    expect(store.performance('fm').arp.gate).toBe(0.3)
    expect(rack.performance()).toEqual(DEFAULT_PERFORMANCE)
  })

  it('a patch the schema refuses changes nothing, not even its valid fields', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    expect(() =>
      rack.setPerformance({ voiceMode: 'legato', arp: { octaves: 9 } } as never),
    ).toThrow()
    expect(() => rack.setPerformance({ tempo: 120 } as never)).toThrow()
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
  })

  it('an arp turned off by a patch stops a latched arp', async () => {
    vi.useFakeTimers()
    const store = await openStore()
    const { rack } = playing({ store })
    rack.setPerformance({ arp: { on: true, latch: true } })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    await vi.advanceTimersByTimeAsync(500)
    rack.setPerformance({ arp: { on: false } })
    const spawned = rack.snapshot().voices.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(rack.snapshot().voices.length).toBeLessThanOrEqual(spawned)
    expect(
      rack.snapshot().voices.filter((voice) => voice.state === 'held' || voice.state === 'pending'),
    ).toEqual([])
  })
})

describe('EngineRack.perform: the perform request, as the app and headless MCP run it (#58, 50.7)', () => {
  it('get answers the active engine’s block and the transpose, or a named engine’s', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setTranspose(4)
    rack.setPerformance({ glide: 1 }, 'fm')
    expect(rack.perform({ action: 'get' })).toEqual({
      engine: 'subtractive',
      performance: DEFAULT_PERFORMANCE,
      transpose: 4,
    })
    expect(rack.perform({ action: 'get', engine: 'fm' }).performance.glide).toBe(1)
  })

  it('set applies the patch and the transpose and answers with the engine’s state after', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    const after = rack.perform({
      action: 'set',
      engine: 'fm',
      performance: { arp: { on: true, mode: 'chord' } },
      transpose: -24,
    })
    expect(after.engine).toBe('fm')
    expect(after.performance.arp).toMatchObject({ on: true, mode: 'chord' })
    expect(after.transpose).toBe(-24)
    expect(store.performance('fm').arp.mode).toBe('chord')
    expect(store.transpose).toBe(-24)
  })

  it('refuses a bad request whole: a good transpose beside a bad block changes nothing', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    expect(() =>
      rack.perform({ action: 'set', transpose: 5, performance: { arp: { gate: 0 } } }),
    ).toThrow()
    expect(() => rack.perform({ action: 'set' })).toThrow()
    expect(() => rack.perform({ action: 'get', engine: 'theremin' })).toThrow()
    expect(store.transpose).toBe(0)
    expect(store.performance('subtractive')).toEqual(DEFAULT_PERFORMANCE)
  })
})

describe('the mix and each engine’s effects block are store-backed (#94)', () => {
  const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const
  const FM_INDEX = { kind: 'param', engine: 'fm', param: 'index' } as const
  const FM_LEVEL = { kind: 'strip', engine: 'fm', control: 'levelDb' } as const
  const withoutIds = (assignments: readonly { id: string }[]) =>
    assignments.map(({ id: _id, ...rest }) => rest)

  it('the rack starts from the stored mix and blocks, through its holders, and opening it writes nothing', async () => {
    const stored = JSON.stringify({
      version: 1,
      engines: {
        subtractive: {
          params: {},
          effects: {
            inserts: [{ type: 'chorus', params: { rateHz: 0.3 } }],
            sends: { reverb: 0.3 },
            assignments: [{ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.4 }],
          },
        },
      },
      mix: {
        strips: { fm: { levelDb: -6, pan: 0.5, mute: true } },
        returns: {
          reverb: { type: 'gverb' },
          delay: { division: '1/4' },
          drive: { driveDb: 30, levelDb: -6 },
        },
        master: { highDb: -3 },
        modulation: {
          lfos: [{ shape: 'square', rateHz: 3 }],
          follower: { engine: 'fm' },
          macros: [0.5],
          assignments: [{ source: { kind: 'macro', index: 0 }, target: FM_LEVEL, depth: 0.5 }],
        },
        midi: [{ channel: 1, controller: 74, target: CUTOFF }],
      },
    })
    await writeFile(join(dir, STATE_FILE), stored, 'utf8')
    const store = await openStore()
    const rack = makeRack({ store })
    const state = rack.snapshot()
    expect(state.strips.fm).toMatchObject({ levelDb: -6, pan: 0.5, mute: true, sendReverb: 0 })
    expect(state.strips.subtractive).toMatchObject({
      levelDb: 0,
      sendReverb: 0.3,
      sendDelay: 0,
      sendDrive: 0,
      toBench: 0,
    })
    expect(state.inserts.subtractive[0]).toMatchObject({ type: 'chorus', bypass: false })
    expect(state.inserts.subtractive[0]?.params.rateHz).toBe(0.3)
    expect(state.returns.reverb.type).toBe('gverb')
    expect(state.returns.delay.division).toBe('1/4')
    // The drive return (#189) comes back as it was stored.
    expect(state.returns.drive).toEqual({ driveDb: 30, levelDb: -6 })
    expect(state.modulation.lfos[0]).toEqual({ shape: 'square', rateHz: 3, sync: null })
    expect(state.modulation.follower.engine).toBe('fm')
    expect(state.modulation.macros[0]).toBe(0.5)
    expect(withoutIds(state.modulation.assignments)).toEqual([
      { source: { kind: 'macro', index: 0 }, target: FM_LEVEL, depth: 0.5 },
      { source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.4 },
    ])
    expect(state.midiLearn.mappings).toEqual([{ channel: 1, controller: 74, target: CUTOFF }])
    await store.flush()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(stored)
    // A later change to another return keeps the drive's stored values.
    rack.setReverb({ size: 0.4 })
    expect(store.mix().returns.drive).toEqual({ driveDb: 30, levelDb: -6 })
  })

  it('a restored tree gets the restored processing: the strip, the inserts, the returns and the sources spawn as stored', async () => {
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({
        version: 1,
        engines: {
          fm: {
            params: {},
            effects: { inserts: [null, { type: 'drive' }], sends: { delay: 0.5 } },
          },
        },
        mix: { strips: { fm: { levelDb: -6 } } },
      }),
      'utf8',
    )
    const { rack, port } = playing({ store: await openStore() })
    const strip = port.sent.find(
      (s): s is Extract<typeof s, { op: '/n_set' }> =>
        s.op === '/n_set' && s.nodeId === stripNodeId('fm'),
    )
    expect(strip?.params).toMatchObject({ levelDb: -6, sendDelay: 0.5, sendReverb: 0 })
    expect(rack.snapshot().inserts.fm.map((insert) => insert?.type ?? null)).toEqual([
      null,
      'drive',
      null,
      null,
    ])
  })

  it('a return’s and the master’s insert chains are the mix’s (#190): stored with it, never in a preset, with their assignments, and back at the next start', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setInsert('master', 0, { type: 'drive', params: { driveDb: 9 } })
    rack.setInsert('reverb', 1, { type: 'eq', params: { highDb: -6 } })
    const MASTER_DRIVE = { kind: 'insert', engine: 'master', slot: 0, param: 'driveDb' } as const
    rack.assign({ source: { kind: 'macro', index: 1 }, target: MASTER_DRIVE, depth: 0.5 })
    expect(store.mix().inserts.master[0]).toMatchObject({ type: 'drive', bypass: false })
    expect(store.mix().inserts.master[0]?.params.driveDb).toBe(9)
    expect(store.mix().inserts.reverb[1]?.params.highDb).toBe(-6)
    // The assignment is global, like the chain it is on.
    expect(store.mix().modulation.assignments).toEqual([
      { source: { kind: 'macro', index: 1 }, target: MASTER_DRIVE, depth: 0.5 },
    ])
    // No engine's block holds any of it, and no preset is dirtied by it.
    for (const engine of ENGINE_IDS) {
      expect(store.effects(engine).inserts.every((insert) => insert === null)).toBe(true)
      expect(store.effects(engine).assignments).toEqual([])
    }
    // A preset load or an Init on any engine leaves the bus chains alone.
    await rack.execute({ op: 'presets', action: 'init' })
    expect(rack.inserts().master[0]?.type).toBe('drive')
    rack.moveInsert('master', 0, 2)
    expect(store.mix().inserts.master.map((insert) => insert?.type ?? null)).toEqual([
      null,
      null,
      'drive',
      null,
    ])
    await store.flush()
    // The next start: a new rack on a store opened from the same files.
    const again = makeRack({ store: await openStore() })
    expect(again.inserts().master.map((insert) => insert?.type ?? null)).toEqual([
      null,
      null,
      'drive',
      null,
    ])
    expect(again.inserts().reverb[1]?.params.highDb).toBe(-6)
    expect(again.modulation().assignments.map((a) => a.target)).toEqual([
      { ...MASTER_DRIVE, slot: 2 },
    ])
    rack.clearInsert('master', 2)
    rack.clearInsert('reverb', 1)
    expect(store.mix().inserts.master.every((insert) => insert === null)).toBe(true)
  })

  it('toBench is the mix’s: stored with the strip, sent to it, restored by a second rack, and no preset moves it (#237)', async () => {
    const store = await openStore()
    const { rack, port } = playing({ store })
    port.sent.length = 0
    expect(rack.setStrip('fm', { toBench: 0.75 }).toBench).toBe(0.75)
    expect(port.sent).toContainEqual({
      op: '/n_set',
      nodeId: stripNodeId('fm'),
      params: expect.objectContaining({ toBench: 0.75 }),
    })
    expect(store.mix().strips.fm.toBench).toBe(0.75)
    expect(store.effects('fm').sends).toEqual({ reverb: 0, delay: 0, drive: 0 })
    expect(() => rack.setStrip('fm', { toBench: 1.5 })).toThrow()
    await rack.execute({ op: 'presets', action: 'init' })
    expect(rack.strips().fm.toBench).toBe(0.75)
    await store.flush()
    // The next start: a new rack on a store opened from the same files.
    const again = playing({ store: await openStore() })
    expect(again.rack.strips().fm.toBench).toBe(0.75)
    const strip = again.port.sent.find(
      (s): s is Extract<typeof s, { op: '/n_set' }> =>
        s.op === '/n_set' && s.nodeId === stripNodeId('fm'),
    )
    expect(strip?.params).toMatchObject({ toBench: 0.75 })
  })

  it('every mix and effects setter writes through to the store, each to its part, and on disk after a flush', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setStrip('fm', { levelDb: -6, sendReverb: 0.4 })
    rack.setInsert('fm', 0, { type: 'drive', params: { driveDb: 20 } })
    rack.setReverb({ type: 'gverb' })
    rack.setDelay({ division: '1/4' })
    rack.setLfo(1, { shape: 'saw' })
    rack.setFollower({ engine: 'fm' })
    rack.setMacro(2, 0.7)
    const global = rack.assign({
      source: { kind: 'macro', index: 0 },
      target: FM_LEVEL,
      depth: 0.5,
    })
    rack.assign({ source: { kind: 'lfo', index: 1 }, target: FM_INDEX, depth: 0.2 })
    rack.learnMidi({ kind: 'macro', index: 2 })
    rack.controlChange(1, 20, 0)

    expect(store.mix().strips.fm).toEqual({
      levelDb: -6,
      pan: 0,
      mute: false,
      solo: false,
      toBench: 0,
    })
    expect(store.effects('fm').sends).toEqual({ reverb: 0.4, delay: 0, drive: 0 })
    expect(store.effects('fm').inserts[0]).toMatchObject({ type: 'drive', bypass: false })
    expect(store.effects('fm').inserts[0]?.params.driveDb).toBe(20)
    expect(store.mix().returns.reverb.type).toBe('gverb')
    expect(store.mix().returns.delay.division).toBe('1/4')
    expect(store.mix().modulation.lfos[1]?.shape).toBe('saw')
    expect(store.mix().modulation.follower.engine).toBe('fm')
    expect(store.mix().modulation.macros[2]).toBe(0.7)
    expect(store.mix().modulation.assignments).toEqual([
      { source: { kind: 'macro', index: 0 }, target: FM_LEVEL, depth: 0.5 },
    ])
    expect(store.effects('fm').assignments).toEqual([
      { source: { kind: 'lfo', index: 1 }, target: FM_INDEX, depth: 0.2 },
    ])
    expect(store.mix().midi).toEqual([
      { channel: 1, controller: 20, target: { kind: 'macro', index: 2 } },
    ])

    rack.unassign(global.id)
    expect(store.mix().modulation.assignments).toEqual([])
    rack.unlearnMidi({ kind: 'macro', index: 2 })
    expect(store.mix().midi).toEqual([])
    rack.moveInsert('fm', 0, 3)
    expect(store.effects('fm').inserts.map((insert) => insert?.type ?? null)).toEqual([
      null,
      null,
      null,
      'drive',
    ])
    rack.clearInsert('fm', 3)
    expect(store.effects('fm').inserts).toEqual([null, null, null, null])
    await store.flush()

    const again = makeRack({ store: await openStore() })
    const state = again.snapshot()
    expect(state.strips.fm).toMatchObject({ levelDb: -6, sendReverb: 0.4 })
    expect(state.returns.reverb.type).toBe('gverb')
    expect(state.modulation.macros[2]).toBe(0.7)
    expect(withoutIds(state.modulation.assignments)).toEqual([
      { source: { kind: 'lfo', index: 1 }, target: FM_INDEX, depth: 0.2 },
    ])
    expect(state.midiLearn.mappings).toEqual([])
  })

  it('the velocity curve syncs to the store and comes back with a new rack (#168)', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setVelocityCurve({ curve: 'fixed', fixed: 70 })
    // The soft pedal's depth (#169) rides in the same part.
    rack.setVelocityCurve({ softDepth: 0.3 })
    const kept = { curve: 'fixed', fixed: 70, softDepth: 0.3 }
    expect(store.mix().velocity).toEqual(kept)
    expect(() => rack.setVelocityCurve({ curve: 'fixed', fixed: 200 })).toThrow()
    expect(() => rack.setVelocityCurve({ softDepth: 0 })).toThrow()
    expect(store.mix().velocity).toEqual(kept)
    await store.flush()

    const again = makeRack({ store: await openStore() })
    expect(again.snapshot().velocityCurve).toEqual(kept)
  })

  it('the metronome syncs to the store and comes back with a second rack from the same files (#133)', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    expect(rack.metronome).toEqual({ on: false, level: -12 })
    expect(rack.snapshot().metronome).toEqual({ on: false, level: -12 })
    rack.setMetronome({ on: true })
    rack.setMetronome({ level: -20 })
    const kept = { on: true, level: -20 }
    expect(store.mix().metronome).toEqual(kept)
    expect(() => rack.setMetronome({ level: 5 })).toThrow()
    expect(() => rack.setMetronome({ level: -60 })).toThrow()
    expect(() => rack.setMetronome({ loud: true } as never)).toThrow()
    expect(store.mix().metronome).toEqual(kept)
    expect(rack.metronome).toEqual(kept)
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(disk.mix.metronome).toEqual(kept)
    expect(disk.version).toBe(1)
    rack.dispose()
    await store.dispose()

    const again = makeRack({ store: await openStore() })
    expect(again.metronome).toEqual(kept)
    expect(again.snapshot().metronome).toEqual(kept)
  })

  it('the metronome is written only off its defaults and merged on its own part; an old file is read and left untouched (#133)', async () => {
    const stored = JSON.stringify({
      version: 1,
      activeEngine: 'fm',
      mix: { velocity: { curve: 'hard' } },
    })
    await writeFile(join(dir, STATE_FILE), stored, 'utf8')
    const store = await openStore()
    const rack = makeRack({ store })
    expect(rack.metronome).toEqual({ on: false, level: -12 })
    expect(rack.snapshot().velocityCurve.curve).toBe('hard')
    await store.flush()
    // Restoring wrote nothing.
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(stored)

    rack.setMetronome({ on: true })
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(disk.mix.metronome).toEqual({ on: true, level: -12 })
    expect(disk.mix.velocity.curve).toBe('hard')
    // Back to the defaults: the part leaves the file.
    rack.setMetronome({ on: false })
    await store.flush()
    const back = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(back.mix.metronome).toBeUndefined()
  })

  it('a refused patch writes nothing', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    expect(() => rack.setStrip('fm', { levelDb: 99 })).toThrow()
    expect(() => rack.setInsert('fm', 0, { type: 'drive', params: { driveDb: 999 } })).toThrow()
    expect(() =>
      rack.assign({
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'physical', param: 'model' },
        depth: 1,
      }),
    ).toThrow()
    expect(store.mix()).toEqual(EngineStore.inMemory().mix())
    expect(store.effects('fm')).toEqual(EngineStore.inMemory().effects('fm'))
  })

  it('loading a preset restores its block through the live holders and never moves the mix', async () => {
    const store = await openStore()
    const { rack, port } = playing({ store })
    rack.setStrip('subtractive', { levelDb: -12, pan: -0.5, mute: true, sendReverb: 0.9 })
    rack.setInsert('subtractive', 1, { type: 'drive' })
    rack.setReverb({ size: 0.9 })
    rack.setMacro(0, 0.3)
    rack.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'param', engine: 'subtractive', param: 'res' },
      depth: 0.5,
    })
    const kept = rack.assign({ source: { kind: 'macro', index: 0 }, target: FM_LEVEL, depth: 0.5 })
    port.sent.length = 0
    const { state } = await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    expect(state.inserts.subtractive.map((insert) => insert?.type ?? null)).toEqual([
      'chorus',
      null,
      null,
      null,
    ])
    expect(state.strips.subtractive).toEqual({
      levelDb: -12,
      pan: -0.5,
      mute: true,
      solo: false,
      sendReverb: 0.35,
      sendDelay: 0,
      sendDrive: 0,
      toBench: 0,
    })
    expect(state.returns.reverb.size).toBe(0.9)
    expect(state.modulation.macros[0]).toBe(0.3)
    // The assignment onto the engine's res went with the old processing; the mix's stayed.
    expect(state.modulation.assignments).toEqual([kept])
    expect(state.presets.subtractive).toEqual({ name: 'Warm Pad', factory: true, dirty: false })
    // The live strip heard the new send, at its old level and pan, still muted.
    const strip = port.sent.find(
      (s): s is Extract<typeof s, { op: '/n_set' }> =>
        s.op === '/n_set' && s.nodeId === stripNodeId('subtractive'),
    )
    expect(strip?.params).toEqual({
      levelDb: -12,
      pan: -0.5,
      on: 0,
      sendReverb: 0.35,
      sendDelay: 0,
      sendDrive: 0,
      toBench: 0,
    })
    expect(store.effects('subtractive').inserts[0]?.type).toBe('chorus')
    expect(store.effects('subtractive').sends).toEqual({ reverb: 0.35, delay: 0, drive: 0 })
  })

  it('an effects change marks the preset dirty; a strip level, the returns or the mix never do', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    rack.setStrip('subtractive', { levelDb: -3, pan: 0.2, mute: true })
    rack.setReverb({ size: 0.2 })
    rack.setLfo(0, { rateHz: 5 })
    rack.assign({ source: { kind: 'lfo', index: 0 }, target: FM_LEVEL, depth: 0.5 })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(false)
    rack.setInsert('subtractive', 0, { bypass: true })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(true)
    rack.setInsert('subtractive', 0, { bypass: false })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(false)
    rack.setStrip('subtractive', { sendReverb: 0.5 })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(true)
    rack.setStrip('subtractive', { sendReverb: 0.35 })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(false)
    rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.1 })
    expect(rack.snapshot().presets.subtractive.dirty).toBe(true)
  })

  it('a factory preset’s assignment comes in with an id and plays the mix’s LFO; Morph Pad sweeps its position', async () => {
    const rack = makeRack({ store: await openStore() })
    rack.select('wavetable')
    rack.setLfo(0, { shape: 'triangle', rateHz: 0.2 })
    const { state } = await rack.execute({ op: 'presets', action: 'load', name: 'Morph Pad' })
    expect(withoutIds(state.modulation.assignments)).toEqual([
      {
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'wavetable', param: 'position' },
        depth: 0.3,
      },
    ])
    expect(state.modulation.lfos[0]).toEqual({ shape: 'triangle', rateHz: 0.2, sync: null })
    expect(state.strips.wavetable.sendReverb).toBe(0.3)
  })

  it('save keeps the block in the user preset; Init empties it through the holders', async () => {
    const store = await openStore()
    const { rack, port } = playing({ store })
    rack.setInsert('subtractive', 0, { type: 'tape' })
    rack.setStrip('subtractive', { sendDelay: 0.25 })
    rack.assign({ source: { kind: 'macro', index: 1 }, target: CUTOFF, depth: -0.3 })
    await rack.execute({ op: 'presets', action: 'save', name: 'Taped' })
    const saved = store.presets('subtractive').user[0]
    expect(saved?.effects.inserts[0]?.type).toBe('tape')
    expect(saved?.effects.sends).toEqual({ reverb: 0, delay: 0.25, drive: 0 })
    expect(saved?.effects.assignments).toEqual([
      { source: { kind: 'macro', index: 1 }, target: CUTOFF, depth: -0.3 },
    ])
    expect(rack.snapshot().presets.subtractive.dirty).toBe(false)

    port.sent.length = 0
    const { state } = await rack.execute({ op: 'presets', action: 'init' })
    expect(state.inserts.subtractive).toEqual([null, null, null, null])
    expect(state.strips.subtractive.sendDelay).toBe(0)
    expect(state.modulation.assignments).toEqual([])
    expect(store.effects('subtractive')).toEqual(EngineStore.inMemory().effects('subtractive'))

    const { state: back } = await rack.execute({ op: 'presets', action: 'load', name: 'Taped' })
    expect(back.inserts.subtractive[0]?.type).toBe('tape')
    expect(back.strips.subtractive.sendDelay).toBe(0.25)
    expect(withoutIds(back.modulation.assignments)).toEqual([
      { source: { kind: 'macro', index: 1 }, target: CUTOFF, depth: -0.3 },
    ])
  })

  it('a new insert type with no tree drops the assignments onto params it lacks, in the holders and the store alike', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setInsert('fm', 0, { type: 'chorus' })
    rack.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'insert', engine: 'fm', slot: 0, param: 'depthMs' },
      depth: 0.5,
    })
    const kept = rack.assign({
      source: { kind: 'lfo', index: 1 },
      target: { kind: 'insert', engine: 'fm', slot: 0, param: 'mix' },
      depth: 0.5,
    })
    rack.setInsert('fm', 0, { type: 'phaser' })
    expect(rack.snapshot().modulation.assignments).toEqual([kept])
    expect(store.effects('fm').assignments).toEqual([
      {
        source: { kind: 'lfo', index: 1 },
        target: { kind: 'insert', engine: 'fm', slot: 0, param: 'mix' },
        depth: 0.5,
      },
    ])
  })

  it('an insert the tree cannot build is left out of the loaded block — never the insert from before', async () => {
    const store = await openStore()
    const { rack, port } = playing({ store })
    rack.setInsert('subtractive', 0, { type: 'phaser' })
    await rack.execute({ op: 'presets', action: 'save', name: 'Phased' })
    await rack.execute({ op: 'presets', action: 'load', name: 'Warm Pad' })
    expect(rack.snapshot().inserts.subtractive[0]?.type).toBe('chorus')
    port.synthDefFailures.push({ def: 'usyn-insert-phaser', error: 'no such UGen' })
    const { state } = await rack.execute({ op: 'presets', action: 'load', name: 'Phased' })
    expect(state.inserts.subtractive[0]).toBeNull()
    expect(store.effects('subtractive').inserts[0]).toBeNull()
    expect(state.presets.subtractive).toEqual({ name: 'Phased', factory: false, dirty: true })
  })

  it('a dormant MIDI mapping and the hardware setup survive a preset load', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.setInsert('subtractive', 0, { type: 'drive' })
    rack.learnMidi({ kind: 'insert', engine: 'subtractive', slot: 0, param: 'driveDb' })
    rack.controlChange(1, 21, 0)
    await rack.execute({ op: 'presets', action: 'load', name: 'Acid Bass' })
    expect(rack.snapshot().inserts.subtractive[0]).toBeNull()
    expect(rack.snapshot().midiLearn.mappings).toHaveLength(1)
    expect(store.mix().midi).toHaveLength(1)
  })
})

describe('the sequencer’s bank is store-backed (#131)', () => {
  const noteStep = (note: number) => ({
    notes: [{ note, velocity: 100, gate: 0.5 }],
    probability: 1,
    nudge: 0,
  })

  /** The empty bank's pattern with `engine`'s track holding `steps`. */
  function patternWith(rack: EngineRack, slot: number, steps: ReturnType<typeof noteStep>[]) {
    const pattern = rack.sequencer.patternAt(slot)
    return {
      ...pattern,
      tracks: { ...pattern.tracks, fm: { ...pattern.tracks.fm, steps } },
    }
  }

  it('every setter writes the bank through to the store, and a second rack from the same files has it; the live slot is not stored', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.sequencer.setPatternAt(2, patternWith(rack, 2, [noteStep(60)]))
    rack.sequencer.setChain({ links: [{ pattern: 2, repeats: 3 }], loop: true })
    rack.sequencer.queue(2)
    expect(rack.sequencer.current).toBe(2)
    rack.sequencer.setPattern(patternWith(rack, 2, [noteStep(60), noteStep(64)]))
    rack.sequencer.setBank({
      ...rack.sequencer.bank,
      patterns: rack.sequencer.bank.patterns.map((held, at) =>
        at === 7 ? patternWith(rack, 7, [noteStep(70)]) : held,
      ),
    })
    expect(store.sequencer()).toEqual(rack.sequencer.bank)
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(disk.version).toBe(1)
    expect(Object.keys(disk.sequencer).sort()).toEqual(['chain', 'patterns'])
    rack.dispose()
    await store.dispose()

    const second = makeRack({ store: await openStore() })
    expect(second.sequencer.bank).toEqual(rack.sequencer.bank)
    expect(second.sequencer.chain.links).toEqual([{ pattern: 2, repeats: 3 }])
    // The live slot, the queue, the chain's place and the transport are never stored.
    expect(second.sequencer.current).toBe(0)
    expect(second.sequencer.queued).toBeNull()
    expect(second.sequencer.chainPosition).toBeNull()
    expect(second.sequencer.playing).toBe(false)
    expect(second.recorder.recordArmed).toBe(false)
  })

  it('opening a rack on a file from before, or on a stored bank, writes nothing', async () => {
    const stored = JSON.stringify({ version: 1, activeEngine: 'fm' })
    await writeFile(join(dir, STATE_FILE), stored, 'utf8')
    const store = await openStore()
    makeRack({ store })
    await store.flush()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(stored)

    const first = makeRack({ store })
    first.sequencer.setPatternAt(1, patternWith(first, 1, [noteStep(50)]))
    await store.flush()
    const written = await readFile(join(dir, STATE_FILE), 'utf8')
    const store2 = await openStore()
    makeRack({ store: store2 })
    await store2.flush()
    expect(await readFile(join(dir, STATE_FILE), 'utf8')).toBe(written)
  })

  it('a bank restored with a lock on a param the catalog dropped keeps its step', async () => {
    const empty = new EngineRack({ nodeIds: new MonotonicAllocator(1000, 9999), synthDefs: [] })
    const pattern = patternWith(empty, 0, [
      {
        ...noteStep(55),
        locks: [
          { param: 'index', value: 3 },
          { param: 'gone', value: 1 },
        ],
      } as never,
    ])
    empty.dispose()
    const bank = { patterns: [pattern], chain: { links: [], loop: true } }
    await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1, sequencer: bank }), 'utf8')
    const rack = makeRack({ store: await openStore() })
    const step = rack.sequencer.patternAt(0).tracks.fm.steps[0]
    expect(step?.notes[0]?.note).toBe(55)
    expect(step?.locks).toEqual([{ param: 'index', value: 3 }])
  })

  it('step entry and a recorded note reach the store', async () => {
    const store = await openStore()
    const { rack } = playing({ store })
    rack.select('fm')
    rack.recorder.holdStep('fm', 2)
    rack.noteOn(62, 90, 'kbd')
    const step = store.sequencer().patterns[0]?.tracks.fm.steps[2]
    expect(step?.notes.map((held) => held.note)).toEqual([62])
    await store.flush()
    const disk = JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))
    expect(disk.sequencer.patterns[0].tracks.fm.steps[2].notes[0].note).toBe(62)
  })

  it('named pattern sets: save, list, load, overwrite and delete through the rack', async () => {
    const store = await openStore()
    const rack = makeRack({ store })
    rack.sequencer.setPatternAt(0, patternWith(rack, 0, [noteStep(60)]))
    const saved = rack.sequencer.bank
    expect(await rack.patternSets()).toEqual([])
    await rack.savePatternSet('Verse')
    rack.sequencer.setPatternAt(0, patternWith(rack, 0, [noteStep(72)]))
    await rack.savePatternSet('Chorus')
    expect((await rack.patternSets()).map((set) => set.name)).toEqual(['Verse', 'Chorus'])
    rack.sequencer.queue(4)
    await rack.loadPatternSet('verse')
    expect(rack.sequencer.bank).toEqual(saved)
    // The load went through setBank and synced; the live slot stayed.
    expect(store.sequencer()).toEqual(saved)
    expect(rack.sequencer.current).toBe(4)
    await rack.savePatternSet('VERSE')
    expect((await rack.patternSets()).map((set) => set.name)).toEqual(['VERSE', 'Chorus'])
    await rack.deletePatternSet('chorus')
    expect((await rack.patternSets()).map((set) => set.name)).toEqual(['VERSE'])
    await expect(rack.loadPatternSet('nope')).rejects.toThrow(/no pattern set/)
    await store.flush()
    rack.dispose()
    await store.dispose()
    const second = makeRack({ store: await openStore() })
    expect((await second.patternSets()).map((set) => set.name)).toEqual(['VERSE'])
    await second.loadPatternSet('verse')
    expect(second.sequencer.bank).toEqual(saved)
  })
})
