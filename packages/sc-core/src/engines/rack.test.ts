import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { ARP_START_LEAD_MS } from '../perform/arp.js'
import { type ClockTimers, PerformanceClock } from '../perform/clock.js'
import { MAX_SCHEDULED_BUNDLES } from '../perform/scheduler.js'
import { SEQUENCER_START_LEAD_MS } from '../perform/sequencer.js'
import { BufnumAllocator, engineBusFor, MonotonicAllocator } from '../server/allocators.js'
import {
  CLICK_GROUP,
  createSessionBuses,
  ENGINES_GROUP,
  engineGroupId,
  MASTER_INSERTS_GROUP,
  MODULATION_GROUP,
  RETURNS_GROUP,
  STRIPS_GROUP,
  stripNodeId,
  stripNodeIds,
} from '../server/layout.js'
import { type BufferInfo, nSetMessage, sNewMessage } from '../server/sc-server.js'
import type { RecordingResult, RecordOptions, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { defaultParams, ENGINE_IDS, type EngineId, getEngine } from './catalog.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import { DEFAULT_MIDI_LEARN } from './mix/midi-learn.js'
import { DEFAULT_MODULATION } from './mix/modulation.js'
import { DEFAULT_RETURNS } from './mix/returns.js'
import { DEFAULT_STRIP, defaultStrips, stripControls } from './mix/strip.js'
import { DEFAULT_VELOCITY_CURVE } from './mix/velocity-curve.js'
import { DEFAULT_ARP_SETTINGS } from './perform/arp.js'
import {
  EMPTY_STEP,
  emptyPattern,
  type Pattern,
  type Step,
  type StepNote,
  type Track,
} from './perform/pattern.js'
import {
  ARP_SOURCE,
  EngineRack,
  type EngineRackOptions,
  type InstallContext,
  isPreparing,
  MAX_VOICE_AMP,
  midiToFreq,
  RACK_EVENT_WINDOW_MS,
  type RackPort,
  type RackState,
  type RackVoice,
  velocityToAmp,
} from './rack.js'
import type { SynthDefFailure } from './synthdefs.js'
import { trackSource } from './track-source.js'

/**
 * EngineRack against a FakePort: the slice of ScSession the rack drives, with
 * the session's events driven by hand and every fast-path send recorded — no
 * sockets, no SC. Node ids count from 1000 so expectations stay readable.
 */

type Sent =
  | {
      readonly op: '/s_new'
      readonly def: string
      readonly nodeId: number
      readonly addAction: number
      readonly target: number
      readonly params: Record<string, number>
    }
  | { readonly op: '/n_set'; readonly nodeId: number; readonly params: Record<string, number> }
  | { readonly op: '/n_free'; readonly nodeId: number }

const MOD_DEFS = new Set(['usyn-lfo', 'usyn-follower', 'usyn-macro', 'usyn-assign'])

class FakePort extends TypedEmitter<ScSessionEvents> implements RackPort {
  state: SessionState = 'idle'
  synthDefFailures: readonly SynthDefFailure[] = []
  readonly sent: Sent[] = []
  /** The `/n_set`s to channel strip nodes (#88), apart: every generation sends all seven. */
  readonly stripSent: Sent[] = []
  /** The returns' (#91) and the modulation's (#92) traffic, apart: every generation spawns them. */
  readonly returnSent: Sent[] = []
  readonly modSent: Sent[] = []
  readonly #modNodes = new Set<number>()
  readonly returnBundles: { timetag: bigint; messages: readonly OscMessage[] }[] = []
  readonly modBundles: { timetag: bigint; messages: readonly OscMessage[] }[] = []
  readonly #returnNodes = new Set<number>()
  readonly recordings: RecordOptions[] = []

  sNew(
    def: string,
    nodeId: number,
    addAction: number,
    target: number,
    params: Record<string, number> = {},
  ): void {
    this.#assertReady()
    const to = def.startsWith('usyn-return-')
      ? this.returnSent
      : MOD_DEFS.has(def)
        ? this.modSent
        : this.sent
    if (to === this.returnSent) this.#returnNodes.add(nodeId)
    if (to === this.modSent) this.#modNodes.add(nodeId)
    to.push({ op: '/s_new', def, nodeId, addAction, target, params: { ...params } })
  }

  nSet(nodeId: number, params: Record<string, number>): void {
    this.#assertReady()
    const to = stripNodeIds().includes(nodeId)
      ? this.stripSent
      : this.#returnNodes.has(nodeId)
        ? this.returnSent
        : this.#modNodes.has(nodeId)
          ? this.modSent
          : this.sent
    to.push({ op: '/n_set', nodeId, params: { ...params } })
  }

  nFree(nodeId: number): void {
    this.#assertReady()
    const to = this.#returnNodes.has(nodeId)
      ? this.returnSent
      : this.#modNodes.has(nodeId)
        ? this.modSent
        : this.sent
    to.push({ op: '/n_free', nodeId })
  }

  /** Every bundle sent, in order (one datagram each). */
  readonly bundles: { timetag: bigint; messages: readonly OscMessage[] }[] = []

  /** Set: the next sendBundle throws it (scsynth's queue full, a packet over the UDP ceiling). */
  bundleError: Error | null = null

  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    this.#assertReady()
    if (this.bundleError) throw this.bundleError
    const returns = messages.every(
      (m) => m.address === '/n_free' && this.#returnNodes.has(m.args[0] as number),
    )
    const mod = messages.every(
      (m) =>
        m.address === '/n_map' ||
        (m.address === '/n_free' && this.#modNodes.has(m.args[0] as number)),
    )
    ;(returns ? this.returnBundles : mod ? this.modBundles : this.bundles).push({
      timetag,
      messages,
    })
    return 1
  }

  /** Every buffer command, in order; each gets its `/done` at once. */
  readonly buffers: OscMessage[] = []
  /** The session's bufnums for its scsynth: a fresh set for each new scsynth, as the session keeps them. */
  bufnums = new BufnumAllocator()
  /** The session's buses for its scsynth (stereo out): engine buses 257, 259, … */
  buses = createSessionBuses(2)
  /** Insert node ids for this scsynth (#90); from 5000 so expectations stay readable. */
  effectNodeIds = new MonotonicAllocator(5000, 5999)

  async bufferCommand(msg: OscMessage): Promise<void> {
    this.#assertReady()
    this.buffers.push(msg)
  }

  /** No resource dir and no audio dir: the sample engines stay unplayable (sampler.test.ts plays them). */
  readonly audioDir = '/nonexistent/usyn-audio'
  readonly resourceDir: string | null = null

  async bufferInfo(bufnum: number): Promise<BufferInfo> {
    return { bufnum, frames: 0, channels: 0, sampleRate: 0 }
  }

  /** Starts "recording" at once, and finishes `seconds` later (fake timers). */
  record(opts: RecordOptions): Promise<RecordingResult> {
    this.recordings.push(opts)
    opts.onStarted?.()
    return new Promise((resolve) => {
      setTimeout(
        () => resolve({ path: '/tmp/capture.wav', seconds: opts.seconds, analysis: SILENT }),
        opts.seconds * 1000,
      )
    })
  }

  setState(state: SessionState): void {
    if (state === 'ready' && this.state !== 'ready') {
      this.bufnums = new BufnumAllocator()
      this.buses = createSessionBuses(2)
      this.effectNodeIds = new MonotonicAllocator(5000, 5999)
    }
    this.state = state
    this.emit('state', state)
  }

  /** scsynth's `/n_end`, as the session forwards it. */
  endNode(nodeId: number): void {
    this.emit('nodeEnd', nodeId)
  }

  /** What `/g_queryTree` finds in a group: the test puts strays here. */
  readonly tree = new Map<number, { node: number; def: string }[]>()
  /** Every group the rack asked for, in order. */
  readonly treeQueries: number[] = []
  treeError: Error | null = null

  async synthsIn(group: number): Promise<readonly { node: number; def: string }[]> {
    this.treeQueries.push(group)
    if (this.treeError) throw this.treeError
    return this.tree.get(group) ?? []
  }

  /** The tree's `usyn-master` (a CmdPeriod's rebuilt tree has a new one). */
  masterNodeId: number | null = 1000

  /** Every master section patch the rack sent (#89, #95), in order. */
  readonly masterSections: MasterPatch[] = []

  setMasterSection(patch: MasterPatch): MasterSection {
    this.masterSections.push({ ...patch })
    return { ...DEFAULT_MASTER_SECTION, ...patch }
  }

  master(nodeId = 1000): void {
    this.masterNodeId = nodeId
    this.emit('master', nodeId)
  }

  /** scsynth's `/n_go`, as the session forwards it. */
  startNode(nodeId: number): void {
    this.emit('nodeGo', nodeId)
  }

  spawns(): Extract<Sent, { op: '/s_new' }>[] {
    return this.sent.filter((s): s is Extract<Sent, { op: '/s_new' }> => s.op === '/s_new')
  }

  sets(): Extract<Sent, { op: '/n_set' }>[] {
    return this.sent.filter((s): s is Extract<Sent, { op: '/n_set' }> => s.op === '/n_set')
  }

  #assertReady(): void {
    if (this.state !== 'ready') throw new Error(`session is ${this.state}, not ready`)
  }
}

const SILENT = {
  durationSeconds: 0,
  sampleRate: 48000,
  channels: 2,
  peak: 0,
  peakDb: Number.NEGATIVE_INFINITY,
  rms: 0,
  rmsDb: Number.NEGATIVE_INFINITY,
  clipped: false,
  silent: true,
  f0Hz: null,
}

const GROUP: Record<EngineId, number> = Object.fromEntries(
  ENGINE_IDS.map((id) => [id, engineGroupId(id)]),
) as Record<EngineId, number>
const ADD_TO_TAIL = 1
const RELEASE = { gate: 0 }
const STEAL = { gate: -1.02 }

let racks: EngineRack[]

beforeEach(() => {
  racks = []
})

afterEach(() => {
  for (const rack of racks) rack.dispose()
  vi.useRealTimers()
})

function makeRack(opts: EngineRackOptions = {}): EngineRack {
  const rack = new EngineRack({ nodeIds: new MonotonicAllocator(1000, 9999), ...opts })
  racks.push(rack)
  return rack
}

function readyPort(): FakePort {
  const port = new FakePort()
  port.state = 'ready'
  return port
}

/** A rack attached to a ready FakePort. */
function playing(opts: EngineRackOptions = {}): { rack: EngineRack; port: FakePort } {
  const rack = makeRack(opts)
  const port = readyPort()
  rack.attach(port)
  return { rack, port }
}

const subtractiveDefaults = () => defaultParams(getEngine('subtractive'))
const voiceStates = (rack: EngineRack) =>
  rack.snapshot().voices.map((v) => [v.engine, v.nodeId, v.state])

describe('EngineRack: knobs while SC is off', () => {
  it('stores clamped params with no session and sends nothing', () => {
    const rack = makeRack()
    expect(rack.setParams({ cutoff: 99_999, res: -1 })).toEqual({ cutoff: 18_000, res: 0 })
    expect(rack.snapshot().params.subtractive).toMatchObject({ cutoff: 18_000, res: 0 })
    expect(rack.snapshot().params.fm).toEqual(defaultParams(getEngine('fm')))
  })

  it('rounds int, toggle and choice params', () => {
    const rack = makeRack()
    expect(rack.setParams({ model: 1.6 }, 'physical')).toEqual({ model: 2 })
    expect(rack.setParams({ loop: 0.4 }, 'sampler')).toEqual({ loop: 0 })
  })

  it('rejects an unknown param — or a reserved control — without storing any of the change', () => {
    const rack = makeRack()
    expect(() => rack.setParams({ cutoff: 500, wobble: 1 })).toThrow(/subtractive.*wobble/)
    expect(() => rack.setParams({ gate: 0 })).toThrow(/gate/)
    expect(() => rack.setParams({ cutoff: Number.NaN })).toThrow(/finite/)
    expect(rack.snapshot().params.subtractive.cutoff).toBe(subtractiveDefaults().cutoff)
  })

  it('rejects an unknown engine', () => {
    const rack = makeRack()
    expect(() => rack.select('theremin' as EngineId)).toThrow(/theremin/)
    expect(() => rack.setParams({ cutoff: 1 }, 'theremin' as EngineId)).toThrow(/theremin/)
    expect(rack.snapshot().activeEngine).toBe('subtractive')
  })

  it('selects engines, sets bend, mod and the pedal while SC is off', () => {
    const rack = makeRack()
    rack.select('fm')
    rack.bend(0.5)
    rack.mod(0.25)
    rack.sustain(true)
    expect(rack.snapshot()).toMatchObject({
      activeEngine: 'fm',
      bend: 0.5,
      mod: 0.25,
      sustain: true,
    })
  })

  it('names the active engine without building a snapshot', () => {
    const rack = makeRack()
    expect(rack.activeEngine).toBe('subtractive')
    rack.select('granular')
    expect(rack.activeEngine).toBe('granular')
  })

  it('drops notes while SC is off: every engine reports why', () => {
    const rack = makeRack()
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    const { voices, unavailable } = rack.snapshot()
    expect(voices).toEqual([])
    for (const id of ENGINE_IDS) expect(unavailable[id]).toMatch(/not running/)
  })
})

describe('EngineRack: attach', () => {
  it('attaching to a ready session plays at once, with the params set while SC was off', () => {
    const rack = makeRack()
    rack.setParams({ cutoff: 640, sub: 0 })
    const port = readyPort()
    rack.attach(port)
    expect(rack.noteOn(57, 127, 'kbd')).toBe(1000)
    expect(port.sent).toEqual([
      {
        op: '/s_new',
        def: 'usyn-subtractive',
        nodeId: 1000,
        addAction: ADD_TO_TAIL,
        target: GROUP.subtractive,
        params: {
          ...subtractiveDefaults(),
          cutoff: 640,
          sub: 0,
          freq: 220,
          amp: MAX_VOICE_AMP,
          glide: 0,
          glideFrom: 0,
          bend: 0,
          mod: 0,
          out: 257, // the engine's private bus (#87)
        },
      },
    ])
  })

  it('attaching to a booting session waits for ready', () => {
    const rack = makeRack()
    const port = new FakePort()
    port.state = 'booting'
    rack.attach(port)
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    port.setState('ready')
    expect(rack.noteOn(60, 100, 'kbd')).toBe(1000)
    expect(port.spawns()).toHaveLength(1)
  })

  it('a second attach moves the rack to the new session', () => {
    const { rack, port: first } = playing()
    const second = readyPort()
    rack.attach(second)
    expect(first.listenerCount('state')).toBe(0)
    expect(first.listenerCount('nodeEnd')).toBe(0)
    rack.noteOn(60, 100, 'kbd')
    expect(first.sent).toEqual([])
    expect(second.spawns()).toHaveLength(1)
  })

  it('detach stops listening and sending, and keeps the knobs', () => {
    const { rack, port } = playing()
    rack.setParams({ cutoff: 700 })
    rack.detach()
    expect(port.listenerCount('state')).toBe(0)
    expect(port.listenerCount('nodeEnd')).toBe(0)
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(rack.snapshot().params.subtractive.cutoff).toBe(700)
  })
})

/**
 * Stuck-note safety (D13): leaving a session whose scsynth is still running
 * must close every gate the rack opened there — after the detach the rack
 * neither hears that session's `/n_end` nor knows the voices, so a gate left
 * open would sustain forever.
 */
describe('EngineRack: leaving a live session releases its voices', () => {
  it('a second attach releases the notes still held on the first session', () => {
    const { rack, port: first } = playing()
    rack.noteOn(60, 100, 'kbd')
    const second = readyPort()
    rack.attach(second)
    expect(first.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(second.sent).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
  })

  it('re-attaching the first session finds nothing left to release', () => {
    const { rack, port: first } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.attach(readyPort())
    rack.attach(first)
    rack.noteOff(60, 'kbd')
    expect(first.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('detach releases held and pedal-sustained notes, and leaves released ones alone', () => {
    const { rack, port } = playing()
    rack.noteOn(59, 100, 'kbd')
    rack.noteOff(59, 'kbd') // released through its envelope already
    rack.noteOn(60, 100, 'kbd') // held
    rack.sustain(true)
    rack.noteOn(62, 100, 'midi:a')
    rack.noteOff(62, 'midi:a') // sustained by the pedal
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    rack.detach()
    expect(port.sets()).toEqual(
      [1000, 1001, 1002].map((nodeId) => ({
        op: '/n_set',
        nodeId,
        params: RELEASE,
      })),
    )
    expect(rack.snapshot().voices).toEqual([])
  })

  it('detach releases held notes in every engine', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.noteOn(60, 100, 'kbd')
    rack.select('fm')
    rack.noteOn(64, 100, 'kbd')
    rack.detach()
    expect(port.sets().map((s) => [s.nodeId, s.params.gate])).toEqual([
      [1000, 0],
      [1001, 0],
    ])
  })

  it('dispose with the session still ready releases the notes it holds', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.dispose()
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('a playNotes phrase cut off by a detach releases its sounding note and rejects', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing()
    const played = rack.playNotes([{ note: 57, velocity: 64, start: 0, duration: 0.5 }])
    played.catch(() => {})
    await vi.advanceTimersByTimeAsync(100)
    rack.detach()
    await expect(played).rejects.toThrow(/stopped/)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    await vi.advanceTimersByTimeAsync(1000)
    expect(port.sent).toHaveLength(2)
  })

  it('detach from a session that already left ready sends nothing (scsynth took the voices)', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    port.setState('crashed')
    rack.detach()
    expect(port.sets()).toEqual([])
  })
})

describe('EngineRack: notes', () => {
  it('maps velocity linearly onto amp, at most 0.3', () => {
    expect(MAX_VOICE_AMP).toBe(0.3)
    expect(velocityToAmp(127)).toBe(0.3)
    expect(velocityToAmp(1)).toBeCloseTo(0.3 / 127)
    const { rack, port } = playing()
    rack.noteOn(69, 64, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ freq: 440, amp: (0.3 * 64) / 127 })
  })

  it('the velocity curve shapes a MIDI input’s live notes and nothing else (#168)', async () => {
    const { rack, port } = playing()
    expect(rack.snapshot().velocityCurve).toEqual(DEFAULT_VELOCITY_CURVE)
    const { state } = await rack.execute({ op: 'velocityCurve', curve: 'hard' })
    expect(state.velocityCurve).toEqual({ curve: 'hard', fixed: 100, softDepth: 0.6 })
    const ampOf = (index: number) => port.spawns()[index]?.params.amp
    rack.noteOn(60, 64, 'midi:1')
    rack.noteOn(62, 64, 'typing')
    rack.noteOn(64, 64, 'mcp')
    rack.noteOn(65, 64, 'surface')
    // A scheduled note keeps what it sends, whatever its source.
    rack.scheduleNoteOn('subtractive', 67, 64, 'midi:1', 1_700_000_000_000.5)
    expect(ampOf(0)).toBe(velocityToAmp(32))
    for (const index of [1, 2, 3]) expect(ampOf(index)).toBe(velocityToAmp(64))
    expect(port.bundles.at(-1)?.messages[0]?.args).toContain(velocityToAmp(64))

    rack.setVelocityCurve({ curve: 'fixed', fixed: 20 })
    rack.noteOn(69, 127, 'midi:2')
    expect(ampOf(4)).toBe(velocityToAmp(20))
    // The fixed velocity is kept when the curve moves on, and the patch is checked whole.
    rack.setVelocityCurve({ curve: 'soft' })
    expect(rack.snapshot().velocityCurve).toEqual({ curve: 'soft', fixed: 20, softDepth: 0.6 })
    await expect(rack.execute({ op: 'velocityCurve', curve: 'fixed', fixed: 0 })).rejects.toThrow()
    expect(() => rack.setVelocityCurve({ curve: 'steep' } as never)).toThrow()
    expect(rack.snapshot().velocityCurve).toEqual({ curve: 'soft', fixed: 20, softDepth: 0.6 })
  })

  it('note-off releases the voice through its envelope (gate 0)', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'released']])
  })

  it('20 notes on the 16-voice engine: 4 forced releases, never more than 16 voices', () => {
    const { rack, port } = playing()
    for (let i = 0; i < 20; i++) rack.noteOn(40 + i, 10, 'kbd')
    expect(port.spawns()).toHaveLength(20)
    expect(port.sets()).toEqual(
      [1000, 1001, 1002, 1003].map((nodeId) => ({
        op: '/n_set',
        nodeId,
        params: STEAL,
      })),
    )
    const counted = rack.snapshot().voices.filter((v) => v.state !== 'stolen')
    expect(counted).toHaveLength(16)
    for (const nodeId of [1000, 1001, 1002, 1003]) port.endNode(nodeId)
    expect(rack.snapshot().voices).toHaveLength(16)
  })

  it('/n_end from the session removes the voice; ids it never spawned are ignored', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(62, 100, 'kbd')
    port.endNode(1) // sclang's default group
    port.endNode(GROUP.subtractive)
    port.endNode(1000)
    expect(voiceStates(rack)).toEqual([['subtractive', 1001, 'held']])
    // A CmdPeriod ends every node: the voices empty through /n_end alone.
    port.endNode(1001)
    port.master(1001)
    expect(rack.snapshot().voices).toEqual([])
    expect(rack.noteOn(64, 100, 'kbd')).toBe(1002)
  })

  it('held notes ring out across an engine switch and still end in their own engine', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.noteOn(60, 100, 'kbd')
    rack.select('fm')
    rack.noteOn(64, 100, 'kbd')
    expect(port.spawns().map((s) => [s.def, s.target])).toEqual([
      ['usyn-subtractive', GROUP.subtractive],
      ['usyn-fm', GROUP.fm],
    ])
    rack.noteOff(60, 'kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'released'],
      ['fm', 1001, 'held'],
    ])
  })

  it('spawns every voice with the engine’s own full param set', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.setParams({ index: 7 }, 'fm')
    rack.select('fm')
    rack.noteOn(60, 100, 'kbd')
    const params = port.spawns()[0]?.params ?? {}
    expect(params).toMatchObject({ ...defaultParams(getEngine('fm')), index: 7 })
    expect(params).not.toHaveProperty('cutoff')
  })

  it('sends every voice to its engine’s private bus, never bus 0 (#87)', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.noteOn(60, 100, 'kbd')
    rack.select('fm')
    rack.noteOn(62, 100, 'kbd')
    const outs = port.spawns().map((s) => s.params.out)
    const layout = { numOut: 2, numIn: 0 }
    expect(outs).toEqual([
      engineBusFor(layout, ENGINE_IDS.indexOf('subtractive')),
      engineBusFor(layout, ENGINE_IDS.indexOf('fm')),
    ])
    expect(outs[0]).toBe(257) // the stereo app's first Node bus, after sclang's 2–256
  })

  it('sets out last: no param, voice control or retune can move a voice off its bus (#87)', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive'] })
    expect(() => rack.setParams({ out: 0 })).toThrow()
    rack.noteOn(60, 100, 'kbd')
    rack.mod(0.5)
    rack.bend(0.2)
    expect(port.spawns()[0]?.params.out).toBe(257)
    for (const set of port.sets()) expect(set.params).not.toHaveProperty('out')
  })

  it('refuses a note on an engine whose SynthDef is not installed', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive'] })
    rack.select('fm')
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(port.sent).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
    expect(rack.snapshot().unavailable.fm).toMatch(/usyn-fm/)
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
  })

  it('refuses a note on an engine whose SynthDef failed to install, with the reason', () => {
    const rack = makeRack()
    const port = readyPort()
    port.synthDefFailures = [{ def: 'usyn-subtractive', error: "Message 'ar' not understood" }]
    rack.attach(port)
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(port.sent).toEqual([])
    expect(rack.snapshot().unavailable.subtractive).toMatch(/usyn-subtractive.*'ar' not understood/)
  })

  it('picks the physical model’s SynthDef at note-on', () => {
    const defs = ['usyn-phys-string', 'usyn-phys-bar', 'usyn-phys-tube']
    const { rack, port } = playing({ synthDefs: defs })
    rack.select('physical')
    rack.setParams({ model: 1 }, 'physical')
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()[0]).toMatchObject({ def: 'usyn-phys-bar', target: GROUP.physical })
  })

  it('the pedal defers releases until it comes up', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.sustain(true)
    rack.noteOff(60, 'kbd')
    expect(port.sets()).toEqual([])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'sustained']])
    rack.sustain(false)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('a sustain command carries its source (#29): MIDI pedal-up leaves the MCP’s pedal down', async () => {
    const { rack, port } = playing()
    await rack.execute({ op: 'sustain', on: true, source: 'mcp' })
    await rack.execute({ op: 'sustain', on: true })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    const { state } = await rack.execute({ op: 'sustain', on: false })
    expect(state.sustain).toBe(true)
    expect(port.sets()).toEqual([])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'sustained']])
    const after = await rack.execute({ op: 'sustain', on: false, source: 'mcp' })
    expect(after.state.sustain).toBe(false)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('releaseSource lifts that source’s pedal as well (#33 review, M1)', async () => {
    const { rack, port } = playing()
    await rack.execute({ op: 'sustain', on: true, source: 'midi' })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    const { state } = await rack.execute({ op: 'releaseSource', source: 'midi' })
    expect(state.sustain).toBe(false)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('releaseSource lifts the pedal its own source holds, releasing the notes it sustained (typing’s Tab, #162)', async () => {
    const { rack, port } = playing()
    await rack.execute({ op: 'sustain', on: true, source: 'typing' })
    rack.noteOn(60, 100, 'typing')
    rack.noteOff(60, 'typing')
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'sustained']])
    const { state } = await rack.execute({ op: 'releaseSource', source: 'typing' })
    expect(state.sustain).toBe(false)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    // The pedal is up: the next note-off releases at once.
    rack.noteOn(62, 100, 'typing')
    rack.noteOff(62, 'typing')
    expect(voiceStates(rack).filter(([, , st]) => st === 'sustained')).toEqual([])
  })

  it('Panic (CmdPeriod’s rebuilt tree) lifts every pedal, sending nothing to the freed voices (#33 review, M1)', () => {
    const { rack, port } = playing()
    rack.sustain(true, 'midi')
    rack.sustain(true, 'mcp')
    rack.sustain(true)
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    port.master()
    expect(rack.snapshot().sustain).toBe(false)
    expect(port.sets()).toEqual([])
    // CmdPeriod freed the voice; the next note-off is not deferred by a stale pedal.
    port.endNode(1000)
    rack.noteOn(62, 100, 'kbd')
    rack.noteOff(62, 'kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1001, params: RELEASE }])
  })

  it('sostenuto holds the notes down as it goes down; later ones release as usual (#169)', async () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'midi:1')
    await rack.execute({ op: 'sostenuto', on: true, source: 'midi' })
    rack.noteOn(64, 100, 'midi:1')
    rack.noteOff(60, 'midi:1')
    rack.noteOff(64, 'midi:1')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1001, params: RELEASE }])
    // Shown as the pedal's: the keyboard strip outlines it like a sustained note.
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'sustained'],
      ['subtractive', 1001, 'released'],
    ])
    await rack.execute({ op: 'sostenuto', on: false, source: 'midi' })
    expect(port.sets().at(-1)).toEqual({ op: '/n_set', nodeId: 1000, params: RELEASE })
  })

  it('the soft pedal plays a live note of its source softer, after the curve; a sounding one keeps its level (#169)', async () => {
    const { rack, port } = playing()
    const ampOf = (index: number) => port.spawns()[index]?.params.amp
    rack.noteOn(60, 100, 'midi:1')
    await rack.execute({ op: 'soft', on: true, source: 'midi' })
    expect(port.sets()).toEqual([])
    rack.noteOn(62, 100, 'midi:1')
    rack.noteOn(64, 100, 'typing')
    expect(ampOf(0)).toBe(velocityToAmp(100))
    expect(ampOf(1)).toBe(velocityToAmp(60))
    expect(ampOf(2)).toBe(velocityToAmp(100))
    // After the curve: hard turns 64 into 32, the pedal at 0.5 into 16.
    await rack.execute({ op: 'velocityCurve', curve: 'hard', softDepth: 0.5 })
    rack.noteOn(65, 64, 'midi:2')
    expect(ampOf(3)).toBe(velocityToAmp(16))
    // Never below velocity 1.
    await rack.execute({ op: 'velocityCurve', curve: 'fixed', fixed: 1, softDepth: 0.1 })
    rack.noteOn(67, 127, 'midi:1')
    expect(ampOf(4)).toBe(velocityToAmp(1))
    // A patch that leaves the depth out keeps it.
    rack.setVelocityCurve({ curve: 'linear' })
    expect(rack.snapshot().velocityCurve).toEqual({ curve: 'linear', fixed: 1, softDepth: 0.1 })
    await rack.execute({ op: 'soft', on: false, source: 'midi' })
    rack.noteOn(69, 100, 'midi:1')
    expect(ampOf(5)).toBe(velocityToAmp(100))
  })

  it('a soft pedal with no source plays every source softer (#169)', async () => {
    const { rack, port } = playing()
    const ampOf = (index: number) => port.spawns()[index]?.params.amp
    await rack.execute({ op: 'soft', on: true })
    rack.noteOn(60, 100, 'typing')
    rack.noteOn(62, 100, 'midi:1')
    expect(ampOf(0)).toBe(velocityToAmp(60))
    expect(ampOf(1)).toBe(velocityToAmp(60))
    await rack.execute({ op: 'soft', on: false })
    rack.noteOn(64, 100, 'typing')
    expect(ampOf(2)).toBe(velocityToAmp(100))
  })

  it('releaseSource, all notes off and Panic lift the sostenuto and soft pedals too (#169)', async () => {
    const { rack, port } = playing()
    const ampOf = (index: number) => port.spawns()[index]?.params.amp
    rack.sostenuto(true, 'kbd')
    rack.soft(true, 'kbd')
    rack.releaseSource('kbd')
    rack.noteOn(60, 100, 'kbd')
    expect(ampOf(0)).toBe(velocityToAmp(100))
    rack.noteOff(60, 'kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])

    rack.noteOn(62, 100, 'kbd')
    rack.sostenuto(true, 'kbd')
    rack.soft(true, 'kbd')
    rack.allNotesOff()
    rack.noteOn(64, 100, 'kbd')
    expect(ampOf(2)).toBe(velocityToAmp(100))
    rack.noteOff(64, 'kbd')
    expect(port.sets().at(-1)).toEqual({ op: '/n_set', nodeId: 1002, params: RELEASE })

    rack.noteOn(65, 100, 'kbd')
    rack.sostenuto(true, 'kbd')
    rack.soft(true, 'kbd')
    const sent = port.sets().length
    port.master()
    expect(port.sets()).toHaveLength(sent)
    port.endNode(1003)
    rack.noteOn(67, 100, 'kbd')
    expect(ampOf(4)).toBe(velocityToAmp(100))
    rack.noteOff(67, 'kbd')
    expect(port.sets().at(-1)).toEqual({ op: '/n_set', nodeId: 1004, params: RELEASE })
  })

  it('a new scsynth generation starts with every pedal up (#33 review, M1)', () => {
    const { rack, port } = playing()
    rack.sustain(true, 'midi')
    port.setState('booting')
    port.setState('ready')
    expect(rack.snapshot().sustain).toBe(false)
  })

  it('allNotesOff lifts every pedal as well', () => {
    const { rack } = playing()
    rack.sustain(true, 'mcp')
    rack.allNotesOff()
    expect(rack.snapshot().sustain).toBe(false)
  })

  it('allNotesOff releases every held and sustained voice in every engine and source', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.sustain(true)
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    rack.noteOn(62, 100, 'midi:a')
    rack.select('fm')
    rack.noteOn(64, 100, 'kbd')
    rack.allNotesOff()
    expect(port.sets().map((s) => [s.nodeId, s.params.gate])).toEqual([
      [1000, 0],
      [1001, 0],
      [1002, 0],
    ])
  })

  it('releaseSource releases one source and spares the others', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(62, 100, 'midi:a')
    rack.releaseSource('kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'released'],
      ['subtractive', 1001, 'held'],
    ])
  })

  it('rejects a note outside MIDI range or a velocity outside 1–127', () => {
    const { rack } = playing()
    expect(() => rack.noteOn(128, 100, 'kbd')).toThrow(RangeError)
    expect(() => rack.noteOn(60.5, 100, 'kbd')).toThrow(RangeError)
    expect(() => rack.noteOn(60, 0, 'kbd')).toThrow(RangeError)
    expect(() => rack.noteOn(60, 128, 'kbd')).toThrow(RangeError)
  })
})

describe('EngineRack: live controls', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('retunes the engine group with live params only, at most one /n_set per 16 ms', () => {
    const { rack, port } = playing()
    rack.setParams({ cutoff: 500 })
    rack.setParams({ cutoff: 600, res: 0.5 })
    rack.setParams({ cutoff: 700 })
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: GROUP.subtractive, params: { cutoff: 500 } },
    ])
    vi.advanceTimersByTime(16)
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: GROUP.subtractive, params: { cutoff: 500 } },
      { op: '/n_set', nodeId: GROUP.subtractive, params: { cutoff: 700, res: 0.5 } },
    ])
  })

  it('a note-on-scope param is stored for the next note but never sent to sounding voices', () => {
    const { rack, port } = playing()
    rack.setParams({ model: 1 }, 'physical')
    vi.advanceTimersByTime(100)
    expect(port.sent).toEqual([])
    expect(rack.snapshot().params.physical.model).toBe(1)
  })

  it('retunes the group of the engine the params belong to', () => {
    const { rack, port } = playing()
    rack.setParams({ index: 9 }, 'fm')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: GROUP.fm, params: { index: 9 } }])
  })

  it('bends the active engine group (normalized, clamped) and spawns new voices bent', () => {
    const { rack, port } = playing()
    rack.bend(0.5)
    rack.bend(3)
    vi.advanceTimersByTime(16)
    rack.bend(-3)
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: GROUP.subtractive, params: { bend: 0.5 } },
      { op: '/n_set', nodeId: GROUP.subtractive, params: { bend: 1 } },
    ])
    vi.advanceTimersByTime(16)
    expect(port.sets().at(-1)?.params).toEqual({ bend: -1 })
    expect(rack.snapshot().bend).toBe(-1)
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ bend: -1 })
  })

  it('bends whichever engine is active, not a fixed group', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.select('fm')
    rack.bend(1)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: GROUP.fm, params: { bend: 1 } }])
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()[0]).toMatchObject({ def: 'usyn-fm', params: { bend: 1 } })
  })

  it('sends the mod wheel to the active engine group; the macro’s knob never moves', () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    rack.select('fm')
    rack.mod(2)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: GROUP.fm, params: { mod: 1 } }])
    expect(rack.snapshot().params.fm.index).toBe(
      getEngine('fm').params.find((p) => p.id === 'index')?.default,
    )
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ mod: 1 })
  })

  it('rejects a non-finite bend or mod', () => {
    const rack = makeRack()
    expect(() => rack.bend(Number.NaN)).toThrow(/finite/)
    expect(() => rack.mod(Number.POSITIVE_INFINITY)).toThrow(/finite/)
  })
})

describe('EngineRack: scsynth generations', () => {
  it('a new generation forgets every voice and sends nothing to the old nodes', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    port.setState('booting') // sclang crashed; the session reboots in place
    expect(rack.snapshot().voices).toEqual([])
    rack.noteOff(60, 'kbd')
    expect(port.sets()).toEqual([])
    port.setState('ready')
    expect(rack.noteOn(60, 100, 'kbd')).toBe(1001)
    expect(port.sets()).toEqual([])
  })

  it('drops knob sends still pending when the generation ends', () => {
    vi.useFakeTimers()
    const { rack, port } = playing()
    rack.setParams({ cutoff: 500 })
    rack.setParams({ cutoff: 600 })
    port.setState('crashed')
    vi.advanceTimersByTime(100)
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: GROUP.subtractive, params: { cutoff: 500 } },
    ])
    expect(rack.snapshot().params.subtractive.cutoff).toBe(600)
  })

  it('never delivers an old generation’s pending knob send to the next one', () => {
    vi.useFakeTimers()
    const { rack, port } = playing()
    rack.setParams({ cutoff: 500 })
    rack.setParams({ cutoff: 600 }) // pending in the 16 ms window
    port.setState('booting')
    port.setState('ready') // back within the window
    vi.advanceTimersByTime(100)
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: GROUP.subtractive, params: { cutoff: 500 } },
    ])
    rack.noteOn(60, 100, 'kbd') // the new generation's voices still get the latest knobs
    expect(port.spawns()[0]?.params.cutoff).toBe(600)
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('EngineRack: per-generation installers', () => {
  it('runs once per scsynth generation — not on a CmdPeriod rebuild — and its engine waits', async () => {
    const contexts: InstallContext[] = []
    let pending = deferred<Record<string, number> | undefined>()
    const installer = {
      name: 'test tables',
      engines: ['subtractive'] as const,
      install: (ctx: InstallContext) => {
        contexts.push(ctx)
        return pending.promise
      },
    }
    const { rack, port } = playing({ installers: [installer] })
    expect(contexts).toHaveLength(1)
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(rack.snapshot().unavailable.subtractive).toMatch(/test tables/)

    pending.resolve({ tableBase: 256, numTables: 8 })
    await vi.waitFor(() => expect(rack.snapshot().unavailable.subtractive).toBeUndefined())
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ tableBase: 256, numTables: 8 })

    port.master(1001) // CmdPeriod rebuilt the tree: same scsynth, same tables
    expect(contexts).toHaveLength(1)

    pending = deferred()
    port.setState('booting')
    port.setState('ready')
    expect(contexts).toHaveLength(2)
    expect(contexts[1]?.port).toBe(port)
  })

  it('a failing installer leaves its engines unplayable with the reason; others play', async () => {
    const installer = {
      name: 'broken tables',
      engines: ['fm'] as const,
      install: async () => {
        throw new Error('b_gen failed')
      },
    }
    const { rack } = playing({
      installers: [installer],
      synthDefs: ['usyn-subtractive', 'usyn-fm'],
    })
    await vi.waitFor(() =>
      expect(rack.snapshot().unavailable.fm).toMatch(/broken tables.*b_gen failed/),
    )
    expect(rack.noteOn(60, 100, 'kbd')).toBe(1000)
    rack.select('fm')
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
  })

  it('discards an install that outlives its generation', async () => {
    const pending = deferred<Record<string, number> | undefined>()
    let calls = 0
    const installer = {
      name: 'slow tables',
      engines: ['subtractive'] as const,
      install: () => {
        calls += 1
        return calls === 1 ? pending.promise : new Promise<never>(() => {})
      },
    }
    const { rack, port } = playing({ installers: [installer] })
    port.setState('booting')
    port.setState('ready') // a new scsynth, whose own install never finishes
    pending.resolve({ tableBase: 300 }) // the old generation's install lands now
    await new Promise((resolve) => setImmediate(resolve))
    expect(calls).toBe(2)
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(rack.snapshot().unavailable.subtractive).toMatch(/slow tables/)
    expect(port.spawns()).toEqual([])
  })

  it('hands each generation fresh bufnums from 256', async () => {
    const bases: number[] = []
    const installer = {
      name: 'tables',
      engines: ['subtractive'] as const,
      install: async ({ bufnums }: InstallContext) => {
        bases.push(bufnums.alloc(8))
        return undefined
      },
    }
    const { port } = playing({ installers: [installer] })
    await vi.waitFor(() => expect(bases).toHaveLength(1))
    port.setState('booting')
    port.setState('ready')
    await vi.waitFor(() => expect(bases).toHaveLength(2))
    expect(bases).toEqual([256, 256])
  })
})

describe('EngineRack: installer bufnums across generations', () => {
  it('an install still running from an old generation cannot take the new one’s bufnums', async () => {
    const gates = [deferred<void>(), deferred<void>()]
    const bases: number[][] = [[], []]
    let generation = 0
    const installer = {
      name: 'tables',
      engines: ['subtractive'] as const,
      install: async ({ bufnums }: InstallContext) => {
        const mine = generation++
        if (mine === 1) bases[1]?.push(bufnums.alloc(8))
        await gates[mine]?.promise
        bases[mine]?.push(bufnums.alloc(8))
        return undefined
      },
    }
    const { port } = playing({ installers: [installer] })
    port.setState('booting')
    port.setState('ready')
    gates[0]?.resolve() // the old generation's install finishes late
    await vi.waitFor(() => expect(bases[0]).toHaveLength(1))
    gates[1]?.resolve()
    await vi.waitFor(() => expect(bases[1]).toHaveLength(2))
    expect(bases[1]).toEqual([256, 264])
  })
})

describe('EngineRack: the install signal', () => {
  /** An installer that hands back each generation's signal and never finishes. */
  function capturing() {
    const signals: AbortSignal[] = []
    const installer = {
      name: 'tables',
      engines: ['subtractive'] as const,
      install: ({ signal }: InstallContext) => {
        signals.push(signal)
        return new Promise<never>(() => {})
      },
    }
    return { signals, installer }
  }

  it('aborts when its scsynth generation ends; the next generation gets a live one', () => {
    const { signals, installer } = capturing()
    const { port } = playing({ installers: [installer] })
    expect(signals[0]?.aborted).toBe(false)
    port.master(1001) // CmdPeriod: same scsynth, the install carries on
    expect(signals[0]?.aborted).toBe(false)
    port.setState('booting')
    expect(signals[0]?.aborted).toBe(true)
    port.setState('ready')
    expect(signals[1]?.aborted).toBe(false)
  })

  it('aborts when the rack leaves a session that is still running', () => {
    const { signals, installer } = capturing()
    const { rack, port } = playing({ installers: [installer] })
    rack.detach()
    expect(signals[0]?.aborted).toBe(true)
    rack.attach(port) // the same scsynth: a fresh install, on a fresh signal
    expect(signals).toHaveLength(2)
    expect(signals[1]?.aborted).toBe(false)
  })
})

describe('EngineRack: the wavetables (default installer)', () => {
  const tableCommands = (port: FakePort) =>
    port.buffers.map((msg) => `${msg.address} ${msg.args[0]}`)

  it('builds the tables when the session is ready; until then the wavetable engine waits', async () => {
    const { rack, port } = playing()
    rack.select('wavetable')
    expect(rack.snapshot().unavailable.wavetable).toMatch(/installing wavetables/)
    expect(isPreparing(rack.snapshot().unavailable.wavetable)).toBe(true)
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    await vi.waitFor(() => expect(rack.snapshot().unavailable.wavetable).toBeUndefined())
    expect(tableCommands(port)).toEqual(
      [256, 257, 258, 259, 260, 261, 262, 263].flatMap((b) => [`/b_alloc ${b}`, `/b_gen ${b}`]),
    )
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()[0]).toMatchObject({
      def: 'usyn-wavetable',
      target: GROUP.wavetable,
      params: { tableBase: 256, numTables: 8 },
    })
  })

  it('rebuilds them on a new scsynth generation, never on a CmdPeriod rebuild', async () => {
    const { rack, port } = playing()
    await vi.waitFor(() => expect(port.buffers).toHaveLength(16))
    port.master(1001) // CmdPeriod freed the nodes; the buffers survive
    await new Promise((resolve) => setImmediate(resolve))
    expect(port.buffers).toHaveLength(16)
    expect(rack.snapshot().unavailable.wavetable).toBeUndefined()

    port.setState('booting') // a crash-reboot: the new scsynth has no buffers
    port.setState('ready')
    expect(rack.snapshot().unavailable.wavetable).toMatch(/installing wavetables/)
    await vi.waitFor(() => expect(port.buffers).toHaveLength(32))
    expect(tableCommands(port).slice(16, 18)).toEqual(['/b_alloc 256', '/b_gen 256'])
    await vi.waitFor(() => expect(rack.snapshot().unavailable.wavetable).toBeUndefined())
  })

  it('detach with scsynth still running /b_free’s the tables’ block (#19)', async () => {
    const { rack, port } = playing()
    await vi.waitFor(() => expect(rack.snapshot().unavailable.wavetable).toBeUndefined())
    rack.detach()
    await vi.waitFor(() =>
      expect(tableCommands(port).filter((line) => line.startsWith('/b_free'))).toEqual(
        [256, 257, 258, 259, 260, 261, 262, 263, 264].map((b) => `/b_free ${b}`),
      ),
    )
  })

  it('a new rack on the same running scsynth builds its tables past a block still held (#19)', async () => {
    const port = readyPort()
    port.bufnums = new BufnumAllocator()
    const first = makeRack()
    first.attach(port)
    await vi.waitFor(() => expect(first.snapshot().unavailable.wavetable).toBeUndefined())
    const done = port.bufferCommand.bind(port)
    port.bufferCommand = async (msg) => {
      await done(msg)
      if (msg.address === '/b_free') throw new Error('/b_free timed out')
    }
    first.dispose()
    const second = makeRack()
    second.attach(port)
    await vi.waitFor(() => expect(second.snapshot().unavailable.wavetable).toBeUndefined())
    expect(
      tableCommands(port)
        .filter((line) => line.startsWith('/b_alloc'))
        .at(-8),
    ).toBe('/b_alloc 265')
  })

  it('a failed build leaves only the wavetable engine unplayable, with scsynth’s reason', async () => {
    const { rack, port } = playing()
    port.bufferCommand = async (msg) => {
      if (msg.address === '/b_gen') throw new Error('/b_gen 256 failed: Buffer generator not found')
    }
    port.setState('booting')
    port.setState('ready')
    await vi.waitFor(() =>
      expect(rack.snapshot().unavailable.wavetable).toMatch(
        /wavetables failed: \/b_gen 256 failed: Buffer generator not found/,
      ),
    )
    expect(isPreparing(rack.snapshot().unavailable.wavetable)).toBe(false)
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    rack.select('wavetable')
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
  })

  it('an engine with SC off, or one that is playable, is not preparing', () => {
    const rack = makeRack()
    expect(isPreparing(rack.snapshot().unavailable.subtractive)).toBe(false)
    expect(isPreparing(undefined)).toBe(false)
    expect(isPreparing(null)).toBe(false)
  })
})

describe('EngineRack: events', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('coalesces state events to 30 Hz, the last one carrying the latest knobs', () => {
    expect(RACK_EVENT_WINDOW_MS).toBeGreaterThanOrEqual(1000 / 30)
    const rack = makeRack()
    const events: { at: number; state: RackState }[] = []
    rack.on('state', (state) => events.push({ at: Date.now(), state }))
    let cutoff = 100
    for (let ms = 0; ms < 1000; ms++) {
      rack.setParams({ cutoff: cutoff++ })
      vi.advanceTimersByTime(1)
    }
    vi.advanceTimersByTime(100)
    expect(events.length).toBeLessThanOrEqual(31)
    expect(events.length).toBeGreaterThanOrEqual(25)
    for (let i = 1; i < events.length; i++) {
      expect((events[i]?.at ?? 0) - (events[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(1000 / 30)
    }
    expect(events[0]?.state.params.subtractive.cutoff).toBe(100)
    expect(events.at(-1)?.state.params.subtractive.cutoff).toBe(1099)
  })

  it('coalesces voices events, and the last one is the full current set', () => {
    const { rack } = playing()
    vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS) // let the attach-time window close
    const events: (readonly RackVoice[])[] = []
    rack.on('voices', (voices) => events.push(voices))
    for (let i = 0; i < 10; i++) rack.noteOn(60 + i, 100, 'kbd')
    expect(events).toHaveLength(1)
    expect(events[0]).toHaveLength(1)
    vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS)
    expect(events).toHaveLength(2)
    expect(events[1]?.map((v) => v.note)).toEqual([60, 61, 62, 63, 64, 65, 66, 67, 68, 69])
  })

  it('a note-off held by the pedal still reports the voice as sustained', () => {
    const { rack } = playing()
    rack.sustain(true)
    rack.noteOn(60, 100, 'kbd')
    vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS)
    const events: (readonly RackVoice[])[] = []
    rack.on('voices', (voices) => events.push(voices))
    rack.noteOff(60, 'kbd') // no server message: the pedal holds it
    vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS)
    expect(events.at(-1)?.map((v) => v.state)).toEqual(['sustained'])
  })

  it('stops emitting once disposed', () => {
    const { rack } = playing()
    vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS)
    const states: RackState[] = []
    rack.on('state', (state) => states.push(state))
    rack.setParams({ cutoff: 300 })
    rack.setParams({ cutoff: 400 })
    rack.dispose()
    vi.advanceTimersByTime(100)
    expect(states).toHaveLength(1)
  })
})

describe('EngineRack.execute', () => {
  it('validates every command against the shared schema', async () => {
    const rack = makeRack()
    await expect(
      rack.execute({ op: 'noteOn', note: 200, velocity: 100, source: 'mcp' }),
    ).rejects.toThrow()
    await expect(rack.execute({ op: 'bend', value: 1, extra: true })).rejects.toThrow()
    await expect(rack.execute({ op: 'warp' })).rejects.toThrow()
  })

  it("refuses a note or pedal sent as the arp's own source (ARP_SOURCE), and plays nothing", async () => {
    const { rack, port } = playing()
    const sent = port.sent.length
    const bundles = port.bundles.length
    await expect(
      rack.execute({ op: 'noteOn', note: 60, velocity: 100, source: ARP_SOURCE }),
    ).rejects.toThrow(/reserved for the arp/)
    await expect(rack.execute({ op: 'sustain', on: true, source: ARP_SOURCE })).rejects.toThrow(
      /reserved for the arp/,
    )
    expect(port.sent.length).toBe(sent)
    expect(port.bundles.length).toBe(bundles)
    expect(rack.snapshot().voices).toEqual([])
    expect(rack.snapshot().sustain).toBe(false)
  })

  it('dispatches each op to its fast path and answers with the rack snapshot', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    await rack.execute({ op: 'select', engine: 'fm' })
    await rack.execute({ op: 'setParams', params: { index: 5 } })
    await rack.execute({ op: 'setParams', engine: 'subtractive', params: { cutoff: 900 } })
    await rack.execute({ op: 'sustain', on: true })
    await rack.execute({ op: 'noteOn', note: 60, velocity: 127, source: 'mcp' })
    await rack.execute({ op: 'noteOff', note: 60, source: 'mcp' })
    await rack.execute({ op: 'noteOn', note: 62, velocity: 127, source: 'kbd' })
    await rack.execute({ op: 'bend', value: -0.5 })
    await rack.execute({ op: 'mod', value: 0.75 })
    const { state } = await rack.execute({ op: 'releaseSource', source: 'kbd' })
    expect(state).toMatchObject({ activeEngine: 'fm', sustain: true, bend: -0.5, mod: 0.75 })
    expect(state.params.fm.index).toBe(5)
    expect(state.params.subtractive.cutoff).toBe(900)
    expect(state.voices.map((v) => [v.engine, v.note, v.state])).toEqual([
      ['fm', 60, 'sustained'],
      ['fm', 62, 'released'],
    ])
    await rack.execute({ op: 'allNotesOff' })
    expect(rack.snapshot().voices.every((v) => v.state === 'released')).toBe(true)
    expect(port.spawns().map((s) => s.def)).toEqual(['usyn-fm', 'usyn-fm'])
    // Group sends: each knob on its own engine's group, the wheels on the active one.
    vi.advanceTimersByTime(16)
    expect(port.sets().filter((s) => s.nodeId > ENGINES_GROUP)).toEqual([
      { op: '/n_set', nodeId: GROUP.fm, params: { index: 5 } },
      { op: '/n_set', nodeId: GROUP.subtractive, params: { cutoff: 900 } },
      { op: '/n_set', nodeId: GROUP.fm, params: { bend: -0.5, mod: 0.75 } },
    ])
  })

  it('list answers with the engine catalog and the rack snapshot', async () => {
    const rack = makeRack()
    const result = await rack.execute({ op: 'list' })
    expect(result.engines?.map((engine) => engine.id)).toEqual([...ENGINE_IDS])
    expect(result.state.activeEngine).toBe('subtractive')
  })

  it('loadSample rejects while SC is off, and on an engine that plays no samples (more: sampler.test.ts)', async () => {
    const rack = makeRack()
    await expect(rack.execute({ op: 'loadSample', path: '/tmp/a.wav' })).rejects.toThrow(
      /engine 'subtractive' does not play samples/,
    )
    await expect(
      rack.execute({ op: 'loadSample', engine: 'sampler', path: '/tmp/a.wav' }),
    ).rejects.toThrow(/SuperCollider is not running/)
  })
})

describe('EngineRack.playNotes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  const phrase = [
    { note: 57, velocity: 64, start: 0, duration: 0.5 },
    { note: 60, velocity: 64, start: 0.25, duration: 0.5 },
  ]

  it('plays the phrase on the active engine on schedule, resolving when it ends', async () => {
    const { rack, port } = playing()
    let resolved = false
    const played = rack.execute({ op: 'playNotes', notes: phrase }).then((result) => {
      resolved = true
      return result
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(port.spawns().map((s) => s.params.freq)).toEqual([220])
    await vi.advanceTimersByTimeAsync(250)
    expect(port.spawns()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(249)
    expect(port.sets()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(resolved).toBe(false)
    await vi.advanceTimersByTimeAsync(250)
    const { played: result } = await played
    expect(result).toEqual({ engine: 'subtractive', notes: 2, seconds: 0.75 })
    expect(port.sets().map((s) => s.nodeId)).toEqual([1000, 1001])
    expect(port.recordings).toEqual([])
  })

  it('with capture, starts the phrase when the recorder runs and returns the recording', async () => {
    const { rack, port } = playing()
    rack.setParams({ release: 0.4 })
    const played = rack.execute({ op: 'playNotes', notes: phrase, capture: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(port.recordings).toHaveLength(1)
    expect(port.recordings[0]?.seconds).toBeCloseTo(0.75 + 0.4 + 0.25)
    expect(port.spawns()).toHaveLength(1) // started from onStarted
    await vi.advanceTimersByTimeAsync(2000)
    const { played: result } = await played
    expect(result?.recording?.path).toBe('/tmp/capture.wav')
    expect(result?.seconds).toBe(0.75)
  })

  it('with capture, fails rather than return a recording of nothing when the recorder never ran', async () => {
    const { rack, port } = playing()
    port.record = async (opts) => ({ path: '/tmp/x.wav', seconds: opts.seconds, analysis: SILENT })
    await expect(rack.playNotes(phrase, { capture: true })).rejects.toThrow(
      /recorder never started/,
    )
    expect(port.spawns()).toEqual([])
  })

  /**
   * Stuck-note safety (D13): whatever way a phrase ends, every voice it still
   * holds is released while scsynth runs — nothing else will ever release it,
   * since no key or MIDI source owns a phrase's notes.
   */
  it('a phrase that ends with the pedal down still releases its note; the pedal stays down', async () => {
    const { rack, port } = playing()
    rack.sustain(true)
    const played = rack.playNotes([{ note: 57, velocity: 64, start: 0, duration: 0.5 }])
    await vi.advanceTimersByTimeAsync(600)
    await expect(played).resolves.toEqual({ engine: 'subtractive', notes: 1, seconds: 0.5 })
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'released']])
    expect(rack.snapshot().sustain).toBe(true)
    rack.sustain(false) // nothing left for the pedal to release
    expect(port.sets()).toHaveLength(1)
  })

  it('a phrase ending under the pedal releases only its own notes, not a player’s', async () => {
    const { rack, port } = playing()
    rack.sustain(true)
    rack.noteOn(48, 100, 'kbd')
    rack.noteOff(48, 'kbd') // the player's note, held by the pedal
    const played = rack.playNotes([{ note: 57, velocity: 64, start: 0, duration: 0.5 }])
    await vi.advanceTimersByTimeAsync(600)
    await played
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1001, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'sustained'],
      ['subtractive', 1001, 'released'],
    ])
  })

  it('a recorder that fails mid-phrase releases the sounding note, plays no more, and rejects', async () => {
    const { rack, port } = playing()
    port.record = (opts) => {
      opts.onStarted?.()
      return new Promise<RecordingResult>((_, reject) => {
        setTimeout(() => reject(new Error('rec failed')), 100)
      })
    }
    const played = rack.playNotes(phrase, { capture: true })
    played.catch(() => {})
    await vi.advanceTimersByTimeAsync(100)
    await expect(played).rejects.toThrow(/rec failed/)
    expect(port.state).toBe('ready') // scsynth still runs: the voice would ring on
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'released']])
    // The phrase's 0.25 s note never starts after playNotes has given up.
    await vi.advanceTimersByTimeAsync(1000)
    expect(port.spawns()).toHaveLength(1)
    expect(port.sent).toHaveLength(2)
  })

  it('locks the phrase to the engine it started on', async () => {
    const { rack, port } = playing({ synthDefs: ['usyn-subtractive', 'usyn-fm'] })
    const played = rack.playNotes(phrase)
    rack.select('fm')
    await vi.advanceTimersByTimeAsync(1000)
    await played
    expect(port.spawns().map((s) => s.def)).toEqual(['usyn-subtractive', 'usyn-subtractive'])
  })

  it('rejects while SC is off, or when the active engine cannot play', async () => {
    await expect(makeRack().playNotes(phrase)).rejects.toThrow(/not running/)
    const { rack } = playing({ synthDefs: ['usyn-subtractive'] })
    rack.select('fm')
    await expect(rack.playNotes(phrase)).rejects.toThrow(/fm.*usyn-fm/)
  })

  it('a phrase dies with its generation, and its notes do not leak into the next one', async () => {
    const { rack, port } = playing()
    const played = rack.playNotes(phrase)
    played.catch(() => {})
    await vi.advanceTimersByTimeAsync(100)
    port.setState('booting')
    await expect(played).rejects.toThrow(/stopped/)
    port.setState('ready')
    await vi.advanceTimersByTimeAsync(1000)
    expect(port.spawns()).toHaveLength(1)
  })
})

describe('EngineRack: scheduled notes (#54)', () => {
  const T = 1_700_000_000_000.5
  /** The `/s_new` the immediate path would send for this voice — the bundled one must be the same. */
  const spawnMessage = (
    nodeId: number,
    note: number,
    velocity: number,
    engine: EngineId = 'subtractive',
  ) => {
    const { rack: twin, port: twinPort } = playing()
    twin.select(engine)
    twin.noteOn(note, velocity, 'twin')
    const sent = twinPort.spawns()[0]
    if (!sent) throw new Error('the twin rack spawned nothing')
    return sNewMessage(sent.def, nodeId, sent.addAction, sent.target, sent.params)
  }

  it('scheduleNoteOn sends the /s_new in a bundle at the time, the same message the live path sends', () => {
    const { rack, port } = playing()
    expect(rack.scheduleNoteOn('subtractive', 57, 127, 'arp', T)).toBe(1000)
    expect(port.sent).toEqual([])
    expect(port.bundles).toEqual([
      { timetag: ntpTimetag(T), messages: [spawnMessage(1000, 57, 127)] },
    ])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'pending']])
  })

  it('plays on the engine it names, not the active one', () => {
    const { rack, port } = playing()
    expect(rack.activeEngine).toBe('subtractive')
    rack.scheduleNoteOn('fm', 60, 100, 'arp', T)
    expect(port.bundles[0]?.messages).toEqual([spawnMessage(1000, 60, 100, 'fm')])
    expect(voiceStates(rack)).toEqual([['fm', 1000, 'pending']])
  })

  it('scheduleNoteOff releases at its own time, in that engine', () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('fm', 60, 100, 'arp', T)
    rack.scheduleNoteOff('fm', 60, 'arp', T + 40)
    expect(port.bundles[1]).toEqual({
      timetag: ntpTimetag(T + 40),
      messages: [nSetMessage(1000, RELEASE)],
    })
    expect(port.sent).toEqual([])
    expect(voiceStates(rack)).toEqual([['fm', 1000, 'released']])
  })

  it('a live release of a voice not started yet is scheduled at its start, never sent at once', () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    rack.releaseSource('arp')
    expect(port.sent).toEqual([])
    expect(port.bundles[1]).toEqual({
      timetag: ntpTimetag(T),
      messages: [nSetMessage(1000, RELEASE)],
    })
  })

  it('/n_go turns a pending voice held, and from then on a release goes out at once', () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    port.startNode(1000)
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'held']])
    rack.allNotesOff()
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(port.bundles).toHaveLength(1)
  })

  it('at the cap, the steal and the spawn share one bundle at the start time', () => {
    const { rack, port } = playing()
    const cap = getEngine('fm').voiceCap
    for (let i = 0; i < cap; i++) rack.scheduleNoteOn('fm', 40 + i, 100, 'arp', T)
    port.bundles.length = 0
    rack.scheduleNoteOn('fm', 100, 100, 'arp', T + 100)
    expect(port.bundles).toHaveLength(1)
    expect(port.bundles[0]?.timetag).toBe(ntpTimetag(T + 100))
    expect(port.bundles[0]?.messages.map((m) => m.address)).toEqual(['/n_set', '/s_new'])
    expect(port.bundles[0]?.messages[0]).toEqual(nSetMessage(1000, STEAL))
  })

  it('live notes keep the immediate path', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    expect(port.bundles).toEqual([])
    expect(port.sent.map((s) => s.op)).toEqual(['/s_new', '/n_set'])
  })

  it('CmdPeriod (master) drops voices that never started; started ones wait for their /n_end', () => {
    const { rack, port } = playing()
    rack.noteOn(48, 100, 'kbd')
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    rack.scheduleNoteOn('subtractive', 62, 100, 'arp', T + 100)
    port.startNode(1001)
    port.master()
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'held'],
      ['subtractive', 1001, 'held'],
    ])
    port.endNode(1000)
    port.endNode(1001)
    expect(voiceStates(rack)).toEqual([])
  })

  it("schedules on the clock's time base: the scheduler reads the rack's clock (#55 follow-up)", () => {
    let now = T
    const clock = new PerformanceClock({ now: () => now })
    const { rack, port } = playing({ clock })
    expect(rack.clock).toBe(clock)
    // Fill the queue ahead of the clock's now; past it, it has drained.
    const fill = () => {
      for (let i = 0; i <= MAX_SCHEDULED_BUNDLES; i++) {
        const node = rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T + 10)
        if (node !== null) port.startNode(node)
        rack.releaseSource('arp')
      }
    }
    expect(fill).toThrow(/already queued/)
    now = T + 11
    expect(() => rack.scheduleNoteOn('subtractive', 61, 100, 'arp', T + 20)).not.toThrow()
    clock.dispose()
  })

  it('a bundle that cannot go out rolls its spawns back, still reports the voices, and throws (#54 review)', () => {
    vi.useFakeTimers()
    const { rack, port } = playing()
    rack.noteOn(48, 100, 'kbd')
    const reports: number[] = []
    rack.on('voices', (voices) => reports.push(voices.length))
    port.bundleError = new Error('scsynth queue full')
    expect(() => rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)).toThrow(/queue full/)
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'held']])
    vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS)
    expect(reports).toEqual([1])
    // The id is gone for good (never reused), and the next note schedules as usual.
    port.bundleError = null
    expect(rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)).toBe(1002)
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'held'],
      ['subtractive', 1002, 'pending'],
    ])
  })

  it('a steal in a bundle that cannot go out still goes out at once: the cap holds, nothing is left unowned', () => {
    const { rack, port } = playing()
    const cap = getEngine('fm').voiceCap
    rack.select('fm')
    for (let i = 0; i < cap; i++) rack.noteOn(40 + i, 100, 'kbd')
    port.bundleError = new Error('scsynth queue full')
    expect(() => rack.scheduleNoteOn('fm', 100, 100, 'arp', T)).toThrow(/queue full/)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: STEAL }])
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual([
      'stolen',
      ...Array.from({ length: cap - 1 }, () => 'held'),
    ])
  })

  it('a timed release of a started voice that cannot be scheduled goes out at once rather than never', () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    port.startNode(1000)
    port.bundleError = new Error('scsynth queue full')
    expect(() => rack.scheduleNoteOff('subtractive', 60, 'arp', T + 40)).toThrow(/queue full/)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    expect(voiceStates(rack)).toEqual([['subtractive', 1000, 'released']])
  })

  it('a note scheduled after the CmdPeriod began survives its tree rebuild (#54 review)', () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    port.emit('cmdPeriod', 1)
    rack.scheduleNoteOn('subtractive', 62, 100, 'arp', T + 100)
    port.master()
    expect(voiceStates(rack)).toEqual([['subtractive', 1001, 'pending']])
    rack.releaseSource('arp')
    expect(port.bundles.at(-1)).toEqual({
      timetag: ntpTimetag(T + 100),
      messages: [nSetMessage(1001, RELEASE)],
    })
  })

  it('a dropped voice that starts after all is ended at once, never left sounding unowned', () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    port.emit('cmdPeriod', 1)
    port.master()
    expect(voiceStates(rack)).toEqual([])
    port.startNode(1000)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: STEAL }])
    expect(voiceStates(rack)).toEqual([])
  })

  it('logs one line when a CmdPeriod drops unstarted voices, and none when it drops nothing', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rack, port } = playing()
    port.emit('cmdPeriod', 1)
    port.master()
    expect(errors).not.toHaveBeenCalled()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)
    rack.scheduleNoteOn('subtractive', 64, 100, 'arp', T)
    port.emit('cmdPeriod', 1)
    port.master()
    expect(errors).toHaveBeenCalledOnce()
    expect(errors.mock.calls[0]?.[0]).toMatch(/^\[usyn\] .*2 unstarted voices/)
    errors.mockRestore()
  })

  it('drops a scheduled note while SC is off or the engine cannot play, like a live one', () => {
    const rack = makeRack()
    expect(rack.scheduleNoteOn('subtractive', 60, 100, 'arp', T)).toBeNull()
    expect(rack.snapshot().voices).toEqual([])
  })

  it('rejects a bad note, velocity, time or engine', () => {
    const { rack } = playing()
    expect(() => rack.scheduleNoteOn('subtractive', 128, 100, 'arp', T)).toThrow(/0–127/)
    expect(() => rack.scheduleNoteOn('subtractive', 60, 0, 'arp', T)).toThrow(/1–127/)
    expect(() => rack.scheduleNoteOn('subtractive', 60, 100, 'arp', Number.NaN)).toThrow(/finite/)
    expect(() => rack.scheduleNoteOff('subtractive', 60, 'arp', Number.POSITIVE_INFINITY)).toThrow(
      /finite/,
    )
    expect(() => rack.scheduleNoteOn('theremin' as EngineId, 60, 100, 'arp', T)).toThrow(/theremin/)
  })
})

describe('EngineRack: a live note while a CmdPeriod rebuilds the tree', () => {
  // Panic with Hold (the window's releaseSource, then stopAll), then the next key at once: its
  // /s_new must not reach scsynth between CmdPeriod freeing the tree and ServerTree rebuilding
  // it, where it targets a missing group — scsynth /fails it, with no /n_go and no /n_end
  // (session.ts), and the voice stays in the list for ever.
  it('holds the spawn and its release back until the rebuilt tree (master), in order', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'typing')
    rack.noteOn(64, 100, 'typing')
    rack.releaseSource('typing')
    port.emit('cmdPeriod', 1)
    // CmdPeriod's free-all ends the two released voices.
    port.endNode(1000)
    port.endNode(1001)
    const before = port.sent.length
    rack.noteOn(60, 100, 'typing')
    rack.noteOff(60, 'typing')
    expect(port.sent.length).toBe(before)
    port.master()
    expect(port.sent.slice(before).map((s) => [s.op, s.nodeId])).toEqual([
      ['/s_new', 1002],
      ['/n_set', 1002],
    ])
    expect(port.sets().at(-1)).toEqual({ op: '/n_set', nodeId: 1002, params: RELEASE })
    port.endNode(1002)
    expect(voiceStates(rack)).toEqual([])
  })

  it('sends at once again after the rebuild, and drops what it held back if SC stops first', () => {
    const { rack, port } = playing()
    port.emit('cmdPeriod', 1)
    port.master()
    rack.noteOn(60, 100, 'typing')
    expect(port.spawns().map((s) => s.nodeId)).toEqual([1000])
    port.emit('cmdPeriod', 1)
    rack.noteOn(62, 100, 'typing')
    port.setState('crashed')
    port.setState('ready')
    port.master()
    expect(port.spawns().map((s) => s.nodeId)).toEqual([1000])
  })
})

describe('EngineRack: voice modes and glide (#53)', () => {
  const T = 1_700_000_000_000.5
  const C4 = 60
  const E4 = 64

  it('every engine starts poly with no glide, and every voice spawns with its glide control', () => {
    const { rack, port } = playing()
    for (const engine of ENGINE_IDS) {
      expect(rack.voiceModeSettings(engine)).toEqual({ voiceMode: 'poly', glide: 0 })
    }
    rack.noteOn(C4, 100, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ glide: 0 })
  })

  it('settings are per engine (default: the active one); a glide change retunes the engine group', () => {
    vi.useFakeTimers()
    const { rack, port } = playing()
    expect(rack.setVoiceModeSettings({ glide: 0.5 })).toEqual({ voiceMode: 'poly', glide: 0.5 })
    expect(rack.setVoiceModeSettings({ voiceMode: 'legato' }, 'fm')).toEqual({
      voiceMode: 'legato',
      glide: 0,
    })
    expect(rack.voiceModeSettings()).toEqual({ voiceMode: 'poly', glide: 0.5 })
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: GROUP.subtractive, params: { glide: 0.5 } },
    ])
    rack.noteOn(C4, 100, 'kbd')
    expect(port.spawns()[0]?.params).toMatchObject({ glide: 0.5 })
  })

  it('works while SC is off, and refuses a bad patch without changing anything', () => {
    const rack = makeRack()
    rack.setVoiceModeSettings({ voiceMode: 'mono', glide: 2 })
    for (const bad of [{ glide: 2.5 }, { glide: -1 }, { voiceMode: 'unison' }, { extra: 1 }]) {
      expect(() => rack.setVoiceModeSettings(bad as never)).toThrow()
    }
    expect(rack.voiceModeSettings()).toEqual({ voiceMode: 'mono', glide: 2 })
  })

  it('legato: a second key retunes the sounding voice by node, at once — no new voice', () => {
    const { rack, port } = playing()
    rack.setVoiceModeSettings({ voiceMode: 'legato' })
    expect(rack.noteOn(C4, 100, 'kbd')).toBe(1000)
    expect(rack.noteOn(E4, 100, 'midi')).toBe(1000)
    expect(port.spawns()).toHaveLength(1)
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: { freq: midiToFreq(E4) } }])
    expect(rack.snapshot().voices).toEqual([
      { engine: 'subtractive', nodeId: 1000, source: 'midi', note: E4, state: 'held' },
    ])
  })

  it('mono: a second key force-releases the voice and spawns the new note', () => {
    const { rack, port } = playing()
    rack.setVoiceModeSettings({ voiceMode: 'mono' })
    rack.noteOn(C4, 100, 'kbd')
    expect(rack.noteOn(E4, 100, 'kbd')).toBe(1001)
    expect(
      port.sent.map((sent) => [sent.op, sent.nodeId, sent.params.freq ?? sent.params.gate]),
    ).toEqual([
      ['/s_new', 1000, midiToFreq(C4)],
      ['/n_set', 1000, STEAL.gate],
      ['/s_new', 1001, midiToFreq(E4)],
    ])
  })

  it('with glide on, a new voice is told the last note’s pitch to glide from; without, glideFrom is 0', () => {
    const { rack, port } = playing()
    rack.noteOn(C4, 100, 'kbd')
    rack.setVoiceModeSettings({ glide: 0.3 })
    rack.noteOn(E4, 100, 'kbd')
    expect(port.spawns().map((s) => [s.params.freq, s.params.glideFrom])).toEqual([
      [midiToFreq(C4), 0],
      [midiToFreq(E4), midiToFreq(C4)],
    ])
  })

  it('scheduled: a legato retune and a gliding spawn go out in the bundle at their time', () => {
    const { rack, port } = playing()
    rack.setVoiceModeSettings({ voiceMode: 'legato', glide: 0.1 })
    rack.scheduleNoteOn('subtractive', C4, 100, 'arp', T)
    expect(rack.scheduleNoteOn('subtractive', E4, 100, 'arp', T + 100)).toBe(1000)
    expect(port.bundles[1]).toEqual({
      timetag: ntpTimetag(T + 100),
      messages: [nSetMessage(1000, { freq: midiToFreq(E4) })],
    })

    rack.setVoiceModeSettings({ voiceMode: 'poly' })
    rack.scheduleNoteOn('subtractive', C4, 100, 'arp', T + 200)
    const last = port.bundles.at(-1)
    expect(last?.timetag).toBe(ntpTimetag(T + 200))
    expect(last?.messages.map((message) => message.address)).toEqual(['/s_new'])
    expect(port.spawns()).toEqual([])
    const args = last?.messages[0]?.args ?? []
    expect(args[args.indexOf('glideFrom') + 1]).toBeCloseTo(midiToFreq(E4), 3)
    // Immediate: only the glide knob on the group. The mode change's release of
    // the pending voice is scheduled at its start, like any send to it.
    expect(port.sent).toEqual([{ op: '/n_set', nodeId: GROUP.subtractive, params: { glide: 0.1 } }])
    expect(port.bundles[2]).toEqual({
      timetag: ntpTimetag(T),
      messages: [nSetMessage(1000, RELEASE)],
    })
  })

  it('a mode change releases the engine’s held voices', () => {
    const { rack, port } = playing()
    rack.noteOn(C4, 100, 'kbd')
    rack.noteOn(E4, 100, 'kbd')
    rack.setVoiceModeSettings({ voiceMode: 'mono' })
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: 1000, params: RELEASE },
      { op: '/n_set', nodeId: 1001, params: RELEASE },
    ])
  })
})

describe('EngineRack: the note pipeline — transpose, scale lock, chord (#52)', () => {
  const T = 1_700_000_000_000.5
  const C_MAJOR_TRIAD = {
    scale: { root: 0, name: 'major' as const },
    chord: { shape: 'triad' as const },
  }
  const freqs = (port: FakePort) => port.spawns().map((s) => s.params.freq)

  it('every engine starts with scale lock off, no chord and no transpose: a key plays as pressed', () => {
    const { rack, port } = playing()
    for (const engine of ENGINE_IDS) {
      expect(rack.scaleChordSettings(engine)).toEqual({
        scale: { root: 0, name: 'chromatic' },
        stepWheel: false,
        chord: { shape: 'none', spread: 0, user: [0] },
      })
    }
    expect(rack.transpose).toBe(0)
    rack.noteOn(61, 100, 'kbd')
    expect(freqs(port)).toEqual([midiToFreq(61)])
  })

  it('a one-finger triad in C major on D plays D F A, lowest first; the key-up releases all three', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    expect(rack.noteOn(62, 100, 'midi')).toBe(1000)
    expect(freqs(port)).toEqual([midiToFreq(62), midiToFreq(65), midiToFreq(69)])
    expect(rack.snapshot().voices.map((v) => v.note)).toEqual([62, 65, 69])
    rack.noteOff(62, 'midi')
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: 1000, params: RELEASE },
      { op: '/n_set', nodeId: 1001, params: RELEASE },
      { op: '/n_set', nodeId: 1002, params: RELEASE },
    ])
  })

  it('settings are per engine (default: the active one), work while SC is off, and refuse a bad patch', () => {
    const rack = makeRack()
    expect(rack.setScaleChordSettings({ chord: { spread: 2 } }, 'fm')).toEqual({
      scale: { root: 0, name: 'chromatic' },
      stepWheel: false,
      chord: { shape: 'none', spread: 2, user: [0] },
    })
    expect(rack.scaleChordSettings().chord.spread).toBe(0)
    for (const bad of [
      { chord: { shape: 'eleventh' } },
      { scale: { root: 12, name: 'major' } },
      { x: 1 },
    ]) {
      expect(() => rack.setScaleChordSettings(bad as never)).toThrow()
    }
    expect(rack.scaleChordSettings('fm').chord.spread).toBe(2)
  })

  it('transpose is global, ±24, the first stage; a bad value throws and changes nothing', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    expect(rack.setTranspose(1)).toBe(1)
    rack.noteOn(60, 100, 'kbd') // C# → snapped to C → C E G
    expect(freqs(port)).toEqual([midiToFreq(60), midiToFreq(64), midiToFreq(67)])
    for (const bad of [25, -25, 0.5]) expect(() => rack.setTranspose(bad)).toThrow()
    expect(rack.transpose).toBe(1)
    rack.select('fm')
    rack.noteOn(60, 100, 'kbd')
    expect(freqs(port).at(-1)).toBe(midiToFreq(61))
  })

  it('a held key is released by its own number after transpose, scale and chord all change', () => {
    const { rack } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    rack.noteOn(62, 100, 'kbd')
    rack.setTranspose(5)
    rack.setScaleChordSettings({ scale: { root: 3, name: 'blues' }, chord: { shape: 'ninth' } })
    rack.noteOff(62, 'kbd')
    expect(rack.snapshot().voices.every((v) => v.state === 'released')).toBe(true)
    expect(rack.snapshot().voices).toHaveLength(3)
  })

  it('a key the pipeline drops sounds nothing and returns null', () => {
    const { rack, port } = playing()
    rack.setTranspose(24)
    expect(rack.noteOn(120, 100, 'kbd')).toBeNull()
    expect(port.spawns()).toEqual([])
    expect(() => rack.noteOn(128, 100, 'kbd')).toThrow(RangeError)
  })

  it('mono and legato ignore chord mode: the scale-locked, transposed note plays alone (49.6)', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    rack.setVoiceModeSettings({ voiceMode: 'mono' })
    rack.noteOn(63, 100, 'kbd')
    expect(freqs(port)).toEqual([midiToFreq(62)])
    rack.noteOff(63, 'kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('a playNotes phrase plays as written (D3)', async () => {
    vi.useFakeTimers()
    const { rack, port } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    rack.setTranspose(3)
    const played = rack.playNotes([{ note: 61, velocity: 64, start: 0, duration: 0.1 }])
    await vi.advanceTimersByTimeAsync(200)
    await played
    expect(freqs(port)).toEqual([midiToFreq(61)])
  })

  it('scheduled notes (the arp, after the chord stage) bypass it too', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    rack.setTranspose(3)
    rack.scheduleNoteOn('subtractive', 61, 100, 'arp', T)
    expect(port.bundles).toHaveLength(1)
    expect(port.bundles[0]?.messages).toHaveLength(1)
    const args = port.bundles[0]?.messages[0]?.args ?? []
    expect(args[args.indexOf('freq') + 1]).toBeCloseTo(midiToFreq(61), 3)
  })

  it('execute noteOn from any source goes through the pipeline', async () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings(C_MAJOR_TRIAD)
    await rack.execute({ op: 'noteOn', note: 62, velocity: 90, source: 'mcp' })
    expect(freqs(port)).toEqual([midiToFreq(62), midiToFreq(65), midiToFreq(69)])
    await rack.execute({ op: 'noteOff', note: 62, source: 'mcp' })
    expect(port.sets()).toHaveLength(3)
  })
})

describe('EngineRack: chord pads (#164)', () => {
  const freqs = (port: FakePort) => port.spawns().map((s) => s.params.freq)
  const hz = (notes: number[]) => notes.map(midiToFreq)

  it('a pad plays the Chord pill’s voicing on that degree of the Scale pill’s scale, chord mode and scale lock aside', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 2, name: 'major' }, chord: { shape: 'seventh' } })
    expect(rack.padOn(2, 4, 100, 'typing')).toBe(1000)
    // E minor seventh in D major: E G B D.
    expect(freqs(port)).toEqual(hz([64, 67, 71, 74]))
    expect(rack.snapshot().voices.map((v) => [v.note, v.source])).toEqual([
      [64, 'typing'],
      [67, 'typing'],
      [71, 'typing'],
      [74, 'typing'],
    ])
  })

  it('with chord mode on it is still one voicing, never a chord of chords', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.padOn(5, 4, 100, 'typing')
    expect(freqs(port)).toEqual(hz([67, 71, 74]))
  })

  it('with the scale chromatic (scale lock off) and no chord shape it plays C major’s degree note', () => {
    const { rack, port } = playing()
    rack.padOn(3, 4, 100, 'typing')
    expect(freqs(port)).toEqual(hz([64]))
  })

  it('transpose moves it; scale lock never snaps it back', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.setTranspose(1)
    rack.padOn(1, 4, 100, 'typing')
    expect(freqs(port)).toEqual(hz([61, 65, 68]))
  })

  it('the key-up releases what it started, though the scale, the voicing and the transpose changed meanwhile', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.padOn(1, 4, 100, 'typing')
    rack.setScaleChordSettings({ scale: { root: 9, name: 'blues' }, chord: { shape: 'ninth' } })
    rack.setTranspose(7)
    rack.padOff(1, 'typing')
    expect(port.sets()).toEqual([
      { op: '/n_set', nodeId: 1000, params: RELEASE },
      { op: '/n_set', nodeId: 1001, params: RELEASE },
      { op: '/n_set', nodeId: 1002, params: RELEASE },
    ])
  })

  it('a pad never shares its notes with a played key of the same source', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    // A played C4 is a triad too: C E G, twice over, each owned by its own key.
    rack.noteOn(60, 100, 'typing')
    rack.padOn(1, 4, 100, 'typing')
    expect(rack.snapshot().voices).toHaveLength(6)
    rack.noteOff(60, 'typing')
    expect(port.sets().map((set) => set.nodeId)).toEqual([1000, 1001, 1002])
    rack.padOff(1, 'typing')
    expect(rack.snapshot().voices.every((v) => v.state === 'released')).toBe(true)
  })

  it('its source’s pedal sustains it, and releaseSource lets it go', () => {
    const { rack } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.sustain(true, 'typing')
    rack.padOn(1, 4, 100, 'typing')
    rack.padOff(1, 'typing')
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual([
      'sustained',
      'sustained',
      'sustained',
    ])
    rack.releaseSource('typing')
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual(['released', 'released', 'released'])
  })

  it('mono plays the pad’s lowest note alone (49.6)', () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.setVoiceModeSettings({ voiceMode: 'mono' })
    rack.padOn(4, 4, 100, 'typing')
    expect(freqs(port)).toEqual(hz([65]))
    rack.padOff(4, 'typing')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
  })

  it('a pad under its source’s soft pedal plays softer, like a played key (#169)', () => {
    const { rack, port } = playing()
    rack.soft(true, 'typing')
    rack.padOn(1, 4, 100, 'typing')
    rack.noteOn(72, 100, 'typing')
    const [pad, key] = port.spawns().map((s) => s.params.amp)
    expect(pad).toBe(key)
    expect(pad).toBeLessThan(velocityToAmp(100) as number)
  })

  it('execute: pad on needs an octave and a velocity, pad off needs only the degree', async () => {
    const { rack, port } = playing()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    await rack.execute({
      op: 'pad',
      degree: 8,
      on: true,
      octave: 3,
      velocity: 90,
      source: 'typing',
    })
    expect(freqs(port)).toEqual(hz([60, 64, 67]))
    await rack.execute({ op: 'pad', degree: 8, on: false, source: 'typing' })
    expect(port.sets()).toHaveLength(3)
    for (const bad of [
      { op: 'pad', degree: 1, on: true, source: 'typing' },
      { op: 'pad', degree: 1, on: true, octave: 4, source: 'typing' },
      { op: 'pad', degree: 0, on: false, source: 'typing' },
      { op: 'pad', degree: 9, on: false, source: 'typing' },
      { op: 'pad', degree: 1, on: false, source: 'arp' },
      { op: 'pad', degree: 1, on: true, octave: 10, velocity: 90, source: 'typing' },
    ]) {
      await expect(rack.execute(bad), JSON.stringify(bad)).rejects.toThrow()
    }
  })
})

describe('EngineRack: the arp (#56)', () => {
  const START = 1_700_000_000_000
  const LEAD = ARP_START_LEAD_MS
  /** 120 BPM, 1/16. */
  const STEP = 125

  /** The clock's and the arp's time, driven by hand. */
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
            .filter(([, t]) => t.at <= to)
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

  function arpRack(opts: { random?: () => number } = {}) {
    const time = handTime()
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const { rack, port } = playing({ clock, arp: { timers: time.timers, ...opts } })
    rack.setArpSettings({ on: true })
    return { rack, port, time, clock }
  }

  const argOf = (message: OscMessage | undefined, name: string) => {
    const args = message?.args ?? []
    return args[args.indexOf(name) + 1]
  }
  /** Every scheduled `/s_new`: [MIDI note, timetag]. */
  const stepNotes = (port: FakePort) =>
    port.bundles.flatMap((b) =>
      b.messages
        .filter((m) => m.address === '/s_new')
        .map((m) => [
          Math.round(69 + 12 * Math.log2((argOf(m, 'freq') as number) / 440)),
          b.timetag,
        ]),
    )
  const notesOnly = (port: FakePort) => stepNotes(port).map(([note]) => note)

  it('every engine starts with its arp off: defaults, and a patch per engine', () => {
    const rack = makeRack()
    for (const engine of ENGINE_IDS) expect(rack.arpSettings(engine)).toEqual(DEFAULT_ARP_SETTINGS)
    expect(rack.setArpSettings({ on: true, octaves: 2 }, 'fm')).toEqual({
      ...DEFAULT_ARP_SETTINGS,
      on: true,
      octaves: 2,
    })
    expect(rack.arpSettings('subtractive')).toEqual(DEFAULT_ARP_SETTINGS)
    for (const bad of [{ octaves: 5 }, { gate: 0 }, { mode: 'updown' }, { bpm: 120 }]) {
      expect(() => rack.setArpSettings(bad as never)).toThrow()
    }
    expect(rack.arpSettings('fm').octaves).toBe(2)
  })

  it('with the arp on, a live note joins the set: steps go out as bundles, owned by source arp', () => {
    const { rack, port, time } = arpRack()
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    rack.noteOn(64, 100, 'kbd')
    rack.noteOn(67, 100, 'kbd')
    expect(port.spawns()).toEqual([])
    time.advanceTo(START + LEAD + 3 * STEP)
    expect(stepNotes(port)).toEqual([
      [60, ntpTimetag(START + LEAD)],
      [64, ntpTimetag(START + LEAD + STEP)],
      [67, ntpTimetag(START + LEAD + 2 * STEP)],
      [60, ntpTimetag(START + LEAD + 3 * STEP)],
    ])
    expect(new Set(rack.snapshot().voices.map((v) => v.source))).toEqual(new Set(['arp']))
  })

  it('the set is what the earlier stages made: transpose, scale lock, chord expansion (D4)', () => {
    const { rack, port, time } = arpRack()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.setTranspose(2)
    rack.noteOn(60, 100, 'kbd') // D: the triad D F A
    time.advanceTo(START + LEAD + 3 * STEP)
    expect(notesOnly(port)).toEqual([62, 65, 69, 62])
  })

  it('a chord pad feeds the arp like a played chord, and its key-up takes it out (#164)', () => {
    const { rack, port, time } = arpRack()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    expect(rack.padOn(2, 4, 100, 'typing')).toBeNull()
    expect(port.spawns()).toEqual([])
    time.advanceTo(START + LEAD + 3 * STEP)
    expect(notesOnly(port)).toEqual([62, 65, 69, 62])
    rack.padOff(2, 'typing')
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(notesOnly(port)).toEqual([62, 65, 69, 62])
  })

  it('a key-up removes its notes from the set; the sounding step ends by its gate', () => {
    const { rack, port, time } = arpRack()
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(72, 100, 'kbd')
    time.advanceTo(START + LEAD + STEP)
    rack.noteOff(60, 'kbd')
    rack.noteOff(72, 'kbd')
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(notesOnly(port)).toEqual([60, 72])
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual(['released', 'released'])
  })

  it('the pedal does not latch: a pedalled key leaves the set, but each step note-off is sustained', () => {
    const { rack, port, time } = arpRack()
    rack.sustain(true, 'midi')
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    time.advanceTo(START + LEAD + 5 * STEP)
    expect(notesOnly(port)).toEqual([60])
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual(['sustained'])
    rack.sustain(false, 'midi')
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual(['released'])
  })

  it('a key pressed under the soft pedal steps the arp softer for as long as it is held (#169)', () => {
    const { rack, port, time } = arpRack()
    const ampsOf = () =>
      port.bundles.flatMap((b) =>
        b.messages.filter((m) => m.address === '/s_new').map((m) => argOf(m, 'amp')),
      )
    rack.soft(true, 'kbd')
    rack.noteOn(60, 100, 'kbd')
    // The pedal up before the steps: the key went in soft, so its steps stay soft.
    rack.soft(false, 'kbd')
    rack.noteOn(64, 100, 'kbd')
    time.advanceTo(START + LEAD + 3 * STEP)
    expect(ampsOf()).toEqual([
      velocityToAmp(60),
      velocityToAmp(100),
      velocityToAmp(60),
      velocityToAmp(100),
    ])
  })

  it("releaseSource removes that source's keys from the set; a latched set survives it", () => {
    const { rack, port, time } = arpRack()
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(72, 100, 'midi:a')
    rack.releaseSource('kbd')
    time.advanceTo(START + LEAD + 3 * STEP)
    expect(notesOnly(port)).toEqual([60, 72, 72, 72])
    rack.setArpSettings({ latch: true })
    rack.releaseSource('midi:a')
    time.advanceTo(START + LEAD + 5 * STEP)
    expect(notesOnly(port).slice(4)).toEqual([72, 72])
  })

  it('allNotesOff clears the latched set and stops the arp, its step released', () => {
    const { rack, port, time } = arpRack()
    rack.setArpSettings({ latch: true })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    time.advanceTo(START + LEAD + STEP)
    port.startNode(1000)
    rack.allNotesOff()
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(notesOnly(port)).toEqual([60, 60])
    expect(rack.snapshot().voices.every((v) => v.state === 'released')).toBe(true)
  })

  it('stopArp (the renderer gone) clears the latch and stops', () => {
    const { rack, port, time } = arpRack()
    rack.setArpSettings({ latch: true })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    rack.stopArp()
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(notesOnly(port)).toEqual([60])
  })

  it('a CmdPeriod (Panic) clears and stops the arp at once, sending nothing more', () => {
    const { rack, port, time } = arpRack()
    rack.noteOn(60, 100, 'kbd')
    const bundles = port.bundles.length
    port.emit('cmdPeriod', 1)
    port.master()
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(port.bundles).toHaveLength(bundles)
    expect(port.sets()).toEqual([])
  })

  it('a CmdPeriod logs one line when it clears a running arp, and none when the arp holds nothing', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rack, port } = arpRack()
    port.emit('cmdPeriod', 1)
    expect(errors).not.toHaveBeenCalled()
    rack.noteOn(60, 100, 'kbd')
    port.emit('cmdPeriod', 1)
    expect(errors).toHaveBeenCalledOnce()
    expect(errors.mock.calls[0]?.[0]).toMatch(/^\[usyn\] .*arp/)
    errors.mockRestore()
  })

  it('a switch to an engine whose latch is off lets the latched set go; the sounding step ends by its gate (#62)', () => {
    const { rack, port, time } = arpRack()
    rack.setArpSettings({ latch: true })
    rack.setArpSettings({ on: true, latch: false }, 'fm')
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    time.advanceTo(START + LEAD + 10)
    port.startNode(1000)
    rack.select('fm')
    // Not cut now: no immediate release of the sounding step.
    expect(port.sets()).toEqual([])
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(notesOnly(port)).toEqual([60])
    expect(port.sets()).toEqual([])
    const released = port.bundles.filter((b) =>
      b.messages.some((m) => m.address === '/n_set' && m.args[0] === 1000),
    )
    expect(released.map((b) => b.timetag)).toEqual([ntpTimetag(START + LEAD + STEP / 2)])
    expect(rack.snapshot().voices.map((v) => v.state)).toEqual(['released'])
  })

  it('an engine switch plays the newly active engine from the next step', () => {
    const { rack, time } = arpRack()
    rack.setArpSettings({ on: true }, 'fm')
    rack.noteOn(60, 100, 'kbd')
    time.advanceTo(START + LEAD + 10)
    rack.select('fm')
    time.advanceTo(START + LEAD + 2 * STEP)
    expect(rack.snapshot().voices.map((v) => [v.engine, v.note])).toEqual([
      ['subtractive', 60],
      ['fm', 60],
      ['fm', 60],
    ])
  })

  it("turning the active engine's arp off clears the set and releases its steps", () => {
    const { rack, port, time } = arpRack()
    rack.noteOn(60, 100, 'kbd')
    port.startNode(1000)
    rack.setArpSettings({ on: false })
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1000, params: RELEASE }])
    time.advanceTo(START + LEAD + 10 * STEP)
    expect(notesOnly(port)).toEqual([60])
    // Live notes play as before.
    rack.noteOn(62, 100, 'kbd')
    expect(port.spawns().map((s) => s.nodeId)).toEqual([1001])
  })

  it('legato: one voice retuned per step (/n_set freq at the step time), the gate ignored', () => {
    const { rack, port, time } = arpRack()
    rack.setVoiceModeSettings({ voiceMode: 'legato' })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(64, 100, 'kbd')
    time.advanceTo(START + LEAD + 2 * STEP)
    const sent = port.bundles.flatMap((b) => b.messages.map((m) => [m.address, b.timetag]))
    expect(sent).toEqual([
      ['/s_new', ntpTimetag(START + LEAD)],
      ['/n_set', ntpTimetag(START + LEAD + STEP)],
      ['/n_set', ntpTimetag(START + LEAD + 2 * STEP)],
    ])
    expect(argOf(port.bundles[1]?.messages[0], 'freq')).toBeCloseTo(midiToFreq(64), 6)
    expect(rack.snapshot().voices).toHaveLength(1)
  })

  it("mono: a voice per step, the old one stolen at the new one's start", () => {
    const { rack, time } = arpRack()
    rack.setVoiceModeSettings({ voiceMode: 'mono' })
    rack.setArpSettings({ gate: 1 })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(64, 100, 'kbd')
    time.advanceTo(START + LEAD + STEP)
    expect(
      rack.snapshot().voices.filter((v) => v.state === 'pending' || v.state === 'held'),
    ).toHaveLength(1)
  })

  describe('the arp pattern (#135, 74.11)', () => {
    const ACCENT = { kind: 'play', accent: true } as const
    const PLAY = { kind: 'play', accent: false } as const
    const REST = { kind: 'rest', accent: false } as const
    const TIE = { kind: 'tie', accent: false } as const
    const stepAmps = (port: FakePort) =>
      port.bundles.flatMap((b) =>
        b.messages.filter((m) => m.address === '/s_new').map((m) => argOf(m, 'amp') as number),
      )
    /** The timetags of the releases sent to voice `nodeId`. */
    const releasesOf = (port: FakePort, nodeId: number) =>
      port.bundles
        .filter((b) => b.messages.some((m) => m.address === '/n_set' && m.args[0] === nodeId))
        .map((b) => b.timetag)

    it('a row is part of the arp settings: a patch with one replaces it whole, one without leaves it, an empty one clears it', () => {
      const rack = makeRack()
      expect(rack.setArpSettings({ pattern: [ACCENT, REST, TIE] })).toEqual({
        ...DEFAULT_ARP_SETTINGS,
        pattern: [ACCENT, REST, TIE],
      })
      expect(rack.setArpSettings({ on: true, gate: 0.3 }).pattern).toEqual([ACCENT, REST, TIE])
      expect(rack.setPerformance({ glide: 0.2 }).arp.pattern).toEqual([ACCENT, REST, TIE])
      expect(rack.setPerformance({ arp: { pattern: [REST] } }).arp.pattern).toEqual([REST])
      expect(
        rack.perform({ action: 'set', performance: { arp: { pattern: [TIE, PLAY] } } }).performance
          .arp.pattern,
      ).toEqual([TIE, PLAY])
      expect(rack.arpSettings('fm')).toEqual(DEFAULT_ARP_SETTINGS)
      expect(rack.setArpSettings({ pattern: [] })).toEqual({
        ...DEFAULT_ARP_SETTINGS,
        on: true,
        gate: 0.3,
      })
      expect('pattern' in rack.arpSettings()).toBe(false)
    })

    it('a row the schema refuses throws and leaves the row in place', () => {
      const rack = makeRack()
      rack.setArpSettings({ pattern: [PLAY, REST] })
      const seventeen = Array.from({ length: 17 }, () => PLAY)
      for (const bad of [seventeen, [{ kind: 'slide', accent: false }], 'x.-X']) {
        expect(() => rack.setArpSettings({ pattern: bad } as never)).toThrow()
        expect(() => rack.setPerformance({ arp: { pattern: bad } } as never)).toThrow()
      }
      expect(rack.arpSettings().pattern).toEqual([PLAY, REST])
    })

    it('a rest sends no voice and the grid runs on; an accent sends a louder one', () => {
      const { rack, port, time } = arpRack()
      rack.setArpSettings({ pattern: [ACCENT, REST, PLAY] })
      rack.noteOn(60, 100, 'kbd')
      time.advanceTo(START + LEAD + 2 * STEP)
      expect(stepNotes(port)).toEqual([
        [60, ntpTimetag(START + LEAD)],
        [60, ntpTimetag(START + LEAD + 2 * STEP)],
      ])
      const [accented, plain] = stepAmps(port) as [number, number]
      expect(plain).toBeCloseTo((MAX_VOICE_AMP * 100) / 127, 9)
      expect(accented).toBeCloseTo((MAX_VOICE_AMP * 124) / 127, 9)
    })

    it('an accent never sends a velocity past 127', () => {
      const { rack, port, time } = arpRack()
      rack.setArpSettings({ pattern: [ACCENT] })
      rack.noteOn(60, 120, 'kbd')
      time.advanceTo(START + LEAD + 10)
      expect(stepAmps(port)).toEqual([MAX_VOICE_AMP])
    })

    it('a tie sends no voice: the one before it is released by the gate of the tied step', () => {
      const { rack, port, time } = arpRack()
      rack.setArpSettings({ pattern: [PLAY, TIE] })
      rack.noteOn(60, 100, 'kbd')
      time.advanceTo(START + LEAD + 10)
      port.startNode(1000)
      time.advanceTo(START + LEAD + STEP + STEP / 2)
      expect(notesOnly(port)).toEqual([60])
      expect(releasesOf(port, 1000)).toEqual([ntpTimetag(START + LEAD + STEP + STEP / 2)])
    })

    it('a row edited mid-tie: the tied voice is released where the next step starts its own', () => {
      const { rack, port, time } = arpRack()
      rack.setArpSettings({ pattern: [PLAY, TIE, TIE, TIE] })
      rack.noteOn(60, 100, 'kbd')
      time.advanceTo(START + LEAD + 10)
      port.startNode(1000)
      rack.setArpSettings({ pattern: [PLAY] })
      time.advanceTo(START + LEAD + STEP)
      expect(stepNotes(port)).toEqual([
        [60, ntpTimetag(START + LEAD)],
        [60, ntpTimetag(START + LEAD + STEP)],
      ])
      expect(releasesOf(port, 1000)).toEqual([ntpTimetag(START + LEAD + STEP)])
    })

    it('a tied voice is released when the arp is turned off, at a key-up that empties the set, and by Init', async () => {
      const held = (rack: EngineRack) =>
        rack.snapshot().voices.filter((v) => v.state === 'pending' || v.state === 'held')
      const tiedOn = () => {
        const ctx = arpRack()
        ctx.rack.setArpSettings({ pattern: [PLAY, TIE, TIE, TIE] })
        ctx.rack.noteOn(60, 100, 'kbd')
        ctx.time.advanceTo(START + LEAD + 10)
        ctx.port.startNode(1000)
        expect(held(ctx.rack)).toHaveLength(1)
        return ctx
      }
      const off = tiedOn()
      off.rack.setArpSettings({ on: false })
      expect(held(off.rack)).toEqual([])

      const keyUp = tiedOn()
      keyUp.rack.noteOff(60, 'kbd')
      keyUp.time.advanceTo(START + LEAD + 2 * STEP)
      expect(held(keyUp.rack)).toEqual([])
      expect(releasesOf(keyUp.port, 1000)).toEqual([ntpTimetag(START + LEAD + STEP)])

      const init = tiedOn()
      await init.rack.execute({ op: 'presets', action: 'init' })
      expect(held(init.rack)).toEqual([])
      expect(init.rack.arpSettings()).toEqual(DEFAULT_ARP_SETTINGS)
    })

    it('a tied voice on the old engine is released at the next step after an engine switch', () => {
      const { rack, port, time } = arpRack()
      rack.setArpSettings({ pattern: [PLAY, TIE, TIE, TIE] })
      rack.setArpSettings({ on: true, pattern: [PLAY, TIE, TIE, TIE] }, 'fm')
      rack.noteOn(60, 100, 'kbd')
      time.advanceTo(START + LEAD + 10)
      port.startNode(1000)
      rack.select('fm')
      time.advanceTo(START + LEAD + 3 * STEP)
      expect(releasesOf(port, 1000)).toEqual([ntpTimetag(START + LEAD + STEP)])
      // fm's ties at steps 1-3 have nothing of fm's to extend: silent.
      expect(notesOnly(port)).toEqual([60])
    })
  })

  it('with SC off a note does not start the arp', () => {
    const time = handTime()
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const rack = makeRack({ clock, arp: { timers: time.timers } })
    rack.setArpSettings({ on: true })
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(() => rack.noteOn(128, 100, 'kbd')).toThrow(/0–127/)
    expect(() => rack.noteOn(60, 0, 'kbd')).toThrow(/1–127/)
  })
})

describe('EngineRack: channel strips (#88)', () => {
  const stripSets = (port: FakePort) => port.stripSent

  it('starts every strip at its default, in its state and snapshot', () => {
    const rack = makeRack()
    expect(rack.strips()).toEqual(defaultStrips())
    expect(rack.snapshot().strips).toEqual(defaultStrips())
  })

  it('sends a strip change to that strip node at once, as its level, pan and on', () => {
    const { rack, port } = playing()
    port.stripSent.length = 0
    expect(rack.setStrip('fm', { levelDb: -6, pan: -1 })).toEqual({
      ...DEFAULT_STRIP,
      levelDb: -6,
      pan: -1,
    })
    expect(stripSets(port)).toEqual([
      {
        op: '/n_set',
        nodeId: stripNodeId('fm'),
        params: {
          levelDb: -6,
          pan: -1,
          on: 1,
          sendReverb: 0,
          sendDelay: 0,
          sendDrive: 0,
          toBench: 0,
        },
      },
    ])
    expect(rack.strips().fm).toEqual({ ...DEFAULT_STRIP, levelDb: -6, pan: -1 })
  })

  it('a solo reaches every other strip, and lifting it turns them back on', () => {
    const { rack, port } = playing()
    port.stripSent.length = 0
    rack.setStrip('fm', { solo: true })
    const silenced = stripSets(port)
    expect(silenced.map((sent) => sent.nodeId).sort()).toEqual(
      stripNodeIds()
        .filter((id) => id !== stripNodeId('fm'))
        .sort(),
    )
    expect(silenced.every((sent) => sent.params.on === 0)).toBe(true)
    port.stripSent.length = 0
    rack.setStrip('fm', { solo: false })
    expect(stripSets(port)).toHaveLength(ENGINE_IDS.length - 1)
    expect(stripSets(port).every((sent) => sent.params.on === 1)).toBe(true)
  })

  it('sends nothing for a change that leaves every strip node as it was', () => {
    const { rack, port } = playing()
    rack.setStrip('fm', { mute: true })
    port.stripSent.length = 0
    rack.setStrip('subtractive', { solo: false })
    rack.setStrip('fm', { mute: true })
    expect(stripSets(port)).toEqual([])
  })

  /** Every strip node's full controls, as the rack sends them to a tree. */
  const everyStrip = (strips = defaultStrips()) => {
    const controls = stripControls(strips)
    return ENGINE_IDS.map((engine) => ({
      op: '/n_set',
      nodeId: stripNodeId(engine),
      params: { ...controls[engine] },
    }))
  }

  it('sends every strip node its full controls when a generation starts (they spawn silent)', () => {
    const rack = makeRack()
    rack.setStrip('physical', { mute: true })
    const port = new FakePort()
    rack.attach(port)
    expect(stripSets(port)).toEqual([])
    port.setState('ready')
    expect(stripSets(port)).toEqual(everyStrip(rack.strips()))
    expect(stripSets(port).find((s) => s.nodeId === stripNodeId('physical'))?.params.on).toBe(0)
  })

  it('a rack attaching to a running tree overrides the strip state another rack left there', () => {
    const { rack: first, port } = playing()
    first.setStrip('fm', { mute: true })
    first.dispose()
    port.stripSent.length = 0
    const second = makeRack()
    second.attach(port)
    expect(stripSets(port)).toEqual(everyStrip())
    expect(stripSets(port).find((s) => s.nodeId === stripNodeId('fm'))?.params.on).toBe(1)
  })

  it('re-sends every strip after the tree is rebuilt (CmdPeriod)', () => {
    const { rack, port } = playing()
    rack.setStrip('fm', { levelDb: -12 })
    port.stripSent.length = 0
    port.master()
    expect(stripSets(port)).toEqual(everyStrip(rack.strips()))
  })

  it('refuses an unknown engine or a bad patch and changes nothing', () => {
    const { rack, port } = playing()
    port.stripSent.length = 0
    expect(() => rack.setStrip('nope' as EngineId, { mute: true })).toThrow()
    expect(() => rack.setStrip('fm', { levelDb: 7 })).toThrow()
    expect(() => rack.setStrip('fm', { out: 0 } as never)).toThrow()
    expect(rack.strips()).toEqual(defaultStrips())
    expect(stripSets(port)).toEqual([])
  })

  it('emits its state when a strip changes', () => {
    vi.useFakeTimers()
    try {
      const rack = makeRack()
      const states: RackState[] = []
      rack.on('state', (state) => states.push(state))
      rack.setStrip('fm', { pan: 0.5 })
      vi.advanceTimersByTime(RACK_EVENT_WINDOW_MS)
      expect(states.at(-1)?.strips.fm.pan).toBe(0.5)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('EngineRack: inserts (#90)', () => {
  const insertSpawns = (port: FakePort) =>
    port.spawns().filter((sent) => sent.def.startsWith('usyn-insert-'))

  it('starts with every slot empty, in its state', () => {
    const rack = makeRack()
    expect(rack.inserts().fm).toEqual([null, null, null, null])
    expect(rack.snapshot().inserts.fm).toEqual([null, null, null, null])
  })

  it('puts an insert before the engine’s strip node and shows it in its state', () => {
    const { rack, port } = playing()
    expect(rack.setInsert('fm', 0, { type: 'drive' })).toMatchObject({ type: 'drive' })
    expect(insertSpawns(port)).toEqual([
      expect.objectContaining({
        def: 'usyn-insert-drive',
        addAction: 2,
        target: stripNodeId('fm'),
      }),
    ])
    expect(rack.snapshot().inserts.fm[0]).toMatchObject({ type: 'drive', bypass: false })
  })

  it('rebuilds every chain on the tree a CmdPeriod rebuilt, but not twice on the boot’s own tree', () => {
    const { rack, port } = playing()
    rack.setInsert('fm', 0, { type: 'drive' })
    rack.setInsert('fm', 1, { type: 'eq' })
    port.sent.length = 0
    port.master(1000) // the tree the generation started on
    expect(insertSpawns(port)).toEqual([])
    port.emit('cmdPeriod', 1)
    port.master(1001)
    expect(insertSpawns(port).map((sent) => sent.def)).toEqual([
      'usyn-insert-eq',
      'usyn-insert-drive',
    ])
  })

  describe('a stray effect node on a rebuilt tree (#97)', () => {
    const frees = (port: FakePort) =>
      [...port.sent, ...port.returnSent, ...port.modSent]
        .filter((sent) => sent.op === '/n_free')
        .map((sent) => sent.nodeId)

    it('an insert whose /s_new landed on the rebuilt tree before the rack heard of the CmdPeriod is freed', async () => {
      const { rack, port } = playing()
      rack.setInsert('fm', 0, { type: 'drive' })
      const stray = insertSpawns(port).at(-1)?.nodeId as number
      port.emit('cmdPeriod', 1)
      port.sent.length = 0
      // scsynth ran that /s_new after the rebuild: the node lives on the new tree.
      port.tree.set(STRIPS_GROUP, [{ node: stray, def: 'usyn-insert-drive' }])
      port.master(1001)
      const respawned = insertSpawns(port).at(-1)?.nodeId as number
      // What the query really sees: the stray, then the insert the rack just spawned.
      port.tree.get(STRIPS_GROUP)?.push({ node: respawned, def: 'usyn-insert-drive' })
      await vi.waitFor(() => expect(frees(port)).toEqual([stray]))
      expect(port.treeQueries).toEqual([
        MODULATION_GROUP,
        STRIPS_GROUP,
        RETURNS_GROUP,
        MASTER_INSERTS_GROUP,
      ])
      expect(respawned).not.toBe(stray)
    })

    it('frees nothing on a clean rebuild: only nodes from before the CmdPeriod count as strays', async () => {
      const { rack, port } = playing()
      rack.setInsert('fm', 0, { type: 'drive' })
      port.emit('cmdPeriod', 1)
      port.sent.length = 0
      port.master(1001)
      const respawned = insertSpawns(port).at(-1)?.nodeId as number
      // Strip nodes (constant ids) and the new insert are all the tree holds.
      port.tree.set(STRIPS_GROUP, [
        { node: respawned, def: 'usyn-insert-drive' },
        { node: stripNodeIds()[0] as number, def: 'usyn-strip' },
      ])
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(4))
      await Promise.resolve()
      expect(frees(port)).toEqual([])
    })

    it('two CmdPeriods in a row: the second rebuilt tree is checked too, against the later bound', async () => {
      const { rack, port } = playing()
      rack.setInsert('fm', 0, { type: 'drive' })
      port.emit('cmdPeriod', 1)
      port.master(1001)
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(4))
      // Sent on the first rebuilt tree, then a second CmdPeriod it outlives.
      rack.setInsert('fm', 1, { type: 'eq' })
      const stray = insertSpawns(port).at(-1)?.nodeId as number
      port.emit('cmdPeriod', 2)
      port.sent.length = 0
      port.tree.set(STRIPS_GROUP, [{ node: stray, def: 'usyn-insert-eq' }])
      port.master(1002)
      await vi.waitFor(() => expect(frees(port)).toEqual([stray]))
      expect(port.treeQueries).toHaveLength(8)
    })

    it('an allocator with no id left does not throw out of the CmdPeriod, and the last bound still holds', async () => {
      const { rack, port } = playing()
      rack.setInsert('fm', 0, { type: 'drive' })
      const stray = insertSpawns(port).at(-1)?.nodeId as number
      port.emit('cmdPeriod', 1)
      port.master(1001)
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(4))
      vi.spyOn(port.effectNodeIds, 'alloc').mockImplementationOnce(() => {
        throw new Error('allocator exhausted (5000..5999)')
      })
      expect(() => port.emit('cmdPeriod', 2)).not.toThrow()
      port.sent.length = 0
      port.tree.set(STRIPS_GROUP, [{ node: stray, def: 'usyn-insert-drive' }])
      port.master(1002)
      await vi.waitFor(() => expect(frees(port)).toEqual([stray]))
    })

    it('asks nothing at boot, and a failed query frees nothing and breaks nothing', async () => {
      const { rack, port } = playing()
      port.master(1000)
      expect(port.treeQueries).toEqual([])
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        port.treeError = new Error('no /g_queryTree.reply within 3000ms')
        port.emit('cmdPeriod', 1)
        port.master(1001)
        await vi.waitFor(() => expect(error).toHaveBeenCalled())
        expect(frees(port)).toEqual([])
        rack.setInsert('fm', 0, { type: 'eq' })
        expect(insertSpawns(port).at(-1)?.def).toBe('usyn-insert-eq')
      } finally {
        error.mockRestore()
      }
    })
  })

  it('an insert set between a CmdPeriod and the rebuilt tree waits for the tree', () => {
    const { rack, port } = playing()
    port.emit('cmdPeriod', 1)
    rack.setInsert('fm', 0, { type: 'drive' })
    expect(insertSpawns(port)).toEqual([])
    port.master(1001)
    expect(insertSpawns(port).map((sent) => sent.def)).toEqual(['usyn-insert-drive'])
  })

  it('a rack leaving a running tree fades its inserts out there and frees them after the fade', () => {
    const { rack, port } = playing()
    rack.setInsert('fm', 0, { type: 'drive' })
    const node = insertSpawns(port)[0]?.nodeId as number
    rack.detach()
    expect(port.stripSent.length + port.sent.length).toBeGreaterThan(0)
    expect(port.sets().at(-1)).toEqual({ op: '/n_set', nodeId: node, params: { bypass: 1 } })
    expect(port.bundles.at(-1)?.messages).toEqual([{ address: '/n_free', args: [node] }])
  })

  it('moves and clears inserts, and refuses an unknown engine', () => {
    const { rack } = playing()
    rack.setInsert('fm', 0, { type: 'drive' })
    rack.setInsert('fm', 1, { type: 'gate' })
    rack.moveInsert('fm', 1, 0)
    expect(rack.inserts().fm.map((slot) => slot?.type ?? null)).toEqual([
      'gate',
      'drive',
      null,
      null,
    ])
    rack.clearInsert('fm', 1)
    expect(rack.inserts().fm.map((slot) => slot?.type ?? null)).toEqual(['gate', null, null, null])
    expect(() => rack.setInsert('nope' as EngineId, 0, { type: 'drive' })).toThrow()
  })
})

describe('EngineRack: returns (#91)', () => {
  const returnSpawns = (port: FakePort) =>
    port.returnSent.flatMap((sent) => (sent.op === '/s_new' ? [sent] : []))
  const returnSets = (port: FakePort) =>
    port.returnSent.flatMap((sent) => (sent.op === '/n_set' ? [sent] : []))

  it('starts with the default returns in its state, and spawns them on a generation’s tree', () => {
    const rack = makeRack()
    expect(rack.returns()).toEqual(DEFAULT_RETURNS)
    const port = readyPort()
    rack.attach(port)
    expect(returnSpawns(port).map((s) => [s.def, s.target])).toEqual([
      ['usyn-return-freeverb', RETURNS_GROUP],
      ['usyn-return-delay', RETURNS_GROUP],
      // The drive return (#189).
      ['usyn-return-drive', RETURNS_GROUP],
      // The duck detector (#187).
      ['usyn-return-duck', RETURNS_GROUP],
    ])
    expect(rack.snapshot().returns).toEqual(DEFAULT_RETURNS)
  })

  it('the delay’s time follows the rack’s clock: 1/8 at the stored tempo, re-sent on a tempo change', () => {
    const { rack, port } = playing()
    const delay = returnSpawns(port).find((s) => s.def === 'usyn-return-delay')
    expect(delay?.params.delayTime).toBeCloseTo(60 / rack.clock.bpm / 2)
    port.returnSent.length = 0
    ;(rack.clock as PerformanceClock).set({ bpm: 60 })
    expect(returnSets(port).filter((s) => s.nodeId === delay?.nodeId)).toEqual([
      { op: '/n_set', nodeId: delay?.nodeId, params: { delayTime: 0.5 } },
    ])
  })

  it('setReverb and setDelay reach the nodes and the state; a bad patch throws', () => {
    const { rack, port } = playing()
    port.returnSent.length = 0
    expect(rack.setDelay({ division: '1/4d', feedback: 0.6 })).toMatchObject({ division: '1/4d' })
    expect(rack.setReverb({ type: 'gverb' }).type).toBe('gverb')
    expect(returnSpawns(port).map((s) => s.def)).toEqual(['usyn-return-gverb'])
    expect(() => rack.setDelay({ feedback: 2 })).toThrow()
    expect(rack.snapshot().returns.delay.feedback).toBe(0.6)
  })

  it('rebuilds the returns and the duck detector on the tree a CmdPeriod rebuilt', () => {
    const { rack, port } = playing()
    port.returnSent.length = 0
    port.emit('cmdPeriod', 1)
    port.master(1001)
    expect(returnSpawns(port).map((s) => s.def)).toEqual([
      'usyn-return-freeverb',
      'usyn-return-delay',
      'usyn-return-drive',
      'usyn-return-duck',
    ])
    rack.dispose()
  })
})

describe('EngineRack: modulation (#92)', () => {
  const modSpawns = (port: FakePort) => port.modSent.flatMap((s) => (s.op === '/s_new' ? [s] : []))
  const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const

  it('starts with the default modulation and spawns its sources on a generation’s tree', () => {
    const rack = makeRack()
    expect(rack.modulation()).toEqual(DEFAULT_MODULATION)
    const port = readyPort()
    rack.attach(port)
    expect(modSpawns(port)).toHaveLength(13)
    expect(rack.snapshot().modulation).toEqual(DEFAULT_MODULATION)
  })

  it('a voice of an engine with a mapped param spawns in one bundle: its /s_new, then its /n_map', () => {
    const { rack, port } = playing()
    const a = rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
    const bus = modSpawns(port).at(-1)?.params.bus
    rack.noteOn(60, 100, 'kbd')
    expect(port.spawns()).toEqual([]) // not a bare /s_new
    const bundle = port.bundles.at(-1)
    expect(bundle?.messages.map((m) => m.address)).toEqual(['/s_new', '/n_map'])
    expect(bundle?.messages[1]?.args).toEqual([1000, 'cutoff', bus])
    rack.unassign(a.id)
    rack.noteOn(62, 100, 'kbd')
    expect(port.spawns()).toHaveLength(1) // unmapped again: a bare /s_new
  })

  it('a scheduled voice carries its /n_map in the same timetagged bundle', () => {
    const { rack, port } = playing()
    rack.assign({ source: { kind: 'macro', index: 0 }, target: CUTOFF, depth: 1 })
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', 5_000)
    const bundle = port.bundles.at(-1)
    expect(bundle?.messages.map((m) => m.address)).toEqual(['/s_new', '/n_map'])
  })

  it('a knob on a mapped param never retunes the group for it, and moves the assignment’s base', () => {
    vi.useFakeTimers()
    try {
      const { rack, port } = playing()
      rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
      const assignNode = modSpawns(port).at(-1)?.nodeId
      port.sent.length = 0
      port.modSent.length = 0
      rack.setParams({ cutoff: 900, res: 0.4 })
      vi.advanceTimersByTime(50)
      expect(port.sets()).toEqual([
        { op: '/n_set', nodeId: ENGINES_GROUP + 1, params: { res: 0.4 } },
      ])
      expect(port.modSent).toContainEqual({
        op: '/n_set',
        nodeId: assignNode,
        params: { base: 900 },
      })
      expect(rack.snapshot().params.subtractive.cutoff).toBe(900)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a mapped strip control is left out of the strip’s /n_set, and its knob moves the base', () => {
    const { rack, port } = playing()
    rack.assign({
      source: { kind: 'lfo', index: 1 },
      target: { kind: 'strip', engine: 'fm', control: 'pan' },
      depth: 1,
    })
    const assignNode = modSpawns(port).at(-1)?.nodeId
    port.stripSent.length = 0
    port.modSent.length = 0
    rack.setStrip('fm', { pan: 0.5, levelDb: -3 })
    expect(port.stripSent).toEqual([
      {
        op: '/n_set',
        nodeId: stripNodeId('fm'),
        params: { levelDb: -3, on: 1, sendReverb: 0, sendDelay: 0, sendDrive: 0, toBench: 0 },
      },
    ])
    expect(port.modSent).toContainEqual({ op: '/n_set', nodeId: assignNode, params: { base: 0.5 } })
  })

  it('rebuilds the sources, assignments and maps on the tree a CmdPeriod rebuilt', () => {
    const { rack, port } = playing()
    rack.assign({
      source: { kind: 'follower' },
      target: { kind: 'strip', engine: 'fm', control: 'levelDb' },
      depth: -0.5,
    })
    port.modSent.length = 0
    port.modBundles.length = 0
    port.emit('cmdPeriod', 1)
    port.master(1001)
    expect(modSpawns(port)).toHaveLength(14)
    expect(port.modBundles.at(-1)?.messages[0]?.address).toBe('/n_map')
    rack.dispose()
  })

  it('synced LFOs follow the rack’s clock; a tempo change re-rates them but only a moved grid restarts them', () => {
    const { rack, port } = playing()
    rack.setLfo(0, { sync: '1/4' })
    const lfo = modSpawns(port)[0]?.nodeId
    port.modSent.length = 0
    port.modBundles.length = 0
    ;(rack.clock as PerformanceClock).set({ bpm: 60 })
    expect(port.modSent).toContainEqual({ op: '/n_set', nodeId: lfo, params: { rateHz: 1 } })
    // The sync itself asked for a restart; the tempo change alone would not have.
    port.modBundles.length = 0
    const beats = port.modBundles.length
    ;(rack.clock as PerformanceClock).anchor(rack.clock.now())
    expect(rack.modulation().lfos[0]?.sync).toBe('1/4')
    expect(port.modBundles.length).toBe(beats) // the restart waits for the next beat
    expect(() => rack.setMacro(9, 0)).toThrow()
    expect(rack.setMacro(3, 0.25)).toBe(0.25)
    expect(rack.modulation().macros[3]).toBe(0.25)
  })

  it('a tempo change beats after the last clock change restarts no synced LFO; a second re-anchor does', () => {
    // The clock's time and timers, driven by hand.
    let now = 1_000_000
    const timers = new Map<number, { at: number; fn: () => void }>()
    let handle = 0
    const clock = new PerformanceClock({
      now: () => now,
      timers: {
        setTimeout: (fn, ms) => {
          timers.set(++handle, { at: now + Math.max(0, ms), fn })
          return handle
        },
        clearTimeout: (id) => {
          timers.delete(id as number)
        },
      },
    })
    const advance = (ms: number) => {
      const to = now + ms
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
    }
    const { rack, port } = playing({ clock })
    /** The beat-timed LFO restarts sent so far. */
    const restarts = () =>
      port.bundles.filter((bundle) =>
        bundle.messages.some((m) => m.address === '/n_set' && m.args.includes('reset')),
      ).length
    rack.setLfo(0, { sync: '1/1' })
    clock.set({ bpm: 100 }) // the rack's first clock change
    advance(2600) // beats pass: the restart the sync asked for has gone out
    const before = restarts()
    expect(before).toBeGreaterThan(0)
    clock.set({ bpm: 121 }) // the grid stays continuous through a tempo change
    advance(1100)
    expect(restarts()).toBe(before)
    // Two re-anchors in a row both land on beat 0: each moves the grid.
    clock.anchor(now)
    advance(600)
    expect(restarts()).toBe(before + 1)
    advance(130)
    clock.anchor(now)
    advance(600)
    expect(restarts()).toBe(before + 2)
  })

  it('a slot that changes type drops the assignment without touching the old insert’s param', () => {
    const { rack, port } = playing()
    rack.setInsert('fm', 0, { type: 'eq' })
    const old = port.spawns().at(-1)?.nodeId
    rack.assign({
      source: { kind: 'macro', index: 1 },
      target: { kind: 'insert', engine: 'fm', slot: 0, param: 'lowHz' },
      depth: 0.5,
    })
    port.sent.length = 0
    rack.setInsert('fm', 0, { type: 'chorus' })
    expect(rack.modulation().assignments).toEqual([])
    // The fading EQ keeps its shelf where it was: no lowHz of 0 on its way out.
    expect(port.sets().filter((sent) => sent.nodeId === old && 'lowHz' in sent.params)).toEqual([])
  })

  it('a mapped insert param is left out of the insert’s /n_set, and its knob moves the base', () => {
    const { rack, port } = playing()
    rack.setInsert('fm', 0, { type: 'drive' })
    rack.assign({
      source: { kind: 'macro', index: 1 },
      target: { kind: 'insert', engine: 'fm', slot: 0, param: 'driveDb' },
      depth: 0.5,
    })
    const assignNode = modSpawns(port).at(-1)?.nodeId
    const insertNode = port.spawns().at(-1)?.nodeId
    port.sent.length = 0
    port.modSent.length = 0
    rack.setInsert('fm', 0, { params: { driveDb: 20, toneHz: 4000 } })
    expect(port.sets().filter((s) => s.nodeId === insertNode)).toEqual([
      { op: '/n_set', nodeId: insertNode, params: { toneHz: 4000 } },
    ])
    expect(port.modSent).toContainEqual({ op: '/n_set', nodeId: assignNode, params: { base: 20 } })
    rack.clearInsert('fm', 0)
    expect(rack.modulation().assignments).toEqual([])
  })
})

describe('EngineRack: MIDI learn (#93)', () => {
  const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const
  const cc = (rack: EngineRack, controller: number, value: number, channel = 1) =>
    rack.execute({ op: 'cc', channel, controller, value })

  it('starts with no mappings; learn arms a knob, the next CC binds it, and the state says so', async () => {
    const rack = makeRack()
    expect(rack.midiLearn()).toEqual(DEFAULT_MIDI_LEARN)
    expect(rack.snapshot().midiLearn).toEqual(DEFAULT_MIDI_LEARN)
    await rack.execute({ op: 'learn', target: CUTOFF })
    expect(rack.midiLearn().learning).toEqual(CUTOFF)
    const { state, moved } = await cc(rack, 74, 64)
    expect(moved).toBeUndefined()
    expect(state.midiLearn).toEqual({
      mappings: [{ channel: 1, controller: 74, target: CUTOFF }],
      learning: null,
    })
    // The binding CC never jumps the knob.
    expect(state.params.subtractive.cutoff).toBe(2000)
  })

  it('a learned CC moves the knob once it crosses it, along the param’s curve, and answers with what moved', async () => {
    vi.useFakeTimers()
    try {
      const { rack, port } = playing()
      rack.learnMidi(CUTOFF)
      await cc(rack, 74, 64) // ≈ 750 Hz, under the knob at 2000
      expect((await cc(rack, 74, 80)).moved).toBeUndefined() // ≈ 1.7 kHz: still under
      const top = await cc(rack, 74, 127)
      expect(top.moved).toEqual({ engine: 'subtractive', params: { cutoff: 18_000 } })
      expect(top.state.params.subtractive.cutoff).toBe(18_000)
      // It is a knob move like any other: the group is retuned.
      vi.advanceTimersByTime(16)
      expect(port.sets().at(-1)).toEqual({
        op: '/n_set',
        nodeId: ENGINES_GROUP + 1,
        params: { cutoff: 18_000 },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('on a modulated param, a learned CC moves the assignment’s base (never the mapped control)', async () => {
    vi.useFakeTimers()
    try {
      const { rack, port } = playing()
      rack.setParams({ cutoff: 30 })
      rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
      const assignNode = port.modSent.flatMap((s) => (s.op === '/s_new' ? [s] : [])).at(-1)?.nodeId
      rack.learnMidi(CUTOFF)
      port.sent.length = 0
      port.modSent.length = 0
      await cc(rack, 74, 0) // binds at the bottom = the knob: caught
      await cc(rack, 74, 127)
      vi.advanceTimersByTime(16)
      expect(port.modSent).toContainEqual({
        op: '/n_set',
        nodeId: assignNode,
        params: { base: 18_000 },
      })
      expect(port.sets().some((s) => s.nodeId === ENGINES_GROUP + 1)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('the wheel and the pedal keep their jobs while a knob waits; an unlearnable CC binds nothing', async () => {
    const rack = makeRack()
    rack.learnMidi({ kind: 'macro', index: 0 })
    await rack.execute({ op: 'mod', value: 0.5 })
    await rack.execute({ op: 'sustain', on: true })
    await cc(rack, 123, 0)
    expect(rack.midiLearn()).toEqual({ mappings: [], learning: { kind: 'macro', index: 0 } })
    expect(rack.snapshot()).toMatchObject({ mod: 0.5, sustain: true })
    await expect(cc(rack, 128, 0)).rejects.toThrow()
    await expect(rack.execute({ op: 'cc', channel: 0, controller: 7, value: 0 })).rejects.toThrow()
  })

  it('strip, macro and insert knobs learn too, moving through the rack’s own setters', async () => {
    const rack = makeRack()
    rack.learnMidi({ kind: 'strip', engine: 'fm', control: 'levelDb' })
    await cc(rack, 7, 127) // +6 dB is above 0: waits
    await cc(rack, 7, 0) // crosses 0 on the way to −90
    expect(rack.strips().fm.levelDb).toBe(-90)
    rack.learnMidi({ kind: 'macro', index: 3 })
    await cc(rack, 8, 0)
    await cc(rack, 8, 127)
    expect(rack.modulation().macros[3]).toBe(1)
    rack.setInsert('fm', 0, { type: 'drive' }) // driveDb 0..36, default 12
    rack.learnMidi({ kind: 'insert', engine: 'fm', slot: 0, param: 'driveDb' })
    await cc(rack, 9, 0)
    await cc(rack, 9, 127)
    expect(rack.inserts().fm[0]?.params.driveDb).toBe(36)
    expect(rack.midiLearn().mappings).toHaveLength(3)
    // A dormant mapping: the insert is gone, the CC moves nothing, the mapping stays.
    rack.clearInsert('fm', 0)
    await cc(rack, 9, 0)
    expect(rack.midiLearn().mappings).toHaveLength(3)
  })

  it('learn refuses what is not a knob, unlearn drops a mapping, and learn null disarms', async () => {
    const rack = makeRack()
    await expect(
      rack.execute({ op: 'learn', target: { kind: 'param', engine: 'physical', param: 'model' } }),
    ).rejects.toThrow(/not a knob/)
    await expect(
      rack.execute({
        op: 'learn',
        target: { kind: 'insert', engine: 'fm', slot: 0, param: 'driveDb' },
      }),
    ).rejects.toThrow(/no param/)
    rack.learnMidi(CUTOFF)
    await rack.execute({ op: 'learn', target: null })
    expect(rack.midiLearn().learning).toBeNull()
    rack.learnMidi(CUTOFF)
    await cc(rack, 74, 0)
    await rack.execute({ op: 'unlearn', target: CUTOFF })
    expect(rack.midiLearn().mappings).toEqual([])
  })

  it('an engine switch stops a knob of the old engine waiting: no CC binds it unseen', async () => {
    const rack = makeRack()
    rack.learnMidi(CUTOFF)
    rack.select('fm')
    expect(rack.midiLearn().learning).toBeNull()
    await cc(rack, 74, 0)
    expect(rack.midiLearn().mappings).toEqual([])
    rack.learnMidi({ kind: 'param', engine: 'fm', param: 'index' })
    rack.select('fm')
    expect(rack.midiLearn().learning).toEqual({ kind: 'param', engine: 'fm', param: 'index' })
  })

  it('every learn, bind and unlearn reaches the state event', async () => {
    vi.useFakeTimers()
    try {
      const rack = makeRack()
      const states: unknown[] = []
      rack.on('state', (state) => states.push(state.midiLearn))
      rack.learnMidi(CUTOFF)
      vi.advanceTimersByTime(100)
      await cc(rack, 74, 0)
      vi.advanceTimersByTime(100)
      rack.unlearnMidi(CUTOFF)
      vi.advanceTimersByTime(100)
      expect(states).toEqual([
        { mappings: [], learning: CUTOFF },
        { mappings: [{ channel: 1, controller: 74, target: CUTOFF }], learning: null },
        { mappings: [], learning: null },
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('EngineRack: multitimbral play (#126)', () => {
  const T = 1_700_000_000_000.5
  const LAYOUT = { numOut: 2, numIn: 0 }
  const busOf = (engine: EngineId) => engineBusFor(LAYOUT, ENGINE_IDS.indexOf(engine))
  /** The engines a FakePort can play: it has no audio dir and installs nothing, so the ones that need neither a sample nor tables. */
  const PLAYABLE = ENGINE_IDS.filter((id) => getEngine(id).needs.length === 0)
  const bundledSpawns = (port: FakePort) =>
    port.bundles.flatMap((bundle) => bundle.messages.filter((m) => m.address === '/s_new'))

  it("a scheduled note sounds on the engine it names, in that engine's group and on its bus, while a live key plays the active engine", () => {
    const { rack, port } = playing()
    expect(rack.scheduleNoteOn('fm', 60, 100, trackSource('fm'), T)).toBe(1000)
    rack.noteOn(48, 100, 'kbd')
    const { rack: twin, port: twinPort } = playing()
    twin.select('fm')
    twin.noteOn(60, 100, 'twin')
    const live = twinPort.spawns()[0]
    if (!live) throw new Error('the twin rack spawned nothing')
    expect(live.target).toBe(GROUP.fm)
    expect(live.params.out).toBe(busOf('fm'))
    // The track's voice is the very voice a live key on that engine would start.
    expect(port.bundles).toEqual([
      {
        timetag: ntpTimetag(T),
        messages: [sNewMessage(live.def, 1000, live.addAction, live.target, live.params)],
      },
    ])
    expect(port.spawns()).toMatchObject([
      { def: 'usyn-subtractive', nodeId: 1001, target: GROUP.subtractive },
    ])
    expect(port.spawns()[0]?.params.out).toBe(busOf('subtractive'))
    expect(rack.snapshot().activeEngine).toBe('subtractive')
    expect(rack.snapshot().voices).toEqual([
      { engine: 'subtractive', nodeId: 1001, source: 'kbd', note: 48, state: 'held' },
      { engine: 'fm', nodeId: 1000, source: trackSource('fm'), note: 60, state: 'pending' },
    ])
  })

  it('every track sounds at once, each under its own source and in its own group', () => {
    const { rack, port } = playing()
    for (const engine of PLAYABLE) rack.scheduleNoteOn(engine, 60, 100, trackSource(engine), T)
    expect(bundledSpawns(port).map((m) => m.args[3])).toEqual(
      PLAYABLE.map((engine) => GROUP[engine]),
    )
    expect(rack.snapshot().voices.map((voice) => [voice.engine, voice.source])).toEqual(
      PLAYABLE.map((engine) => [engine, trackSource(engine)]),
    )
  })

  it("a key-up on the active engine never cuts the track's note there, even on the same pitch", () => {
    const { rack, port } = playing()
    rack.select('fm')
    rack.scheduleNoteOn('fm', 60, 100, trackSource('fm'), T)
    port.startNode(1000)
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    expect(port.sets()).toEqual([{ op: '/n_set', nodeId: 1001, params: RELEASE }])
    rack.noteOn(62, 100, 'kbd')
    rack.releaseSource('kbd')
    expect(voiceStates(rack)).toEqual([
      ['fm', 1000, 'held'],
      ['fm', 1001, 'released'],
      ['fm', 1002, 'released'],
    ])
  })

  it("a key-up on the active engine never cuts another engine's scheduled note", () => {
    const { rack, port } = playing()
    rack.scheduleNoteOn('fm', 60, 100, trackSource('fm'), T)
    port.startNode(1000)
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1001, 'released'],
      ['fm', 1000, 'held'],
    ])
    rack.scheduleNoteOff('fm', 60, trackSource('fm'), T + 100)
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1001, 'released'],
      ['fm', 1000, 'released'],
    ])
  })

  it("sustain stays per source: a key's pedal holds the key, never a track's step", () => {
    const { rack, port } = playing()
    rack.sustain(true, 'midi')
    rack.noteOn(48, 100, 'midi')
    rack.scheduleNoteOn('fm', 60, 100, trackSource('fm'), T)
    rack.noteOff(48, 'midi')
    rack.scheduleNoteOff('fm', 60, trackSource('fm'), T + 100)
    expect(voiceStates(rack)).toEqual([
      ['subtractive', 1000, 'sustained'],
      ['fm', 1001, 'released'],
    ])
    expect(port.bundles.at(-1)).toEqual({
      timetag: ntpTimetag(T + 100),
      messages: [nSetMessage(1001, RELEASE)],
    })
    expect(rack.snapshot().sustain).toBe(true)
  })

  it("refuses a note, a release or a pedal sent as a track's source, and plays nothing", async () => {
    const { rack, port } = playing()
    const source = trackSource('subtractive')
    const refused = /reserved for the sequencer's tracks/
    await expect(rack.execute({ op: 'noteOn', note: 60, velocity: 100, source })).rejects.toThrow(
      refused,
    )
    await expect(rack.execute({ op: 'noteOff', note: 60, source })).rejects.toThrow(refused)
    await expect(rack.execute({ op: 'releaseSource', source })).rejects.toThrow(refused)
    await expect(rack.execute({ op: 'sustain', on: true, source })).rejects.toThrow(refused)
    expect(port.sent).toEqual([])
    expect(port.bundles).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
    expect(rack.snapshot().sustain).toBe(false)
  })

  it("a track's source plays its own engine only", () => {
    const { rack, port } = playing()
    expect(() => rack.scheduleNoteOn('fm', 60, 100, trackSource('subtractive'), T)).toThrow(
      /track:subtractive.*'fm'/,
    )
    expect(() => rack.scheduleNoteOff('fm', 60, trackSource('subtractive'), T)).toThrow(
      /track:subtractive.*'fm'/,
    )
    expect(port.bundles).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
  })

  it("the wheels are the active engine's: a voice on another engine starts unbent, with the mod wheel down", () => {
    const { rack, port } = playing()
    rack.bend(0.5)
    rack.mod(0.75)
    rack.scheduleNoteOn('fm', 60, 100, trackSource('fm'), T)
    rack.scheduleNoteOn('subtractive', 60, 100, trackSource('subtractive'), T)
    const wheels = bundledSpawns(port).map((m) => {
      return { bend: m.args[m.args.indexOf('bend') + 1], mod: m.args[m.args.indexOf('mod') + 1] }
    })
    expect(wheels).toEqual([
      { bend: 0, mod: 0 },
      // A track on the active engine shares the engine with the hands, wheels and all (74.15).
      { bend: 0.5, mod: 0.75 },
    ])
  })
})

describe('EngineRack: step entry, live record and Keep (#130)', () => {
  const START = 1_700_000_000_000
  const LEAD = SEQUENCER_START_LEAD_MS
  /** 120 BPM, 1/16. */
  const STEP = 125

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

  function recRack() {
    const time = handTime()
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const { rack, port } = playing({
      clock,
      arp: { timers: time.timers },
      sequencer: { timers: time.timers },
    })
    return { rack, port, time, clock }
  }

  const stepNotesOf = (rack: EngineRack, engine: EngineId, index: number) =>
    (rack.sequencer.pattern.tracks[engine].steps[index]?.notes ?? []).map((n) => n.note)

  it('takes the notes after transpose, scale lock and chord: what the pipeline hands the next stage', () => {
    const { rack, time } = recRack()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.setTranspose(2)
    rack.noteOn(60, 100, 'kbd') // D: the triad D F A
    expect(rack.recorder.buffered).toBe(3)
    time.advanceTo(START + 100)
    rack.noteOff(60, 'kbd')
    expect(rack.recorder.keep()).toMatchObject({ written: 3, engines: ['subtractive'] })
    expect(stepNotesOf(rack, 'subtractive', 0)).toEqual([62, 65, 69])
  })

  it('with the arp on the notes are still the pipeline’s, and nothing sounds now', () => {
    const { rack, port } = recRack()
    rack.setArpSettings({ on: true })
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    expect(rack.noteOn(60, 100, 'kbd')).toBeNull()
    expect(port.spawns()).toEqual([])
    expect(rack.recorder.buffered).toBe(3)
    rack.recorder.keep()
    expect(stepNotesOf(rack, 'subtractive', 0)).toEqual([60, 64, 67])
  })

  it('a chord pad is a live key too', () => {
    const { rack } = recRack()
    rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
    rack.padOn(1, 4, 100, 'typing')
    expect(rack.recorder.buffered).toBe(3)
    rack.padOff(1, 'typing')
  })

  it('records on the active engine’s track, velocity as the voice gets it', async () => {
    const { rack, time } = recRack()
    await rack.execute({ op: 'select', engine: 'fm' })
    rack.sequencer.play()
    time.advanceTo(START + LEAD + 1000 + 20)
    rack.recordArmed = true
    rack.noteOn(60, 90, 'kbd')
    expect(rack.recordArmed).toBe(true)
    expect(stepNotesOf(rack, 'fm', 8)).toEqual([60])
    expect(rack.sequencer.pattern.tracks.fm.steps[8]?.notes[0]?.velocity).toBe(90)
    expect(rack.sequencer.pattern.tracks.fm.steps[8]?.nudge).toBeCloseTo(20 / STEP, 6)
    expect(stepNotesOf(rack, 'subtractive', 8)).toEqual([])
    time.advanceTo(START + LEAD + 1000 + 20 + 2 * STEP)
    rack.noteOff(60, 'kbd')
    expect(rack.sequencer.pattern.tracks.fm.steps[8]?.notes[0]?.gate).toBeCloseTo(2, 6)
  })

  it('a held step takes the key and the key still sounds', () => {
    const { rack, port } = recRack()
    rack.recorder.holdStep('subtractive', 3)
    rack.noteOn(64, 80, 'kbd')
    expect(port.spawns()).toHaveLength(1)
    expect(stepNotesOf(rack, 'subtractive', 3)).toEqual([64])
    rack.noteOff(64, 'kbd')
    rack.noteOn(64, 80, 'kbd')
    expect(stepNotesOf(rack, 'subtractive', 3)).toEqual([])
    expect(port.spawns()).toHaveLength(2)
  })

  it('a track’s steps, scheduled notes, the arp and a phrase are never buffered', async () => {
    const { rack, time } = recRack()
    rack.scheduleNoteOn('fm', 60, 100, 'arp', START + 10)
    rack.scheduleStepOn('fm', [{ key: 1, note: 62, velocity: 100 }], trackSource('fm'), START + 10)
    rack.sequencer.setPattern({
      ...emptyPattern(),
      tracks: {
        ...emptyPattern().tracks,
        fm: {
          length: 1,
          division: '1/16',
          steps: [{ ...EMPTY_STEP, notes: [{ note: 60, velocity: 100, gate: 0.5 }] }],
        },
      },
    })
    rack.sequencer.play()
    time.advanceTo(START + LEAD + 1000)
    rack.setArpSettings({ on: true })
    rack.noteOn(67, 100, 'kbd')
    // Only the key: its arp steps, the track and the scheduled notes are voices of other sources.
    expect(rack.recorder.buffered).toBe(1)
    vi.useFakeTimers()
    try {
      const played = rack.execute({
        op: 'playNotes',
        notes: [{ note: 57, velocity: 64, start: 0, duration: 0.1 }],
      })
      await vi.advanceTimersByTimeAsync(500)
      await played
    } finally {
      vi.useRealTimers()
    }
    expect(rack.recorder.buffered).toBe(1)
  })

  it('a note off for a source that never pressed it does nothing, and releaseSource ends a source’s keys', () => {
    const { rack, time } = recRack()
    rack.noteOff(60, 'midi')
    rack.noteOn(60, 100, 'midi')
    rack.noteOn(64, 100, 'midi')
    time.advanceTo(START + 250)
    rack.releaseSource('midi')
    rack.recorder.keep()
    expect(rack.sequencer.pattern.tracks.subtractive.steps[0]?.notes.map((n) => n.gate)).toEqual([
      2, 2,
    ])
  })

  it('allNotesOff ends every key the buffer holds', () => {
    const { rack, time } = recRack()
    rack.noteOn(60, 100, 'kbd')
    time.advanceTo(START + 375)
    rack.allNotesOff()
    rack.recorder.keep()
    expect(rack.sequencer.pattern.tracks.subtractive.steps[0]?.notes[0]?.gate).toBe(3)
  })

  it('a recorder that throws never silences a key: it sounds, and the failure is reported', () => {
    const { rack, port } = recRack()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(rack.recorder, 'keyDown').mockImplementation(() => {
      throw new Error('tap broke')
    })
    vi.spyOn(rack.recorder, 'keyUp').mockImplementation(() => {
      throw new Error('tap broke')
    })
    expect(() => rack.noteOn(60, 100, 'kbd')).not.toThrow()
    expect(port.spawns()).toHaveLength(1)
    expect(() => rack.noteOff(60, 'kbd')).not.toThrow()
    expect(err.mock.calls.flat().join(' ')).toContain('tap broke')
    err.mockRestore()
  })

  it('a CmdPeriod closes the open notes', () => {
    const { rack, port, time } = recRack()
    rack.noteOn(60, 100, 'kbd')
    time.advanceTo(START + 375)
    port.emit('cmdPeriod')
    time.advanceTo(START + 1000)
    rack.recorder.keep()
    expect(rack.sequencer.pattern.tracks.subtractive.steps[0]?.notes[0]?.gate).toBe(3)
  })

  it('with the arp on, a recorded press is not marked as heard: it does not sound now', () => {
    const { rack, time } = recRack()
    rack.sequencer.play()
    time.advanceTo(START + LEAD + 440)
    rack.setArpSettings({ on: true })
    rack.recordArmed = true
    const spy = vi.spyOn(rack.sequencer, 'markHeard')
    rack.noteOn(60, 100, 'kbd')
    expect(stepNotesOf(rack, 'subtractive', 4)).toEqual([60])
    expect(spy).not.toHaveBeenCalled()
  })

  it('the arm is not stored: a new rack starts with it off', () => {
    const { rack } = recRack()
    rack.recordArmed = true
    expect(recRack().rack.recordArmed).toBe(false)
    expect(rack.recordArmed).toBe(true)
  })
})

describe('EngineRack: the sequencer (#127)', () => {
  const START = 1_700_000_000_000
  const LEAD = SEQUENCER_START_LEAD_MS
  /** 120 BPM, 1/16. */
  const STEP = 125
  const T = START + 0.5

  /** The clock's, the arp's and the sequencer's time, driven by hand. */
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

  function seqRack() {
    const time = handTime()
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const { rack, port } = playing({
      clock,
      arp: { timers: time.timers },
      sequencer: { timers: time.timers },
    })
    return { rack, port, time, clock }
  }

  const n = (note: number, velocity = 100, gate = 0.5): StepNote => ({ note, velocity, gate })
  const chordStep = (...notes: number[]): Step => ({
    ...EMPTY_STEP,
    notes: notes.map((note) => n(note)),
  })
  const pattern = (tracks: Partial<Record<EngineId, Track>>): Pattern => ({
    tracks: { ...emptyPattern().tracks, ...tracks },
  })
  const track = (steps: readonly Step[], patch: Partial<Track> = {}): Track => ({
    length: steps.length,
    division: '1/16',
    steps,
    ...patch,
  })
  const argOf = (message: OscMessage | undefined, name: string) => {
    const args = message?.args ?? []
    return args[args.indexOf(name) + 1]
  }
  const noteOf = (message: OscMessage) =>
    Math.round(69 + 12 * Math.log2((argOf(message, 'freq') as number) / 440))
  const spawnsIn = (bundle: { messages: readonly OscMessage[] } | undefined) =>
    (bundle?.messages ?? []).filter((m) => m.address === '/s_new')

  describe('a whole step at once (#124)', () => {
    it('scheduleStepOn starts every note of the step in one bundle, each with its own velocity', () => {
      const { rack, port } = playing()
      rack.scheduleStepOn(
        'fm',
        Array.from({ length: 8 }, (_, i) => ({ key: 100 + i, note: 60 + i, velocity: 50 + i })),
        trackSource('fm'),
        T,
      )
      expect(port.sent).toEqual([])
      expect(port.bundles).toHaveLength(1)
      expect(port.bundles[0]?.timetag).toBe(ntpTimetag(T))
      const spawns = spawnsIn(port.bundles[0])
      expect(spawns.map(noteOf)).toEqual([60, 61, 62, 63, 64, 65, 66, 67])
      expect(spawns.map((m) => argOf(m, 'amp'))).toEqual(
        Array.from({ length: 8 }, (_, i) => velocityToAmp(50 + i)),
      )
      expect(rack.snapshot().voices.map((v) => [v.engine, v.source, v.state])).toEqual(
        Array.from({ length: 8 }, () => ['fm', trackSource('fm'), 'pending']),
      )
    })

    it('scheduleStepOff ends the notes it names in one bundle, by their keys', () => {
      const { rack, port } = playing()
      const source = trackSource('fm')
      rack.scheduleStepOn(
        'fm',
        [
          { key: 1, note: 60, velocity: 100 },
          { key: 2, note: 64, velocity: 100 },
          { key: 3, note: 67, velocity: 100 },
        ],
        source,
        T,
      )
      rack.scheduleStepOff('fm', [1, 3], source, T + 40)
      expect(port.bundles).toHaveLength(2)
      expect(port.bundles[1]).toEqual({
        timetag: ntpTimetag(T + 40),
        messages: [nSetMessage(1000, RELEASE), nSetMessage(1002, RELEASE)],
      })
      expect(port.sent).toEqual([])
    })

    it('a key of its own keeps two steps’ voices of one pitch apart', () => {
      const { rack, port } = playing()
      const source = trackSource('fm')
      rack.scheduleStepOn('fm', [{ key: 1, note: 60, velocity: 100 }], source, T)
      rack.scheduleStepOn('fm', [{ key: 2, note: 60, velocity: 100 }], source, T + 20)
      // The second step did not retrigger the first: no release rode along.
      expect(port.bundles[1]?.messages.map((m) => m.address)).toEqual(['/s_new'])
      rack.scheduleStepOff('fm', [1], source, T + 40)
      expect(port.bundles[2]?.messages).toEqual([nSetMessage(1000, RELEASE)])
    })

    it('in mono a step sounds its top note alone', () => {
      const { rack, port } = playing()
      rack.setVoiceModeSettings({ voiceMode: 'mono' }, 'fm')
      rack.scheduleStepOn(
        'fm',
        [
          { key: 1, note: 60, velocity: 100 },
          { key: 2, note: 72, velocity: 90 },
          { key: 3, note: 64, velocity: 100 },
        ],
        trackSource('fm'),
        T,
      )
      expect(spawnsIn(port.bundles[0]).map(noteOf)).toEqual([72])
      expect(port.bundles).toHaveLength(1)
    })

    it('checks the whole step before anything moves', () => {
      const { rack, port } = playing()
      const bad = [
        { key: 1, note: 60, velocity: 100 },
        { key: 2, note: 128, velocity: 100 },
      ]
      expect(() => rack.scheduleStepOn('fm', bad, trackSource('fm'), T)).toThrow(RangeError)
      expect(() =>
        rack.scheduleStepOn('fm', [bad[0] as (typeof bad)[0]], trackSource('subtractive'), T),
      ).toThrow(/another track/)
      expect(() => rack.scheduleStepOn('fm', [], trackSource('fm'), Number.NaN)).toThrow(RangeError)
      expect(() => rack.scheduleStepOff('fm', [1], trackSource('subtractive'), T)).toThrow(
        /another track/,
      )
      expect(port.bundles).toEqual([])
      expect(rack.snapshot().voices).toEqual([])
    })

    it('an empty step sends nothing', () => {
      const { rack, port } = playing()
      rack.scheduleStepOn('fm', [], trackSource('fm'), T)
      rack.scheduleStepOff('fm', [], trackSource('fm'), T)
      expect(port.bundles).toEqual([])
    })
  })

  describe('param locks (#128)', () => {
    const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const
    const source = trackSource('subtractive')
    const one = (key: number, note: number) => [{ key, note, velocity: 100 }]

    it('a step’s voices start with its locks in their own /s_new; the next step and a held live note keep the knob', () => {
      const { rack, port } = playing()
      rack.setParams({ cutoff: 4000 })
      rack.noteOn(48, 100, 'kbd')
      // The knob's own group set, before any step.
      const knobSets = port.sets().length
      rack.scheduleStepOn('subtractive', [...one(1, 60), ...one(2, 64)], source, T, [
        { param: 'cutoff', value: 300 },
        { param: 'res', value: 0.8 },
      ])
      rack.scheduleStepOn('subtractive', one(3, 67), source, T + STEP)
      expect(port.spawns()[0]?.params).toMatchObject({ cutoff: 4000 })
      const locked = spawnsIn(port.bundles[0])
      expect(locked.map((m) => argOf(m, 'cutoff'))).toEqual([300, 300])
      expect(locked.map((m) => argOf(m, 'res'))).toEqual([0.8, 0.8])
      expect(spawnsIn(port.bundles[1]).map((m) => argOf(m, 'cutoff'))).toEqual([4000])
      // Nothing but the voices' own /s_news: no set on the group, none on the held note.
      expect(port.bundles.flatMap((b) => b.messages).map((m) => m.address)).toEqual([
        '/s_new',
        '/s_new',
        '/s_new',
      ])
      expect(port.sets()).toHaveLength(knobSets)
      expect(rack.snapshot().params.subtractive).toMatchObject({ cutoff: 4000 })
    })

    it('rounds a whole-step param as a knob would', () => {
      const { rack, port } = playing()
      // Sync is a switch: 0.6 is 1, as setParams would store it.
      rack.scheduleStepOn('subtractive', one(1, 60), source, T, [{ param: 'sync', value: 0.6 }])
      expect(argOf(spawnsIn(port.bundles[0])[0], 'sync')).toBe(1)
    })

    it('a lock on a mapped param wins for its own voices only: their /n_map is left out, the assignment is untouched', () => {
      const { rack, port } = playing()
      rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
      const modulation = rack.modulation()
      rack.scheduleStepOn('subtractive', one(1, 60), source, T, [{ param: 'cutoff', value: 300 }])
      rack.scheduleStepOn('subtractive', one(2, 62), source, T + STEP)
      expect(port.bundles[0]?.messages.map((m) => m.address)).toEqual(['/s_new'])
      expect(argOf(port.bundles[0]?.messages[0], 'cutoff')).toBe(300)
      // The next step's voice reads the assignment's bus as ever.
      expect(port.bundles[1]?.messages.map((m) => m.address)).toEqual(['/s_new', '/n_map'])
      expect(port.bundles[1]?.messages[1]?.args.slice(0, 2)).toEqual([1001, 'cutoff'])
      expect(rack.modulation()).toEqual(modulation)
      expect(port.sets()).toEqual([])
    })

    it('a lock on one mapped param leaves the voice’s other maps in place', () => {
      const { rack, port } = playing()
      rack.assign({ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 })
      rack.assign({
        source: { kind: 'lfo', index: 1 },
        target: { kind: 'param', engine: 'subtractive', param: 'res' },
        depth: 0.5,
      })
      rack.scheduleStepOn('subtractive', one(1, 60), source, T, [{ param: 'cutoff', value: 300 }])
      const maps = (port.bundles[0]?.messages ?? []).filter((m) => m.address === '/n_map')
      expect(maps.map((m) => m.args[1])).toEqual(['res'])
    })

    it('in legato a step that retunes the sounding voice starts none, so its locks reach nothing', () => {
      const { rack, port } = playing()
      rack.setVoiceModeSettings({ voiceMode: 'legato' }, 'subtractive')
      rack.scheduleStepOn('subtractive', one(1, 60), source, T)
      rack.scheduleStepOn('subtractive', one(2, 62), source, T + STEP, [
        { param: 'cutoff', value: 300 },
      ])
      const second = port.bundles[1]?.messages ?? []
      expect(second.map((m) => m.address)).toEqual(['/n_set'])
      expect(second[0]?.args).not.toContain('cutoff')
    })

    it('checks the locks before anything moves', () => {
      const { rack, port } = playing()
      for (const locks of [
        [{ param: 'cutoff', value: 99_999 }],
        [{ param: 'index', value: 1 }],
        [{ param: 'freq', value: 440 }],
        [{ param: 'unison', value: 3 }],
        [
          { param: 'cutoff', value: 300 },
          { param: 'cutoff', value: 400 },
        ],
      ]) {
        expect(() => rack.scheduleStepOn('subtractive', one(1, 60), source, T, locks)).toThrow()
      }
      expect(port.bundles).toEqual([])
      expect(rack.snapshot().voices).toEqual([])
    })

    it('the transport plays a step’s locks on that step’s voices only', () => {
      const { rack, port, time } = seqRack()
      rack.setParams({ cutoff: 4000 })
      rack.sequencer.setPattern(
        pattern({
          subtractive: track([
            { ...chordStep(60), locks: [{ param: 'cutoff', value: 300 }] },
            chordStep(62),
          ]),
        }),
      )
      rack.sequencer.play()
      time.advanceTo(START + LEAD + STEP)
      const cutoffs = port.bundles
        .flatMap((b) => spawnsIn(b))
        .map((m) => [noteOf(m), argOf(m, 'cutoff')])
      expect(cutoffs).toEqual([
        [60, 300],
        [62, 4000],
      ])
    })
  })

  describe('the transport', () => {
    it('plays a pattern’s tracks on their own engines, as their own sources, a bundle per step', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(
        pattern({
          fm: track([chordStep(60, 64, 67), chordStep(62)]),
          physical: track([chordStep(36)], { division: '1/8' }),
        }),
      )
      expect(rack.activeEngine).toBe('subtractive')
      rack.sequencer.play()
      time.advanceTo(START + LEAD)
      // One bundle per track step at the start, none for the tracks with no notes.
      expect(port.bundles).toHaveLength(2)
      expect(port.bundles.map((b) => b.timetag)).toEqual([
        ntpTimetag(START + LEAD),
        ntpTimetag(START + LEAD),
      ])
      expect(spawnsIn(port.bundles[0]).map(noteOf)).toEqual([60, 64, 67])
      expect(spawnsIn(port.bundles[1]).map(noteOf)).toEqual([36])
      expect(rack.snapshot().voices.map((v) => [v.engine, v.source])).toEqual([
        ['fm', trackSource('fm')],
        ['fm', trackSource('fm')],
        ['fm', trackSource('fm')],
        ['physical', trackSource('physical')],
      ])
    })

    it('ends a step’s notes that share a gate in one bundle', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60, 64, 67)], { length: 16 }) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + STEP)
      expect(port.bundles).toHaveLength(2)
      expect(port.bundles[1]).toEqual({
        timetag: ntpTimetag(START + LEAD + STEP / 2),
        messages: [1000, 1001, 1002].map((id) => nSetMessage(id, RELEASE)),
      })
    })

    it('plays steps as written: transpose, scale lock, chord and the arp never see them (74.7)', () => {
      const { rack, port, time } = seqRack()
      rack.setTranspose(7)
      rack.setScaleChordSettings(
        { scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } },
        'fm',
      )
      rack.setArpSettings({ on: true }, 'fm')
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(61)], { length: 16 }) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD)
      expect(port.bundles.flatMap(spawnsIn).map(noteOf)).toEqual([61])
    })

    it('skips the steps of an engine that can’t play, and plays the rest', () => {
      const { rack, port, time } = seqRack()
      // A FakePort has no sample: the sampler is unplayable.
      rack.sequencer.setPattern(
        pattern({ sampler: track([chordStep(60)]), fm: track([chordStep(62)]) }),
      )
      rack.sequencer.play()
      time.advanceTo(START + LEAD)
      expect(port.bundles.flatMap(spawnsIn).map(noteOf)).toEqual([62])
    })

    it('stop releases the tracks’ voices — one still pending at its start — and sends nothing more', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      rack.sequencer.stop()
      expect(port.bundles).toHaveLength(2)
      expect(port.bundles[1]).toEqual({
        timetag: ntpTimetag(START + LEAD),
        messages: [nSetMessage(1000, RELEASE)],
      })
      time.advanceTo(START + LEAD + 10 * STEP)
      expect(port.bundles).toHaveLength(2)
      expect(port.sent).toEqual([])
    })

    it('All notes off stops the transport, as it stops the arp', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + STEP)
      rack.allNotesOff()
      expect(rack.sequencer.playing).toBe(false)
      const bundles = port.bundles.length
      time.advanceTo(START + LEAD + 10 * STEP)
      expect(port.bundles).toHaveLength(bundles)
      expect(rack.snapshot().voices.every((voice) => voice.state === 'released')).toBe(true)
    })

    it('stop leaves a live key on the same engine sounding', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ subtractive: track([chordStep(60)]) }))
      rack.noteOn(48, 100, 'kbd')
      rack.sequencer.play()
      time.advanceTo(START + LEAD)
      rack.sequencer.stop()
      expect(rack.snapshot().voices.filter((v) => v.state === 'held')).toMatchObject([
        { source: 'kbd', note: 48 },
      ])
      expect(port.sets()).toEqual([])
    })
  })

  describe('before a CmdPeriod', () => {
    it('a CmdPeriod stops the transport at once, sending nothing more', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + STEP)
      const bundles = port.bundles.length
      port.emit('cmdPeriod', 1)
      port.master()
      expect(rack.sequencer.playing).toBe(false)
      time.advanceTo(START + LEAD + 10 * STEP)
      expect(port.bundles).toHaveLength(bundles)
      expect(port.sets()).toEqual([])
    })

    it('the steps it had queued are dropped with the tree: no voice is left behind', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60, 64)]) }))
      rack.sequencer.play()
      expect(rack.snapshot().voices).toHaveLength(2)
      port.emit('cmdPeriod', 1)
      port.master()
      time.advanceTo(START + LEAD + 10 * STEP)
      expect(rack.snapshot().voices).toEqual([])
    })

    it('stopSequencer without release stops it and sends nothing: the host’s Panic', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD)
      const bundles = port.bundles.length
      rack.stopSequencer({ release: false })
      time.advanceTo(START + LEAD + 10 * STEP)
      expect(rack.sequencer.playing).toBe(false)
      expect(port.bundles).toHaveLength(bundles)
      expect(port.sets()).toEqual([])
    })

    it('detaching stops the transport', () => {
      const { rack, time, port } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD)
      rack.detach()
      const bundles = port.bundles.length
      time.advanceTo(START + LEAD + 10 * STEP)
      expect(rack.sequencer.playing).toBe(false)
      expect(port.bundles).toHaveLength(bundles)
    })
  })

  describe('one grid with the arp', () => {
    it('the arp’s first note joins the grid while the transport plays: it never moves beat 0', () => {
      const { rack, port, time, clock } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(72)], { division: '1/4' }) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + 130)
      rack.setArpSettings({ on: true })
      rack.noteOn(60, 100, 'kbd')
      time.advanceTo(START + LEAD + 500)
      expect(clock.beatAt(START + LEAD)).toBeCloseTo(0, 9)
      const subtractive = port.bundles.filter((b) =>
        spawnsIn(b).some((m) => m.args[0] === 'usyn-subtractive'),
      )
      // The arp's first step is the next 1/16 of the pattern's grid, not "now".
      expect(subtractive[0]?.timetag).toBe(ntpTimetag(START + LEAD + 2 * STEP))
      // And the track went on, on its beat.
      const fm = port.bundles.filter((b) =>
        spawnsIn(b).some((m) => m.args[0] !== 'usyn-subtractive'),
      )
      expect(fm.map((b) => b.timetag)).toEqual([
        ntpTimetag(START + LEAD),
        ntpTimetag(START + LEAD + 500),
      ])
    })

    it('play joins the arp’s grid at the next beat while the arp holds keys', () => {
      const { rack, port, time, clock } = seqRack()
      rack.setArpSettings({ on: true })
      rack.noteOn(60, 100, 'kbd')
      time.advanceTo(START + LEAD + 130)
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(72)], { division: '1/4' }) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + 500)
      expect(clock.beatAt(START + LEAD)).toBeCloseTo(0, 9)
      const fm = port.bundles.filter((b) => spawnsIn(b).some((m) => noteOf(m) === 72))
      expect(fm.map((b) => b.timetag)).toEqual([ntpTimetag(START + LEAD + 500)])
    })
  })

  describe('the metronome and the count-in (#133)', () => {
    const BEAT = 500
    const clickBundles = (port: { bundles: { messages: readonly OscMessage[] }[] }) =>
      port.bundles.filter((b) => b.messages.some((m) => m.args[0] === 'usyn-click'))
    const clickOf = (bundle: { messages: readonly OscMessage[] } | undefined) =>
      bundle?.messages.find((m) => m.args[0] === 'usyn-click')

    it('sends each beat’s click as a timetagged one-shot at the click group’s tail, the first of the bar accented', () => {
      const { rack, port, time } = seqRack()
      rack.setMetronome({ on: true })
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + 4 * BEAT)
      const clicks = clickBundles(port)
      expect(clicks.slice(0, 5).map((b) => b.timetag)).toEqual(
        [0, 1, 2, 3, 4].map((i) => ntpTimetag(START + LEAD + i * BEAT)),
      )
      const first = clickOf(clicks[0])
      // def, node id, add action 1 (tail), target CLICK_GROUP, then the controls.
      expect(first?.args.slice(0, 1)).toEqual(['usyn-click'])
      expect(first?.args[2]).toBe(1)
      expect(first?.args[3]).toBe(CLICK_GROUP)
      expect(argOf(first, 'freq')).toBe(1500)
      expect(argOf(first, 'amp')).toBeCloseTo(0.5 * 10 ** (-12 / 20), 9)
      expect(argOf(clickOf(clicks[1]), 'freq')).toBe(1000)
      expect(argOf(clickOf(clicks[4]), 'freq')).toBe(1500)
      const ids = clicks.map((b) => clickOf(b)?.args[1])
      expect(new Set(ids).size).toBe(ids.length)
    })

    it('is quiet while off, and a refused patch changes nothing', () => {
      const { rack, port, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + 4 * BEAT)
      expect(clickBundles(port)).toEqual([])
      expect(() => rack.setMetronome({ level: 3 })).toThrow()
      expect(() => rack.setMetronome({ on: 'yes' as unknown as boolean })).toThrow()
      expect(rack.metronome).toEqual({ on: false, level: -12 })
    })

    it('switching it on and its level apply to the clicks that follow; a click never goes out while the transport is stopped', () => {
      const { rack, port, time } = seqRack()
      rack.setMetronome({ on: true })
      time.advanceTo(START + 3 * BEAT)
      expect(clickBundles(port)).toEqual([])
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)]) }))
      rack.sequencer.play()
      time.advanceTo(START + LEAD + 2 * BEAT)
      rack.setMetronome({ level: -30 })
      time.advanceTo(START + LEAD + 6 * BEAT)
      const late = clickBundles(port).filter((b) => b.timetag > ntpTimetag(START + LEAD + 3 * BEAT))
      expect(late.length).toBeGreaterThan(1)
      expect(argOf(clickOf(late[0]), 'amp')).toBeCloseTo(0.5 * 10 ** (-34 / 20), 9)
      rack.sequencer.stop()
      const sent = clickBundles(port).length
      time.advanceTo(START + LEAD + 12 * BEAT)
      expect(clickBundles(port)).toHaveLength(sent)
    })

    it('records armed, play counts in: four clicks with the metronome off, then the pattern one bar later; stop cancels', () => {
      const { rack, port, time, clock } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)], { division: '1/4' }) }))
      rack.recordArmed = true
      rack.sequencer.play()
      expect(rack.countingIn).toBe(true)
      expect(clock.beatAt(START + LEAD)).toBeCloseTo(0, 9)
      time.advanceTo(START + LEAD + 4 * BEAT + 10)
      expect(clickBundles(port).map((b) => b.timetag)).toEqual(
        [0, 1, 2, 3].map((i) => ntpTimetag(START + LEAD + i * BEAT)),
      )
      expect(rack.countingIn).toBe(false)
      const steps = port.bundles.filter((b) => spawnsIn(b).some((m) => m.args[0] !== 'usyn-click'))
      expect(steps[0]?.timetag).toBe(ntpTimetag(START + LEAD + 4 * BEAT))
      rack.sequencer.stop()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)], { division: '1/4' }) }))
      const before = port.bundles.length
      time.advanceTo(START + LEAD + 20 * BEAT)
      rack.sequencer.play()
      time.advanceTo(START + LEAD + 20 * BEAT + 1)
      rack.sequencer.stop()
      time.advanceTo(START + LEAD + 40 * BEAT)
      // The cancelled count-in sent at most its first click.
      expect(clickBundles(port).length - 4).toBeLessThanOrEqual(1)
      expect(port.bundles.length - before).toBeLessThanOrEqual(1)
    })

    it('notes played during the count-in sound and are kept for Keep, but are not written to the track', () => {
      const { rack, time } = seqRack()
      rack.sequencer.setPattern(pattern({ fm: track([chordStep(60)], { division: '1/4' }) }))
      const before = JSON.stringify(rack.sequencer.pattern)
      rack.recordArmed = true
      rack.sequencer.play()
      time.advanceTo(START + LEAD + BEAT)
      rack.noteOn(72, 100, 'kbd')
      rack.noteOff(72, 'kbd')
      expect(rack.recorder.buffered).toBeGreaterThan(0)
      expect(JSON.stringify(rack.sequencer.pattern)).toBe(before)
    })

    it('a CmdPeriod ends the count-in and the clicks, sending nothing more', () => {
      const { rack, port, time } = seqRack()
      rack.setMetronome({ on: true })
      rack.recordArmed = true
      rack.sequencer.play()
      time.advanceTo(START + LEAD + BEAT + 10)
      const sent = port.bundles.length
      port.emit('cmdPeriod', 1)
      port.master()
      expect(rack.countingIn).toBe(false)
      expect(rack.sequencer.playing).toBe(false)
      time.advanceTo(START + LEAD + 12 * BEAT)
      expect(port.bundles).toHaveLength(sent)
    })

    it('stopMetronome and a detach leave no click behind', () => {
      const { rack, port, time } = seqRack()
      rack.setMetronome({ on: true })
      rack.sequencer.play()
      time.advanceTo(START + LEAD + BEAT + 10)
      rack.stopSequencer({ release: false })
      rack.stopMetronome()
      const sent = clickBundles(port).length
      time.advanceTo(START + LEAD + 10 * BEAT)
      expect(clickBundles(port)).toHaveLength(sent)
      rack.sequencer.play()
      time.advanceTo(START + 20 * BEAT)
      rack.detach()
      const after = port.bundles.length
      time.advanceTo(START + 30 * BEAT)
      expect(port.bundles).toHaveLength(after)
    })
  })
})
