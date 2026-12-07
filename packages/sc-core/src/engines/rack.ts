import { basename } from 'node:path'
import { sliceDecodeFile, sliceOnsetPoints } from '../audio/onsets.js'
import type { OscMessage } from '../osc/types.js'
import { Arpeggiator } from '../perform/arp.js'
import { type Clock, type ClockTimers, PerformanceClock } from '../perform/clock.js'
import { Metronome, type MetronomeClick } from '../perform/metronome.js'
import { CLICK_DEF } from '../perform/metronome-def.js'
import { LiveRecorder } from '../perform/recorder.js'
import { Scheduler } from '../perform/scheduler.js'
import { Sequencer } from '../perform/sequencer.js'
import { type PerformState, performParamsSchema } from '../protocol/control.js'
import { type AudioBusSet, BufnumAllocator } from '../server/allocators.js'
import {
  CLICK_GROUP,
  engineGroupId,
  MASTER_INSERTS_GROUP,
  MODULATION_GROUP,
  RETURN_INSERTS_GROUP,
  RETURNS_GROUP,
  STRIPS_GROUP,
  stripNodeId,
} from '../server/layout.js'
import {
  ADD_TO_TAIL,
  type BufferInfo,
  nMapMessage,
  nSetMessage,
  sNewMessage,
  type TreeSynth,
} from '../server/sc-server.js'
import type { RecordingResult, RecordOptions, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import {
  captureSeconds,
  type PhraseNote,
  type PhrasePlayback,
  phraseEvents,
  phraseSeconds,
  playPhrase,
} from './capture.js'
import {
  clampParam,
  ENGINE_IDS,
  ENGINES,
  type EngineDef,
  type EngineId,
  getEngine,
  type ParamGroup,
  synthDefFor,
  synthDefNames,
} from './catalog.js'
import {
  ARP_SOURCE,
  type EngineCommand,
  type EngineCommandInput,
  engineCommandSchema,
  PAD_OCTAVE_MAX,
  PAD_OCTAVE_MIN,
} from './commands.js'
import { type ChainAnchor, InsertChains } from './inserts.js'
import { type ControlChangeOutcome, MidiLearn } from './midi-learn.js'
import {
  type EffectsBlock,
  isGlobalTarget,
  isPresetTarget,
  storedAssignment,
} from './mix/effects-block.js'
import {
  applyInsertPatch,
  BUS_CHAINS,
  type BusChainId,
  type DeltaTarget,
  type Insert,
  type InsertOwner,
  type InsertPatch,
  isBusChain,
  isInsertOwner,
} from './mix/inserts.js'
import {
  applyMasterPatch,
  DEFAULT_MASTER_SECTION,
  type MasterPatch,
  type MasterSection,
  masterPatchSchema,
} from './mix/master.js'
import {
  DEFAULT_METRONOME,
  type MetronomePatch,
  type MetronomeSettings,
  metronomePatchSchema,
} from './mix/metronome.js'
import type { LearnTarget, MidiLearnState } from './mix/midi-learn.js'
import { mixStripOf, storedModulationOf } from './mix/mix-block.js'
import {
  type InsertMove,
  type InsertSlotChange,
  type MixSet,
  type MixState,
  type ModSet,
  mixParamsSchema,
  modParamsSchema,
} from './mix/mix-state.js'
import type {
  Assignment,
  AssignmentRequest,
  FollowerPatch,
  FollowerSettings,
  LfoPatch,
  LfoSettings,
  ModTarget,
  ModulationState,
} from './mix/modulation.js'
import { targetKey } from './mix/modulation.js'
import {
  DELAY_RETURN,
  type DelayPatch,
  type DelayReturn,
  DRIVE_RETURN,
  type DrivePatch,
  type DriveReturn,
  REVERB_RETURN,
  type Returns,
  type ReverbPatch,
  type ReverbReturn,
  storedReturns,
} from './mix/returns.js'
import {
  applyStripPatch,
  defaultStrips,
  isStripSend,
  type StripControls,
  type StripPatch,
  type StripState,
  type Strips,
  stripControls,
  stripPatchSchema,
} from './mix/strip.js'
import {
  applySoftPedal,
  applyVelocityCurve,
  DEFAULT_VELOCITY_CURVE,
  isMidiNoteSource,
  type VelocityCurvePatch,
  type VelocityCurveSetting,
  velocityCurvePatchSchema,
} from './mix/velocity-curve.js'
import { Modulation } from './modulation.js'
import { ParamCoalescer } from './param-coalescer.js'
import {
  type ArpSettings,
  type ArpSettingsPatch,
  applyArpPatch,
  arpSettingsPatchSchema,
} from './perform/arp.js'
import { type Bank, bankSchema } from './perform/bank.js'
import type { ClockState } from './perform/clock-schema.js'
import { assertStepLocks, type Pattern, type StepLock } from './perform/pattern.js'
import {
  applyScaleChordPatch,
  liveNotes,
  padNotes,
  type ScaleChordSettings,
  type ScaleChordSettingsPatch,
  scaleChordSettingsPatchSchema,
  transposeSchema,
} from './perform/pipeline.js'
import { PAD_DEGREE_MAX, PAD_DEGREE_MIN } from './perform/scale.js'
import {
  applyPerformancePatch,
  type PerformanceBlock,
  type PerformancePatch,
  performancePatchSchema,
} from './perform/schema.js'
import {
  planStepEdits,
  type SeqParams,
  type SeqState,
  seqParamsSchema,
  slotSummary,
} from './perform/seq-request.js'
import {
  type VoiceModeSettings,
  type VoiceModeSettingsPatch,
  voiceModeSettingsPatchSchema,
} from './perform/voice-mode.js'
import { steppedBend, steppingScale, wheelSteps } from './perform/wheel-steps.js'
import type { PresetListing, PresetStatus } from './presets.js'
import { ROLL_SEED_MAX, type RollMode, rollParams } from './randomize.js'
import { ReturnNodes } from './returns.js'
import { type LoadedSample, SampleBank, type SampleBankOptions } from './sample-bank.js'
import { DEFAULT_SAMPLE_PATH } from './samples.js'
import {
  SLICE_CONTROLS,
  SLICE_ENGINE,
  SLICE_NONE,
  type SliceBlock,
  sliceEqualPoints,
  sliceIsKit,
  sliceOfNote,
  slicePoints,
  sliceSame,
} from './slices.js'
import { EngineStore, type PatternSetEntry } from './store.js'
import { engineSynthDefs, type SynthDefFailure } from './synthdefs.js'
import { isTrackSource, trackSource } from './track-source.js'
import {
  type NodeIdSource,
  type VoiceInfo,
  type VoiceIntent,
  VoiceRouter,
} from './voice-manager.js'
import { wavetableInstaller } from './wavetables.js'

/** The synthetic source that owns the arp's step voices (47.5); see commands.ts. */
export { ARP_SOURCE }

/** A `playNotes` command as a sender writes it (velocity optional, default 100). */
type PlayNotesCommand = Extract<EngineCommandInput, { op: 'playNotes' }>

/** Full velocity (127) plays at this amp — headroom so a chord stays out of the master limiter. */
export const MAX_VOICE_AMP = 0.3
/** `state` / `voices` events go out at most 30 times a second (leading edge, then trailing). */
export const RACK_EVENT_WINDOW_MS = Math.ceil(1000 / 30)

/**
 * Whether an engine's `unavailable` reason is one that clears by itself: the
 * live generation is still building what the engine needs (`installing
 * wavetables…`, `loading its sample…` — every such reason ends in `…`). A
 * failure, or SC being off, is not preparing.
 */
export function isPreparing(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.endsWith('…')
}

/** MIDI velocity 1–127 → the voice's `amp`, linear up to MAX_VOICE_AMP. */
export function velocityToAmp(velocity: number): number {
  return (MAX_VOICE_AMP * velocity) / 127
}

/** Equal temperament, A4 (69) = 440 Hz. */
export function midiToFreq(note: number): number {
  return 440 * 2 ** ((note - 69) / 12)
}

/**
 * The slice of ScSession the rack drives (ScSession satisfies it; unit tests
 * use a FakePort). Sends go over the direct OSC fast path to scsynth.
 */
export interface RackPort {
  readonly state: SessionState
  /** scsynth's output channels (2 when a port doesn't say). */
  readonly numOutputChannels?: number
  /** SynthDefs this boot could not install. */
  readonly synthDefFailures: readonly SynthDefFailure[]
  on<K extends keyof ScSessionEvents & string>(event: K, listener: ScSessionEvents[K]): unknown
  off<K extends keyof ScSessionEvents & string>(event: K, listener: ScSessionEvents[K]): unknown
  sNew(
    def: string,
    nodeId: number,
    addAction: number,
    targetId: number,
    params?: Record<string, number>,
  ): void
  nSet(nodeId: number, params: Record<string, number>): void
  nFree(nodeId: number): void
  /**
   * An OSC bundle scsynth runs at `timetag` (NTP), split at the UDP ceiling
   * into datagrams at the same timetag; returns how many went out. Scheduled
   * notes (`scheduleNoteOn`) go this way, through perform/scheduler.ts.
   */
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number
  /** The node tree's `usyn-master`; null until the session knows it. */
  readonly masterNodeId: number | null
  /**
   * The master section (#89) on this session's tree, and on every tree it
   * rebuilds: the rack sends the whole section when it attaches and each
   * change after (#95: the section is the mix's, kept by the rack).
   */
  setMasterSection(patch: MasterPatch): MasterSection
  record(opts: RecordOptions): Promise<RecordingResult>
  /** An async buffer command (bufnum first): resolves on scsynth's `/done`, rejects on its `/fail`. */
  bufferCommand(msg: OscMessage, timeoutMs?: number): Promise<void>
  /** `/b_query` one buffer (0 frames: unallocated or freed). */
  bufferInfo(bufnum: number, timeoutMs?: number): Promise<BufferInfo>
  /** `/b_getn` one range of a buffer: its samples, from scsynth's `/b_setn`. */
  bufferGetn(
    bufnum: number,
    start: number,
    count: number,
    timeoutMs?: number,
  ): Promise<Float32Array>
  /** scsynth's only file dir (`-P`): samples are copied in here before scsynth reads them. */
  readonly audioDir: string
  /** SuperCollider's resource dir (the default sample's home), known once the session is ready. */
  readonly resourceDir: string | null
  /**
   * The bufnums of the scsynth running now, kept by the session (one set per
   * scsynth): each rack generation allocates in a view of it, so a rack that
   * attaches after another left can't take a buffer still occupied. Required
   * (#33 review, L5): a port without them would leave the rack its own set.
   */
  readonly bufnums: BufnumAllocator
  /**
   * The buses of the scsynth running now, kept by the session (one set per
   * scsynth): engine i's voices write `engineBuses[i]`, the bus the
   * bootstrap's channel strip node for that engine reads (#87, #88).
   */
  readonly buses: AudioBusSet
  /**
   * Effect node ids (inserts #90, returns #91) on the scsynth running now,
   * kept by the session, never reused: a retired node's timetagged free can't
   * hit a node another rack spawned after it.
   */
  readonly effectNodeIds: { alloc(): number; readonly start: number }
  /**
   * The synths in `group` right now, from scsynth's `/g_queryTree` reply: the
   * rack asks after a rebuilt tree, to free an effect node the CmdPeriod
   * missed (#97, `#freeStrays`).
   */
  synthsIn(group: number, timeoutMs?: number): Promise<readonly TreeSynth[]>
}

export interface InstallContext {
  /** The generation's session (an installer that only builds buffers needs `bufferCommand` alone). */
  readonly port: RackPort
  /**
   * This generation's bufnums (256–1023), fresh for every new scsynth; a view
   * of the session's set, so what is still held when the rack leaves a
   * running scsynth can be freed (detach).
   */
  readonly bufnums: BufnumAllocator
  /**
   * Aborted when this generation ends (a new scsynth, or the rack leaving the
   * session): the installer must stop sending, since the same session may
   * already be running the next generation's install on the same bufnums.
   */
  readonly signal: AbortSignal
}

/**
 * Per-generation setup an engine needs before it can sound — e.g. the
 * wavetable set, which lives in server buffers: a new scsynth has none, while
 * CmdPeriod keeps them. Runs once per scsynth generation, after the session is
 * ready; its engines stay unplayable until it resolves.
 */
export interface EngineInstaller {
  readonly name: string
  readonly engines: readonly EngineId[]
  /** Resolves with reserved controls (e.g. `tableBase`) every new voice of `engines` gets. */
  install(ctx: InstallContext): Promise<Readonly<Record<string, number>> | undefined>
}

export interface EngineRackOptions {
  /** Per-generation setup. Default: the wavetable set (wavetables.ts). */
  readonly installers?: readonly EngineInstaller[]
  /** SynthDefs the session installs at boot. Default: every def with a body (synthdefs.ts). */
  readonly synthDefs?: readonly string[]
  readonly nodeIds?: NodeIdSource
  /**
   * Where the active engine, each engine's params and the user presets
   * persist. The rack starts from it and writes every change through, so only
   * the rack may change it (one store per rack). Other processes may have
   * stores open on the same dir; the store merges each write into theirs
   * (see store.ts). The rack never disposes it: the owner disposes the rack,
   * then `await store.dispose()` (which flushes).
   * Default: an in-memory store (nothing persists).
   */
  readonly store?: EngineStore
  /** Sample loading (sample-bank.ts). */
  readonly samples?: SampleBankOptions
  /**
   * The clock the arp steps on, and whose time base the scheduler uses (#56):
   * the owner's (the app's host clock, #55), which stays the owner's to
   * dispose. Default: an internal clock of the rack's own, at 120 BPM.
   */
  readonly clock?: Clock
  /** The arp's timers and `random` mode's draws (tests). */
  readonly arp?: { readonly timers?: ClockTimers; readonly random?: () => number }
  /** Draws the seed of a roll that names none (#142; tests). Default `Math.random`. */
  readonly random?: () => number
  /** The sequencer's timers and its probability draws (tests). */
  readonly sequencer?: { readonly timers?: ClockTimers; readonly random?: () => number }
}

/** One note of a step handed to `scheduleStepOn`. */
export interface ScheduledStepNote {
  /** What `scheduleStepOff` names it by: unique among the source's sounding notes. */
  readonly key: number
  readonly note: number
  readonly velocity: number
}

/** Everything the rack holds except its voices — what a UI mirrors. */
export interface RackState {
  readonly activeEngine: EngineId
  readonly params: Readonly<Record<EngineId, Readonly<Record<string, number>>>>
  /** Pitch wheel, normalized −1..1 (× the engine's `bendRange` semitones). */
  readonly bend: number
  /** Mod wheel 0..1, applied inside each SynthDef to its macro target. */
  readonly mod: number
  /** Whether any source's sustain pedal is down (#29). */
  readonly sustain: boolean
  /** Why each engine that can't sound right now can't; an engine absent here is playable. */
  readonly unavailable: Readonly<Partial<Record<EngineId, string>>>
  /** Each engine's current preset and whether its knobs have moved off it. */
  readonly presets: Readonly<Record<EngineId, PresetStatus>>
  /**
   * Each engine's user preset names, in the order first saved — as the store
   * last read them, so a save or delete from anywhere (UI, MCP) shows.
   */
  readonly userPresets: Readonly<Record<EngineId, readonly string[]>>
  /** The sample each sample engine plays in the live scsynth generation (none while SC is off). */
  readonly samples: Readonly<Partial<Record<EngineId, LoadedSample>>>
  /**
   * The sample each sample engine remembers — what the next boot loads — with
   * SC off too, so a UI can name it before anything plays.
   */
  readonly storedSamples: Readonly<Partial<Record<EngineId, StoredSample>>>
  /**
   * The Sampler's slices (#132, slices.ts): with any, it is a kit, each slice on
   * its note from C1. The sampler's alone; they travel with its preset.
   */
  readonly slices: Readonly<Partial<Record<EngineId, SliceBlock>>>
  /** Each engine's channel strip: level, pan, mute and solo (#88). Global, not per preset. */
  readonly strips: Strips
  /** Each engine's four insert slots, in order (null: empty) (#90). */
  readonly inserts: Readonly<Record<InsertOwner, readonly (Insert | null)[]>>
  /** The reverb and the delay return (#91). Global, not per preset. */
  readonly returns: Returns
  /** The master section (#89): EQ and glue compressor on everything. Global, in the mix (#94). */
  readonly master: MasterSection
  /** The LFOs, the follower, the macro knobs and the assignments (#92). */
  readonly modulation: ModulationState
  /** The MIDI learn mappings and the knob waiting to learn (#93). The hardware setup's, never a preset's. */
  readonly midiLearn: MidiLearnState
  /** The curve a MIDI input's live notes play through (#168). The hardware setup's, like the mappings. */
  readonly velocityCurve: VelocityCurveSetting
  /** The metronome's on/off and level (#133). The hardware setup's, a part of the mix of its own. */
  readonly metronome: MetronomeSettings
  /** The engines whose last roll can be taken back (#142). */
  readonly rollBack: readonly EngineId[]
}

/** A sample engine's remembered sample. */
export interface StoredSample {
  /** The file the user picked; null = SuperCollider's bundled default. */
  readonly path: string | null
  /** Its file name, for display. */
  readonly name: string
}

const DEFAULT_SAMPLE_NAME = DEFAULT_SAMPLE_PATH[DEFAULT_SAMPLE_PATH.length - 1] as string
const SAMPLE_ENGINES = ENGINES.filter((engine) => engine.needs.includes('sample')).map(
  (engine) => engine.id,
)

export interface RackVoice extends VoiceInfo {
  readonly engine: EngineId
}

export interface RackSnapshot extends RackState {
  readonly voices: readonly RackVoice[]
}

export interface PlayedPhrase {
  readonly engine: EngineId
  readonly notes: number
  /** From the phrase start to its last note-off. */
  readonly seconds: number
  /** With `capture`: the recording of the phrase and its release tail, analyzed. */
  readonly recording?: RecordingResult
}

export interface EngineResult {
  readonly state: RackSnapshot
  /** `list`: the engine catalog. */
  readonly engines?: readonly EngineDef[]
  /** `playNotes`: what was played (and heard). */
  readonly played?: PlayedPhrase
  /** `presets`: the engine's presets after the action. */
  readonly presets?: PresetListing
  /** `loadSample`: the sample the engine now plays (none for a back-to-default with SC off). */
  readonly sample?: LoadedSample
  /** `cc`: the engine param a learned controller moved (none for a strip, insert or macro knob). */
  readonly moved?: { readonly engine: EngineId; readonly params: Readonly<Record<string, number>> }
  /** `randomize`: what the roll did (#142). */
  readonly rolled?: Roll
}

/** One roll of an engine's knobs: the params it changed, as stored. `back` has no seed. */
export interface Roll {
  readonly engine: EngineId
  readonly mode: RollMode | 'back'
  readonly seed?: number
  readonly params: Readonly<Record<string, number>>
}

export interface EngineRackEvents {
  state: (state: RackState) => void
  /** The full current voice set (self-healing: a missed event loses nothing). */
  voices: (voices: readonly RackVoice[]) => void
  /**
   * The sequencer's state changed by itself (#136): the transport started, stopped or
   * ended, the count-in ended, a queued pattern landed, the chain moved on. Never per step
   * or beat, and not for a request's own changes (`seq`'s caller reports those). Carries
   * nothing: read `seqSnapshot()`.
   */
  seq: () => void
  /** The bank changed, whoever wrote it (#136): the host throttles what the window is told. */
  seqBank: () => void
}

/** Leading edge at once, then at most one trailing call per window. */
class Throttle {
  #timer: NodeJS.Timeout | null = null
  #dirty = false

  constructor(
    private readonly fire: () => void,
    private readonly windowMs: number,
  ) {}

  request(): void {
    if (this.#timer !== null) {
      this.#dirty = true
      return
    }
    this.fire()
    this.#open()
  }

  dispose(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
    this.#dirty = false
  }

  #open(): void {
    this.#timer = setTimeout(() => this.#close(), this.windowMs)
    this.#timer.unref()
  }

  #close(): void {
    this.#timer = null
    if (!this.#dirty) return
    this.#dirty = false
    this.fire()
    this.#open()
  }
}

type InstallerStatus =
  | { readonly kind: 'running' }
  | { readonly kind: 'failed'; readonly error: string }

/** A grid this far (in beats) from where the last one put the same moment has moved. */
const GRID_MOVED_BEATS = 0.02

/**
 * Whether the clock's beat grid jumped between two of its states: where each
 * puts `nowMs`, in beats. A tempo change keeps the beat continuous (the two
 * agree at the moment of the change, whatever beat it falls in); a re-anchor
 * doesn't, even one that lands on the same beat index.
 */
function gridMoved(last: ClockState, state: ClockState, nowMs: number): boolean {
  const beatAt = (clock: ClockState) => clock.beat + ((nowMs - clock.beatAtMs) * clock.bpm) / 60_000
  return Math.abs(beatAt(state) - beatAt(last)) > GRID_MOVED_BEATS
}

/**
 * The instrument's engine state and voices — the one place note and knob
 * commands become voices on the server.
 *
 * The rack outlives sessions: its owner (InstrumentHost in the app, the
 * headless session holder in MCP) keeps one rack and `attach`es each session
 * it boots. Knobs, engine choice, wheels and the pedal work while SC is off;
 * notes need a ready session. Every new scsynth generation, and every
 * CmdPeriod (Panic), starts with all the pedals up; so does a source let go
 * (`releaseSource`) with its own. Engine groups hold no state, so nothing is
 * pushed at boot: every voice spawns with the rack's full current params, and
 * a knob `/n_set`s its engine group to retune the voices already sounding.
 *
 * Engine choice and knobs persist through the rack's EngineStore (`state.json`,
 * with user presets in `presets.json`): a new rack starts where the last one
 * left off, and the `presets` op lists, loads, saves and deletes presets.
 * The wheels and the pedal are performance gestures and never persist.
 *
 * The arp (#56): with the active engine's arp on, a live note passes the
 * pipeline into the arp's held set (perform/arp.ts) instead of sounding, and
 * the arp plays its steps as scheduled voices of the source `arp` on the
 * active engine. A key-up, `releaseSource`, `allNotesOff`, a CmdPeriod and a
 * generation's end reach it like any voice; `stopArp` clears a latched set.
 *
 * Scheduled notes (#54): `scheduleNoteOn`/`scheduleNoteOff` (the arp's) and
 * `scheduleStepOn`/`scheduleStepOff` (the sequencer's, a whole step a bundle)
 * go out as NTP-timetagged bundles that scsynth plays
 * at their time (perform/scheduler.ts); live notes keep the immediate path. A
 * scheduled voice is `pending` until its `/n_go`, and anything sent to it
 * before then is scheduled at or after its start (voice-manager.ts). CmdPeriod
 * clears scsynth's queue, so every `master` event forgets the voices that
 * never started.
 *
 * Multitimbral play (#126): a scheduled note names its engine, so every engine
 * can sound at once, each through its own voice manager and strip, while live
 * notes go to the active engine. Each track plays as a source of its own
 * (track-source.ts), which no input may use: live keys and a track share an
 * engine as two sources (74.15), so neither's note-off reaches the other, and
 * no pedal holds a step. The wheels are the active engine's: a voice on any
 * other engine starts with bend and mod at rest.
 *
 * The sequencer (#127): `sequencer` is the transport and the pattern
 * (perform/sequencer.ts). Its steps play as written, past the pipeline, each
 * track on its own engine as its own source. A CmdPeriod, a detach and a
 * generation's end stop it, sending nothing, and so does `allNotesOff`; `stopSequencer` is for the
 * owner's Panic. The arp and the sequencer share one grid: whichever starts
 * from silence puts beat 0 there, and the other joins it.
 *
 * Step entry, live record and Keep (#130): `recorder` (perform/recorder.ts) is
 * handed every live key (`noteOn`, `padOn`) in `#liveKeyOn`, once its notes
 * are the pipeline's last (after transpose, scale lock and chord) and before
 * the arp: it keeps the last eight bars in a rolling buffer, writes a held
 * step, and, with `recordArmed` while the transport plays, records onto the
 * live pattern. Phrases, a track's steps and the arp's never reach it.
 *
 * Voices end only by `/n_end` (Panic/CmdPeriod included). Releases go out the
 * moment they happen, however soon after the spawn: a note-off in the same
 * tick as its note-on (a tap, a 1 ms `playNotes` note) reaches scsynth before
 * the synth's first block, and every engine SynthDef's gate latch
 * (synthdefs.ts, GATE_LATCH) still opens and then releases its envelope, so
 * that voice frees and sends its `/n_end` like any other. A new scsynth
 * generation — the session leaving `ready`, as on a crash-reboot — sends no
 * `/n_end` for the old nodes, so the rack forgets them itself, and runs the
 * per-generation installers again once the session is back. Leaving a session
 * that is still ready (`detach`, `dispose`, or `attach` to another) releases
 * its held and sustained voices first, then forgets them.
 *
 * Sample engines (needs `sample`) play a buffer the rack's SampleBank loads
 * each generation: the sample the store remembers, else SuperCollider's
 * bundled a11wlk01.wav, always from a copy in the session's audio dir
 * (samples.ts). `loadSample` swaps it: new voices read the new buffer, the old
 * one is freed when the last voice reading it ends; a refused or failed load
 * leaves the current sample playing. The engine is unavailable until its
 * first sample of the generation has loaded.
 *
 * A live note while a CmdPeriod rebuilds the tree (from `cmdPeriod` to the
 * `master` of the rebuilt tree) is held back and sent on that tree: between
 * CmdPeriod freeing the tree and ServerTree rebuilding it, its `/s_new` would
 * target a missing group, and scsynth `/fail`s it with no node id, no `/n_go`
 * and no `/n_end` — the voice would stay in the list for ever. The voice's own
 * release, retune or steal in that window waits with it, in order.
 */
export class EngineRack extends TypedEmitter<EngineRackEvents> {
  #port: RackPort | null = null
  /** Scheduled notes' bundles to the attached session, on the clock's time base. */
  #scheduler: Scheduler | null = null
  readonly #clock: Clock
  /** The clock the rack made for itself (no `clock` option): the rack disposes it. */
  readonly #ownClock: PerformanceClock | null
  /** A ready scsynth generation the rack is playing on. */
  #live = false
  /** Bumped whenever a generation starts or ends — async work from an older one is dropped. */
  #generation = 0
  #disposed = false
  /**
   * A CmdPeriod began and its rebuilt tree (`master`) has not come yet: the immediate voice
   * sends wait here, in order, and go out on the rebuilt tree (#onMaster). Null otherwise.
   */
  #heldBack: ((port: RackPort) => void)[] | null = null

  #active: EngineId = 'subtractive'
  #params: Record<EngineId, Record<string, number>>
  #bend = 0
  /** Engines whose voices may carry a stepped bend of their own (#170): a select must re-send theirs. */
  #steppedEngines = new Set<EngineId>()
  #mod = 0
  // Each engine's performance block (voice mode and glide, scale lock and
  // chord, arp) and the global transpose live in the store (#57): it is the
  // one copy, read on every note and step, written by every change.
  /** Stops writing the clock's settings through to the store. */
  #unsubscribeClock: () => void = () => {}
  /** The one arp, over every source's keys, stepping the active engine (47.5, 47.6). */
  readonly #arp: Arpeggiator
  /** The sequencer (#127): the transport and the pattern's tracks, one per engine, each stepping its own engine. */
  readonly #sequencer: Sequencer
  /** Step entry, live record and Keep (#130): fed every live key at the chord stage's end. */
  readonly #recorder: LiveRecorder

  readonly #store: EngineStore
  readonly #router: VoiceRouter
  readonly #installers: readonly EngineInstaller[]
  readonly #installedDefs: ReadonlySet<string>
  /** Each engine's params from before its last roll (#142): what `back` restores. Never stored. */
  readonly #beforeRoll: Partial<Record<EngineId, Record<string, number>>> = {}
  readonly #random: () => number
  readonly #samples: SampleBank
  /**
   * Per engine, bumped by every user or preset sample load before it queues. A
   * fallback or revert decided earlier must not overwrite (or forget) a sample
   * picked since — loads run one by one, so the newer one is already in line.
   */
  readonly #sampleIntent = new Map<EngineId, number>()
  #defFailures = new Map<string, string>()
  #installerStatus = new Map<EngineInstaller, InstallerStatus>()
  #voiceControls = new Map<EngineId, Readonly<Record<string, number>>>()
  #bufnums = new BufnumAllocator()
  /** This generation's engine buses (the session's for its scsynth), in ENGINE_IDS order. */
  #engineBuses: readonly number[] = []
  /** This generation's return buses (the reverb's, the delay's, the drive's), which the returns' insert chains process (#190). */
  #returnBuses: readonly number[] = []
  /** How many channels this generation's scsynth sends out: the master's chain needs two (#190). */
  #mixChannels = 2
  /** The channel strips' state (#88); the strip nodes get it on every new tree. */
  #strips: Strips = defaultStrips()
  /** The master section (#89): the attached session keeps it on every tree; the mix's (#94, #95). */
  #masterSection: MasterSection = DEFAULT_MASTER_SECTION
  /** The inserts (#90): their slots, and their nodes on the live tree. */
  readonly #inserts: InsertChains
  /** The returns (#91): their state, and their nodes on the live tree. */
  readonly #returns: ReturnNodes
  /** The modulation (#92): sources, assignments and the maps that bind targets to them. */
  readonly #modulation: Modulation
  readonly #midiLearn: MidiLearn
  /** The curve a MIDI input's live notes play through (#168): the hardware setup's, beside the mappings. */
  #velocityCurve: VelocityCurveSetting = DEFAULT_VELOCITY_CURVE
  /** The metronome's on/off and level (#133): the hardware setup's, in the mix. */
  #metronomeSettings: MetronomeSettings = DEFAULT_METRONOME
  /** The click on each beat (#133): follows the clock while the transport plays or counts in. */
  readonly #metronome: Metronome
  /**
   * The holders are being set from the store (#94: the restore at construction,
   * a preset's block on load): the store already holds it, so nothing is written back.
   */
  #restoring = false
  /** Everything of ours a tree holds (inserts, returns, modulation): rebuilt with it, gone with it. */
  readonly #treeNodes: { spawnAll(): void; treeGone(): void; forget(): void }[]
  /** The effect node id taken when a CmdPeriod began: older ones still alive after the rebuild are strays (#97). */
  #strayBefore: number | null = null
  #unsubscribeBeat: (() => void) | null = null
  /** The clock as it last announced itself: a moved beat or source means a moved grid. */
  #lastClock: ClockState | null = null
  /** The `usyn-master` of the tree our inserts and returns were spawned on: a new one means a rebuilt tree. */
  #insertTree: number | null = null
  #unsubscribeTempo: (() => void) | null = null
  /** The live generation's installs; aborted the moment it ends. */
  #installs = new AbortController()
  #coalescers = new Map<EngineId, ParamCoalescer>()
  #phrases = new Set<PhrasePlayback>()
  #phraseCount = 0
  readonly #stateEvents: Throttle
  readonly #voiceEvents: Throttle

  constructor(opts: EngineRackOptions = {}) {
    super()
    this.#store = opts.store ?? EngineStore.inMemory()
    // The rack's own clock (headless) starts at the stored tempo and source (50.5).
    this.#ownClock = opts.clock ? null : new PerformanceClock({ settings: this.#store.clock() })
    this.#clock = opts.clock ?? (this.#ownClock as PerformanceClock)
    this.#returns = new ReturnNodes({ port: () => this.#readyPort() })
    this.#active = this.#store.activeEngine
    this.#params = Object.fromEntries(
      ENGINES.map((engine) => [engine.id, this.#store.params(engine.id)]),
    ) as Record<EngineId, Record<string, number>>
    this.#inserts = new InsertChains({
      port: () => this.#readyPort(),
      bus: (engine) => this.#chainBus(engine),
      anchor: (engine) => chainAnchor(engine),
      onSpawn: (engine, slot, node) => this.#modulation.insertSpawned(engine, slot, node),
      onRetype: (engine, slot) => this.#modulation.insertRetyped(engine, slot),
      mapped: (engine, slot) => this.#modulation.mappedInsertParams(engine, slot),
      onBase: (engine, slot, param, value) =>
        this.#modulation.baseChanged({ kind: 'insert', engine, slot, param }, value),
      onClear: (engine, slot) => this.#modulation.insertCleared(engine, slot),
      onMove: (engine, from, to) => this.#modulation.insertsMoved(engine, from, to),
      // Delta listen ended by a clear, a bypass, a move or a new tree: the window's button lets go.
      onDeltaEnd: () => this.#stateEvents.request(),
    })
    this.#modulation = new Modulation({
      port: () => this.#readyPort(),
      bus: (engine) => this.#engineBus(engine),
      insertNode: (engine, slot) => this.#inserts.nodeOf(engine, slot),
      insertType: (engine, slot) => this.#inserts.slots(engine)[slot]?.type ?? null,
      paramRange: (engine, param) => {
        const spec = getEngine(engine).params.find((candidate) => candidate.id === param)
        return spec && spec.kind === 'continuous' ? [spec.min, spec.max] : null
      },
      baseOf: (target) => this.#baseOf(target),
      bpm: () => this.#clock.bpm,
    })
    this.#treeNodes = [this.#inserts, this.#returns, this.#modulation]
    this.#midiLearn = new MidiLearn({
      valueOf: (target) => this.#knobValue(target),
      apply: (target, value) => this.#moveKnob(target, value),
      insertType: (engine, slot) => this.#inserts.slots(engine)[slot]?.type ?? null,
    })
    this.#restore()
    // The delay return follows the tempo (#91): its time is re-sent on every change.
    this.#unsubscribeTempo = this.#clock.onChange((state) => {
      this.#returns.setTempo(state.bpm)
      this.#modulation.setTempo(state.bpm)
      // Synced LFOs re-align when the grid moved (a re-anchor, a source or
      // transport change), not on a tempo change: the beat stays continuous
      // through one, and a MIDI follower refines its tempo all the time.
      const last = this.#lastClock
      if (
        !last ||
        gridMoved(last, state, this.#clock.now()) ||
        state.source !== last.source ||
        state.sync !== last.sync ||
        state.running !== last.running
      ) {
        this.#modulation.realign()
      }
      this.#lastClock = state
    })
    // A beat boundary restarts a synced LFO that was (re)started (#92).
    this.#unsubscribeBeat = this.#clock.onBeat((state) => {
      try {
        this.#modulation.beat(state.beatAtMs)
      } catch (err) {
        console.error(`[usyn] LFO beat reset failed: ${errorText(err)}`)
      }
    })
    this.#router = new VoiceRouter({
      maxVoices: Object.fromEntries(ENGINES.map((engine) => [engine.id, engine.voiceCap])),
      nodeIds: opts.nodeIds,
      oneShot: ENGINES.filter((engine) => engine.oneShot).map((engine) => engine.id),
    })
    // Each engine's stored voice mode and glide, in the voice manager from the
    // first note (no voices yet, so nothing to release). Nothing is written.
    for (const engine of ENGINE_IDS) {
      const { voiceMode, glide } = this.#store.performance(engine)
      this.#router.setGlide(engine, glide)
      this.#router.setVoiceMode(engine, voiceMode)
    }
    this.#installers = opts.installers ?? [wavetableInstaller]
    this.#installedDefs = new Set(opts.synthDefs ?? engineSynthDefs().map((def) => def.name))
    // Every sample engine whose SynthDefs are installed gets a sample each generation.
    const installed = this.#installedDefs
    this.#samples = new SampleBank(
      ENGINES.filter(
        (engine) =>
          engine.needs.includes('sample') &&
          synthDefNames(engine).every((name) => installed.has(name)),
      ).map((engine) => engine.id),
      () => this.#stateEvents.request(),
      opts.samples,
    )
    this.#stateEvents = new Throttle(() => this.emit('state', this.#state()), RACK_EVENT_WINDOW_MS)
    this.#voiceEvents = new Throttle(
      () => this.emit('voices', this.#voices()),
      RACK_EVENT_WINDOW_MS,
    )
    this.#random = opts.random ?? Math.random
    this.#arp = new Arpeggiator({
      clock: this.#clock,
      ...opts.arp,
      player: {
        engine: () => this.#active,
        settings: (engine) => this.#store.performance(engine as EngineId).arp,
        voiceMode: (engine) => this.#store.performance(engine as EngineId).voiceMode,
        stepOn: (engine, key, note, velocity, atMs) => {
          const id = engine as EngineId
          if (!this.#readyPort() || this.#unavailableReason(id)) return
          this.#apply(this.#router.chordOn(id, ARP_SOURCE, key, [note], velocity, atMs))
        },
        stepOff: (engine, key, atMs) => {
          this.#apply(this.#router.noteOff(ARP_SOURCE, key, engine, atMs))
        },
        releaseSteps: () => {
          this.#apply(this.#router.releaseSource(ARP_SOURCE))
        },
        // One grid: while the transport plays, beat 0 is the pattern's.
        mayAnchor: () => !this.#sequencer.playing,
      },
    })
    this.#sequencer = new Sequencer({
      clock: this.#clock,
      ...opts.sequencer,
      // And while the arp is on the grid, the pattern joins it.
      mayAnchor: () => !this.#arp.holding,
      // Play from a stopped transport counts in a bar while record is armed (#133).
      countIn: () => this.#recorder.recordArmed,
      onTransport: () => {
        this.#metronome.refresh()
        this.#announceSeq()
      },
      onStateChange: () => this.#announceSeq(),
      // Every change of the bank (a write, the recorder's, Keep, step entry, a loaded set, the chain) lands in the store (#131).
      onBankChange: (bank) => this.#syncSequencer(bank),
      player: {
        stepOn: (engine, notes, atMs, locks) =>
          this.#stepOn(engine, notes, trackSource(engine), atMs, locks),
        stepOff: (engine, keys, atMs) => this.#stepOff(engine, keys, trackSource(engine), atMs),
        releaseTracks: () => {
          this.#apply(ENGINE_IDS.flatMap((id) => this.#router.releaseSource(trackSource(id))))
        },
      },
    })
    this.#recorder = new LiveRecorder({ clock: this.#clock, sequencer: this.#sequencer })
    this.#metronome = new Metronome({
      clock: this.#clock,
      source: this.#sequencer,
      settings: () => this.#metronomeSettings,
      player: { click: (click) => this.#click(click) },
      ...(opts.sequencer?.timers && { timers: opts.sequencer.timers }),
    })
    this.#restoreSequencer()
    // A clock whose settings are ours to keep (the rack's own, or the app
    // host's): every tempo or source change — set, tapped — lands in the store.
    const clock = this.#clock
    if (clock instanceof PerformanceClock) {
      this.#unsubscribeClock = clock.onChange(() => {
        const settings = clock.settings
        const stored = this.#store.clock()
        if (settings.bpm !== stored.bpm || settings.source !== stored.source) {
          this.#store.setClock(settings)
        }
      })
    }
  }

  /** Play on `port` from its next (or current) ready generation on; detaches any previous one. */
  attach(port: RackPort): void {
    if (this.#disposed) throw new Error('the engine rack is disposed')
    if (this.#port === port) return
    this.detach()
    this.#port = port
    // One time base (#55 follow-up): step times come from the clock, so the
    // scheduler reads the clock's now, never a clock of its own.
    this.#scheduler = new Scheduler(port, { now: () => this.#clock.now() })
    port.on('state', this.#onState)
    port.on('nodeEnd', this.#onNodeEnd)
    port.on('nodeGo', this.#onNodeGo)
    port.on('master', this.#onMaster)
    port.on('cmdPeriod', this.#onCmdPeriod)
    // The whole section: the session keeps it and restores it on every rebuilt tree.
    port.setMasterSection(this.#masterSection)
    if (port.state === 'ready') this.#startGeneration()
  }

  /**
   * Stop playing on the attached session; the knobs stay. If its scsynth is
   * still running, every held and pedal-sustained voice is released there
   * first (stuck-note safety): once detached, the rack hears none of that
   * session's `/n_end` and forgets its voices, so a gate left open would ring
   * forever. Every buffer the generation holds there (samples, wavetables,
   * the scope ring) is then `/b_free`d, its bufnums going back to the
   * session's set on scsynth's `/done` (#19) — so the release tails of
   * sample and wavetable voices just let go are cut short.
   */
  detach(): void {
    const port = this.#port
    if (!port) return
    port.off('state', this.#onState)
    port.off('nodeEnd', this.#onNodeEnd)
    port.off('nodeGo', this.#onNodeGo)
    port.off('master', this.#onMaster)
    port.off('cmdPeriod', this.#onCmdPeriod)
    // Before #endGeneration: #readyPort() needs the generation still live.
    const running = this.#readyPort()
    // Their step voices are released with the rest, just below.
    this.#arp.clear({ release: false })
    this.#sequencer.stop({ release: false })
    this.#metronome.stop()
    if (running) this.#apply(this.#router.releaseAll())
    // The tree keeps running: our inserts fade out of it (the voices' tails still sound).
    if (running) {
      this.#inserts.retireAll()
      this.#returns.retireAll()
      this.#modulation.freeAll()
    } else {
      for (const nodes of this.#treeNodes) nodes.forget()
    }
    const bufnums = this.#bufnums
    this.#endGeneration()
    this.#port = null
    this.#scheduler = null
    if (running) freeBuffers(running, bufnums)
  }

  dispose(): void {
    if (this.#disposed) return
    this.detach()
    this.#disposed = true
    this.#unsubscribeClock()
    this.#unsubscribeTempo?.()
    this.#unsubscribeBeat?.()
    this.#arp.dispose()
    this.#sequencer.dispose()
    this.#metronome.dispose()
    this.#ownClock?.dispose()
    this.#stateEvents.dispose()
    this.#voiceEvents.dispose()
    this.removeAllListeners()
  }

  snapshot(): RackSnapshot {
    return { ...this.#state(), voices: this.#voices() }
  }

  /** The clock the arp steps on (the owner's, or the rack's own). */
  get clock(): Clock {
    return this.#clock
  }

  /** The engine new notes play on — `snapshot().activeEngine` without building the snapshot. */
  get activeEngine(): EngineId {
    return this.#active
  }

  /**
   * Roll `engine`'s knobs (default: the active engine) (#142). The new values
   * go through `setParams`, so a modulated knob moves its assignment's base, a
   * note-on param waits for the next note and the preset turns dirty. The
   * params from before the roll are kept, one step deep: `back` puts them all
   * back, whatever was turned since, and forgets them; with none kept it
   * changes nothing. A preset load or Init forgets them too. An `audition`
   * (#143) keeps none: its caller puts the params back, and the step the
   * player kept stays the one `back` takes.
   */
  roll(request: {
    readonly mode: RollMode | 'back'
    readonly engine?: EngineId | undefined
    readonly spread?: number | undefined
    readonly seed?: number | undefined
    readonly locked?: readonly string[] | undefined
    readonly audition?: boolean | undefined
  }): Roll {
    const engine = request.engine ?? this.#active
    if (request.mode === 'back') {
      const before = this.#beforeRoll[engine]
      if (!before) return { engine, mode: 'back', params: {} }
      delete this.#beforeRoll[engine]
      return { engine, mode: 'back', params: this.setParams(before, engine) }
    }
    const seed = request.seed ?? Math.floor(this.#random() * (ROLL_SEED_MAX + 1))
    const current = { ...this.#params[engine] }
    const rolled = rollParams(getEngine(engine), current, {
      mode: request.mode,
      seed,
      ...(request.spread === undefined ? {} : { spread: request.spread }),
      ...(request.locked === undefined ? {} : { locked: request.locked as ParamGroup[] }),
    })
    if (Object.keys(rolled).length === 0) return { engine, mode: request.mode, seed, params: {} }
    if (request.audition !== true) this.#beforeRoll[engine] = current
    return { engine, mode: request.mode, seed, params: this.setParams(rolled, engine) }
  }

  /**
   * Validate an engine command (the shared zod union, `EngineCommandInput`)
   * and run it. Note commands while SC is off are dropped, like the fast paths
   * (`state.unavailable` says why); `playNotes` and `loadSample` reject
   * instead. `presets` works with SC off.
   */
  async execute(input: unknown): Promise<EngineResult> {
    const cmd = engineCommandSchema.parse(input)
    switch (cmd.op) {
      case 'list':
        return { state: this.snapshot(), engines: ENGINES }
      case 'select':
        this.select(cmd.engine)
        break
      case 'setParams':
        this.setParams(cmd.params, cmd.engine)
        break
      case 'noteOn':
        this.noteOn(cmd.note, cmd.velocity, cmd.source)
        break
      case 'noteOff':
        this.noteOff(cmd.note, cmd.source)
        break
      case 'releaseSource':
        this.releaseSource(cmd.source)
        break
      case 'pad':
        if (cmd.on) this.padOn(cmd.degree, cmd.octave as number, cmd.velocity as number, cmd.source)
        else this.padOff(cmd.degree, cmd.source)
        break
      case 'sustain':
        this.sustain(cmd.on, cmd.source)
        break
      case 'sostenuto':
        this.sostenuto(cmd.on, cmd.source)
        break
      case 'soft':
        this.soft(cmd.on, cmd.source)
        break
      case 'bend':
        this.bend(cmd.value)
        break
      case 'mod':
        this.mod(cmd.value)
        break
      case 'allNotesOff':
        this.allNotesOff()
        break
      case 'cc': {
        const outcome = this.controlChange(cmd.channel, cmd.controller, cmd.value)
        if (outcome.kind === 'moved' && outcome.target.kind === 'param') {
          const { engine, param } = outcome.target
          return { state: this.snapshot(), moved: { engine, params: { [param]: outcome.value } } }
        }
        break
      }
      case 'randomize': {
        const rolled = this.roll(cmd)
        return { state: this.snapshot(), rolled }
      }
      case 'learn':
        this.learnMidi(cmd.target)
        break
      case 'unlearn':
        this.unlearnMidi(cmd.target)
        break
      case 'velocityCurve': {
        const { op: _op, ...patch } = cmd
        this.setVelocityCurve(patch)
        break
      }
      case 'playNotes': {
        const played = await this.#playNotes(cmd.notes, cmd.capture === true)
        return { state: this.snapshot(), played }
      }
      case 'presets': {
        const presets = await this.#presets(cmd)
        return { state: this.snapshot(), presets }
      }
      case 'loadSample': {
        const sample = await this.loadSample(cmd.path, cmd.engine)
        return { state: this.snapshot(), ...(sample ? { sample } : {}) }
      }
      case 'slices':
        await this.#slices(cmd)
        break
    }
    return { state: this.snapshot() }
  }

  select(engine: EngineId): void {
    getEngine(engine)
    this.#store.setActiveEngine(engine)
    this.#active = engine
    // The arp plays the new engine from its next step (47.6), with its settings;
    // the old engine's sounding step ends by its gate (#62).
    this.#arp.engineSwitched()
    // A knob of the old engine waiting to learn has lost its panel (#93): a CC must not bind it unseen.
    this.#midiLearn.disarmUnless(engine)
    // Held notes outlive a switch: a stepped engine's catch up with the wheel moved meanwhile,
    // and one switched off while away takes the wheel's own bend (#170).
    if (this.#steppingScale(engine) || this.#steppedEngines.has(engine)) this.#stepVoices(engine)
    this.#stateEvents.request()
  }

  /**
   * Set params of `engine` (default: the active one). Every id must be one of
   * the engine's params; values are clamped (and rounded for int/choice).
   * Returns what was stored. Live-scope params retune the sounding voices.
   */
  setParams(
    params: Readonly<Record<string, number>>,
    engine: EngineId = this.#active,
  ): Record<string, number> {
    const def = getEngine(engine)
    const applied: Record<string, number> = {}
    const live: Record<string, number> = {}
    for (const [id, value] of Object.entries(params)) {
      const param = def.params.find((candidate) => candidate.id === id)
      if (!param) throw new Error(`engine '${engine}' has no param '${id}'`)
      if (!Number.isFinite(value)) {
        throw new Error(`param '${engine}.${id}' must be a finite number`)
      }
      applied[id] = clampParam(param, value)
      if (param.scope === 'live') live[id] = applied[id]
    }
    this.#store.setParams(engine, applied)
    Object.assign(this.#params[engine], applied)
    // A param an assignment holds keeps its map: the knob is the modulation's new base (#92).
    const mapped = this.#modulation.mappedParams(engine)
    for (const id of Object.keys(applied)) {
      if (!mapped.has(id)) continue
      delete live[id]
      this.#modulation.baseChanged({ kind: 'param', engine, param: id }, applied[id] as number)
    }
    this.#retune(engine, live)
    this.#stateEvents.request()
    return applied
  }

  /**
   * The `presets` op on `cmd.engine` (default: the active engine). It first
   * re-reads the presets other processes sharing the store's dir saved or
   * deleted. A load replaces the engine's whole param set; its live params
   * retune the sounding voices, the rest wait for the next note.
   */
  async #presets(cmd: Extract<EngineCommand, { op: 'presets' }>): Promise<PresetListing> {
    const engine = cmd.engine ?? this.#active
    if (cmd.action === 'init') {
      // Init never waits on another process's lock on presets.json: one try at
      // reading what others saved, so the list it returns is fresh (#41); a
      // held lock or a failed read leaves it as last read, and Init goes ahead.
      // (It still queues behind this process's own presets write in flight.)
      await this.#store.reloadPresets({ timeoutMs: 0 }).catch(() => null)
    } else {
      await this.#store.reloadPresets()
    }
    switch (cmd.action) {
      case 'list':
        return this.#store.presets(engine)
      case 'load': {
        const previousSample = this.#store.samplePath(engine)
        const before = this.#store.performance(engine)
        this.#store.loadPreset(engine, cmd.name)
        delete this.#beforeRoll[engine]
        this.#takeStoredParams(engine)
        this.#takeStoredEffects(engine)
        this.#performanceChanged(engine, before)
        await this.#loadPresetSample(engine, previousSample, cmd.name)
        break
      }
      case 'init': {
        const before = this.#store.performance(engine)
        this.#store.loadInit(engine)
        delete this.#beforeRoll[engine]
        this.#takeStoredParams(engine)
        this.#takeStoredEffects(engine)
        this.#performanceChanged(engine, before)
        break
      }
      case 'save':
        this.#store.savePreset(engine, cmd.name)
        break
      case 'delete':
        this.#store.deletePreset(engine, cmd.name)
        break
    }
    this.#stateEvents.request()
    return this.#store.presets(engine)
  }

  /** The engine's whole param set replaced from the store (a preset load, Init): live params retune now. */
  #takeStoredParams(engine: EngineId): void {
    const params = this.#store.params(engine)
    this.#params[engine] = params
    const live = getEngine(engine).params.filter((param) => param.scope === 'live')
    const values = Object.fromEntries(live.map((param) => [param.id, params[param.id] as number]))
    // A loaded preset's value for a mapped param is the modulation's new base (#92).
    for (const id of this.#modulation.mappedParams(engine)) {
      if (id in values) {
        this.#modulation.baseChanged({ kind: 'param', engine, param: id }, values[id] as number)
      }
    }
    this.#retune(engine, values)
  }

  /**
   * Load the sample at `path` (absolute; null = SuperCollider's bundled
   * default) for `engine` (default: the active one), which must play
   * samples: new notes play it; voices already sounding keep the old buffer
   * until they end, and then it is freed. Remembered in the store once it
   * plays. Rejects — the current sample still playing — if the file is
   * refused (not WAV/RF64/AIFF/AIFC/FLAC, over 10 min or the size cap) or
   * scsynth can't load it, and while SC is off.
   *
   * Back to the default (null) works with SC off too: the store forgets the
   * picked sample and the next boot plays the default; resolves null then.
   */
  async loadSample(
    path: string | null,
    engine: EngineId = this.#active,
  ): Promise<LoadedSample | null> {
    if (!getEngine(engine).needs.includes('sample')) {
      throw new Error(`engine '${engine}' does not play samples`)
    }
    if (!this.#readyPort()) {
      if (path !== null) throw new Error('SuperCollider is not running')
      this.#bumpSampleIntent(engine)
      this.#store.setSamplePath(engine, null)
      this.#stateEvents.request()
      return null
    }
    if (!this.#samples.plays(engine)) {
      throw new Error(`engine '${engine}' can't play: ${this.#unavailableReason(engine)}`)
    }
    const generation = this.#generation
    this.#bumpSampleIntent(engine)
    const sample = await this.#samples.load(engine, path)
    if (generation === this.#generation) this.#store.setSamplePath(engine, path)
    this.#stateEvents.request()
    return sample
  }

  /**
   * A user preset can carry a sample: once its params are in, load that sample
   * if the engine plays something else. If the load fails, the preset's
   * params stay, the engine keeps playing (and remembering) its sample, and
   * the op rejects — the preset then shows as changed.
   */
  async #loadPresetSample(
    engine: EngineId,
    previous: string | null,
    preset: string,
  ): Promise<void> {
    const wanted = this.#store.samplePath(engine)
    if (wanted === previous || !this.#samples.plays(engine) || !this.#readyPort()) return
    const current = this.#samples.current(engine)
    if (current && (current.isDefault ? null : current.path) === wanted) return
    const generation = this.#generation
    const intent = this.#bumpSampleIntent(engine)
    try {
      await this.#samples.load(engine, wanted)
    } catch (err) {
      // Revert only if nothing picked a sample for this engine since.
      if (generation === this.#generation && this.#sampleIntent.get(engine) === intent) {
        this.#store.setSamplePath(engine, previous)
      }
      this.#stateEvents.request()
      throw new Error(`preset '${preset}' loaded, but not its sample: ${errorText(err)}`)
    }
  }

  /**
   * The `slices` op (#132): cut the Sampler's sample into a kit, in equal
   * parts, at its onsets or where the points were dragged, or clear the
   * slices. The store holds them, as it holds the performance block: they
   * travel with the preset, and every new voice reads them there
   * (#sliceControls). Nothing is sent: voices already sounding play on as they
   * were. Equal division, `set` and `clear` work with SC off; `detect` reads
   * the loaded sample.
   */
  async #slices(cmd: Extract<EngineCommand, { op: 'slices' }>): Promise<void> {
    const engine = SLICE_ENGINE
    switch (cmd.action) {
      case 'equal':
        // An equal division fits any sample: it carries no sample length.
        this.#store.setSlices(engine, { points: sliceEqualPoints(cmd.count), frames: null })
        break
      case 'detect':
        this.#store.setSlices(engine, await this.#detectSlices(engine))
        break
      case 'set': {
        const points = slicePoints(cmd.points)
        if (points.length === 0) throw new Error('no slice can start at the end of the sample')
        const before = this.#store.slices(engine)
        // Nothing moved (a press that dragged nowhere): an equal division stays one.
        if (sliceSame(before, { points, frames: before.frames })) break
        // Placed on the sample loaded now; with SC off, on the one they were on.
        const frames = this.#samples.current(engine)?.frames ?? before.frames
        this.#store.setSlices(engine, { points, frames })
        break
      }
      case 'clear':
        this.#store.setSlices(engine, SLICE_NONE)
        break
    }
    this.#stateEvents.request()
  }

  /**
   * The loaded sample cut at its onsets (audio/onsets.ts). The audio is read
   * from the file the user picked, never scsynth's copy in the audio dir
   * (samples.ts: anyone can write there), and only a WAV decodes in Node, so
   * anything else rejects, saying what still works; the slices stay as they were.
   */
  async #detectSlices(engine: EngineId): Promise<SliceBlock> {
    const sample = this.#samples.current(engine)
    if (!sample) {
      throw new Error(
        this.#readyPort()
          ? `engine '${engine}' can't play: ${this.#unavailableReason(engine)}`
          : 'SuperCollider is not running',
      )
    }
    const instead = 'cut it by equal division, or drag the slices'
    if (sample.format !== 'wav') {
      const kind = `${sample.format === 'flac' ? 'a' : 'an'} ${sample.format.toUpperCase()}`
      throw new Error(
        `${sample.name} is ${kind} file, and only a WAV file can be cut by its onsets: ${instead}`,
      )
    }
    const data = await sliceDecodeFile(sample.path).catch((err: unknown) => {
      throw new Error(`${errorText(err)}: ${instead}`)
    })
    if (this.#samples.current(engine) !== sample) {
      throw new Error('another sample loaded while the onsets were being found')
    }
    if (data.frames !== sample.frames) {
      throw new Error(`${sample.name} changed since it was loaded: load it again to cut it`)
    }
    const points = sliceOnsetPoints(data)
    if (points.length < 2) {
      throw new Error(`found no onsets to cut ${sample.name} at: ${instead}`)
    }
    return { points, frames: sample.frames }
  }

  /** Whether `engine` is a kit (#132): the Sampler with slices. */
  #isKit(engine: EngineId): boolean {
    return sliceIsKit(this.#store.slices(engine))
  }

  /** Whether `note` is one a kit has no slice for: it plays nothing (#132). False without slices. */
  #outsideKit(engine: EngineId, note: number): boolean {
    const slices = this.#store.slices(engine)
    return sliceIsKit(slices) && sliceOfNote(slices, note) === null
  }

  /**
   * What a kit's voice gets from its note's slice (#132): where it plays, and
   * `root` as the note itself, so its rate is 1 (the sample's own speed, with
   * Tune and the pitch wheel on top) whatever the Root knob holds. No glide
   * bends it. Nothing for an engine without slices.
   */
  #sliceControls(engine: EngineId, note: number): Record<string, number> | undefined {
    const slice = sliceOfNote(this.#store.slices(engine), note)
    return slice ? { start: slice.start, end: slice.end, root: note, glideFrom: 0 } : undefined
  }

  /** `engine`'s (default: the active one's) voice mode and glide. */
  voiceModeSettings(engine: EngineId = this.#active): VoiceModeSettings {
    getEngine(engine)
    const { voiceMode, glide } = this.#store.performance(engine)
    return { voiceMode, glide }
  }

  /**
   * Change `engine`'s (default: the active one's) voice mode and glide (#49);
   * works while SC is off. A patch the schema refuses throws and changes
   * nothing. A mode change releases the engine's held and sustained voices; a
   * glide change retunes the voices sounding (the `glide` control, on the
   * engine group). Returns the settings now in force.
   */
  setVoiceModeSettings(
    patch: VoiceModeSettingsPatch,
    engine: EngineId = this.#active,
  ): VoiceModeSettings {
    getEngine(engine)
    const change = voiceModeSettingsPatchSchema.parse(patch)
    const before = this.#store.performance(engine)
    this.#store.setPerformance(engine, { ...before, ...change })
    this.#performanceChanged(engine, before)
    return this.voiceModeSettings(engine)
  }

  /** `engine`'s (default: the active one's) scale lock and chord mode. */
  scaleChordSettings(engine: EngineId = this.#active): ScaleChordSettings {
    getEngine(engine)
    const { scale, stepWheel, chord } = this.#store.performance(engine)
    return { scale, stepWheel, chord }
  }

  /**
   * Change `engine`'s (default: the active one's) scale lock and chord mode
   * (#48); works while SC is off. A patch the schema refuses throws and
   * changes nothing. Keys already held keep what they sound until their
   * key-up, which still releases them (voices are owned by the pressed note).
   * Returns the settings now in force.
   */
  setScaleChordSettings(
    patch: ScaleChordSettingsPatch,
    engine: EngineId = this.#active,
  ): ScaleChordSettings {
    getEngine(engine)
    const change = scaleChordSettingsPatchSchema.parse(patch)
    const before = this.#store.performance(engine)
    this.#store.setPerformance(engine, { ...before, ...applyScaleChordPatch(before, change) })
    this.#performanceChanged(engine, before)
    return this.scaleChordSettings(engine)
  }

  /** `engine`'s (default: the active one's) arp settings. */
  arpSettings(engine: EngineId = this.#active): ArpSettings {
    getEngine(engine)
    return this.#store.performance(engine).arp
  }

  /**
   * Change `engine`'s (default: the active one's) arp settings (#56); works
   * while SC is off. A patch the schema refuses throws and changes nothing.
   * For the active engine: turning the arp off clears its set and releases
   * its steps; latch off releases what no key holds (47.4); the rest takes
   * effect at the next step. Returns the settings now in force.
   */
  setArpSettings(patch: ArpSettingsPatch, engine: EngineId = this.#active): ArpSettings {
    getEngine(engine)
    const change = arpSettingsPatchSchema.parse(patch)
    const before = this.#store.performance(engine)
    this.#store.setPerformance(engine, { ...before, arp: applyArpPatch(before.arp, change) })
    this.#performanceChanged(engine, before)
    return this.arpSettings(engine)
  }

  /** `engine`'s (default: the active one's) whole performance block, as its preset stores it. */
  performance(engine: EngineId = this.#active): PerformanceBlock {
    getEngine(engine)
    return this.#store.performance(engine)
  }

  /**
   * Patch `engine`'s (default: the active one's) whole performance block at
   * once (#58: the MCP's `synth_perform`, 50.7): every slice the patch names,
   * as one change. The patch is checked whole first, so one bad field changes
   * nothing; works while SC is off. Returns the block now in force.
   */
  setPerformance(patch: PerformancePatch, engine: EngineId = this.#active): PerformanceBlock {
    getEngine(engine)
    const change = performancePatchSchema.parse(patch)
    const before = this.#store.performance(engine)
    this.#store.setPerformance(engine, applyPerformancePatch(before, change))
    this.#performanceChanged(engine, before)
    return this.performance(engine)
  }

  /**
   * The perform request (50.7: the MCP's `synth_perform`, the WS and IPC
   * `perform`), untrusted: `get` an engine's block (default: the active
   * one's) with the global transpose, or `set` part of the block and the
   * transpose. A set is checked whole first, so a bad field changes nothing.
   * Answers with the engine's state after.
   */
  perform(params: unknown): PerformState {
    const request = performParamsSchema.parse(params)
    const engine = request.engine ?? this.#active
    if (request.action === 'set') {
      // The transpose first: the state event the block's change sends then carries both.
      if (request.transpose !== undefined) this.setTranspose(request.transpose)
      if (request.performance) this.setPerformance(request.performance, engine)
    }
    return { engine, performance: this.performance(engine), transpose: this.transpose }
  }

  /**
   * `engine`'s performance block changed from `before` to what the store now
   * holds (a setter, a preset load, Init): the voice manager takes the voice
   * mode and glide (a mode change releases the engine's keyed voices, a glide
   * change retunes the voices sounding); for the active engine, an arp turned
   * off clears its set and releases its steps, any other change takes effect
   * at the next step (latch off releases what no key holds, 47.4). The preset
   * bar hears of it: the change may make the preset dirty (50.3).
   */
  #performanceChanged(engine: EngineId, before: PerformanceBlock): void {
    const after = this.#store.performance(engine)
    this.#router.setGlide(engine, after.glide)
    if (after.glide !== before.glide) this.#retune(engine, { glide: after.glide })
    this.#apply(this.#router.setVoiceMode(engine, after.voiceMode))
    if (engine === this.#active) {
      if (before.arp.on && !after.arp.on) this.#arp.clear()
      else this.#arp.refresh()
      this.#wheelModeChanged(engine, steppingScale(before), steppingScale(after))
    }
    this.#stateEvents.request()
  }

  /**
   * The stepped wheel (#170) turned on, off or moved to another scale on the
   * active engine: its gated voices take their stepped bends, or the wheel's
   * own once it is off — per voice, so a pending one gets it at its start and
   * a tail keeps its bend; later smooth moves go to the group again.
   */
  #wheelModeChanged(engine: EngineId, before: SteppingScale, after: SteppingScale): void {
    if (JSON.stringify(after) !== JSON.stringify(before)) this.#stepVoices(engine)
  }

  /**
   * Clear the arp's set, latched keys too, and stop it (47.6: the renderer
   * that controls it is gone). Its step voices are released, unless `release`
   * is false (a Panic about to free every node).
   */
  stopArp(opts: { readonly release?: boolean } = {}): void {
    this.#arp.clear(opts)
  }

  /**
   * The sequencer (#127): its transport (`play`, `stop`) and its pattern. Its
   * steps sound through `scheduleStepOn`, each track as its own source.
   */
  get sequencer(): Sequencer {
    return this.#sequencer
  }

  /**
   * Step entry, live record and Keep (#130): the rolling buffer of the last
   * eight bars of live notes, `keep()`, `recordArmed` and the held step. It is
   * fed by `noteOn` and `padOn` only, after transpose, scale lock and chord
   * and before the arp: never a phrase, a track's step or an arp step.
   */
  get recorder(): LiveRecorder {
    return this.#recorder
  }

  /** Whether live record is armed (not stored; it records while the transport plays). */
  get recordArmed(): boolean {
    return this.#recorder.recordArmed
  }

  set recordArmed(armed: boolean) {
    this.#recorder.recordArmed = armed
  }

  /**
   * Stop the transport. Its tracks' voices are released, unless `release` is
   * false (a Panic about to free every node): as `stopArp`, and called with it
   * before any CmdPeriod the owner sends.
   */
  stopSequencer(opts: { readonly release?: boolean } = {}): void {
    this.#sequencer.stop(opts)
  }

  /**
   * Stop the metronome's look-ahead (#133), as `stopSequencer`: called with it before
   * any CmdPeriod the owner sends. The click follows the transport, so stopping the
   * transport silences it too; this forgets its place as well. A click already sent
   * (at most one lookahead) is dropped by the CmdPeriod's `/clearSched`.
   */
  stopMetronome(): void {
    this.#metronome.stop()
  }

  /** The metronome's on/off and level (#133). */
  get metronome(): MetronomeSettings {
    return this.#metronomeSettings
  }

  /**
   * Switch the click on or off and set its level in dB, each kept when left out; a bad
   * patch throws and changes nothing. Stored (the mix's `metronome` part). The count-in's
   * bar sounds whatever `on` says, at this level.
   */
  setMetronome(patch: MetronomePatch): MetronomeSettings {
    const parsed = metronomePatchSchema.parse(patch)
    this.#metronomeSettings = { ...this.#metronomeSettings, ...parsed }
    this.#syncMetronome()
    this.#metronome.refresh()
    this.#stateEvents.request()
    return this.#metronomeSettings
  }

  /** Whether `play` is counting in: a bar of clicks before the pattern starts (#133). */
  get countingIn(): boolean {
    return this.#sequencer.countingIn
  }

  /**
   * One click, a timetagged bundle for scsynth to run at `click.atMs`: a one-shot
   * `usyn-click` at the tail of the click group, after the master and after the
   * recorder (server/layout.ts, CLICK_GROUP). Its node id is never reused.
   */
  #click(click: MetronomeClick): void {
    const port = this.#readyPort()
    const scheduler = this.#scheduler
    // While a CmdPeriod rebuilds the tree there is no click group to add to.
    if (!port || !scheduler || this.#heldBack) return
    scheduler.at(click.atMs, [
      sNewMessage(CLICK_DEF, port.effectNodeIds.alloc(), ADD_TO_TAIL, CLICK_GROUP, {
        freq: click.freq,
        amp: click.amp,
      }),
    ])
  }

  /** The global transpose, in semitones. */
  get transpose(): number {
    return this.#store.transpose
  }

  /**
   * Set the global transpose: whole semitones, ±24, the first stage of every
   * live note in every engine (48.6); phrases play as written. A value out of
   * range throws and changes nothing. Returns it.
   */
  setTranspose(semitones: number): number {
    this.#store.setTranspose(transposeSchema.parse(semitones))
    return this.#store.transpose
  }

  /** Each engine's channel strip (#88). */
  strips(): Strips {
    return this.#strips
  }

  /**
   * Change `engine`'s channel strip: level (dB), pan (a balance), mute, solo.
   * Sent at once to every strip node it changes (a solo reaches the rest),
   * and again to each new tree. A bad patch throws and changes nothing.
   * Returns the strip now in force.
   */
  setStrip(engine: EngineId, patch: StripPatch): StripState {
    getEngine(engine)
    const change = stripPatchSchema.parse(patch)
    const before = this.#strips
    this.#strips = { ...before, [engine]: applyStripPatch(before[engine], change) }
    this.#sendStrips(stripControls(before))
    // A mapped control's knob is its modulation's new base (#92).
    for (const [control, value] of Object.entries(change)) {
      if (typeof value !== 'number') continue
      const target = { kind: 'strip', engine, control } as ModTarget
      if (this.#modulation.isMapped(target)) this.#modulation.baseChanged(target, value)
    }
    // The sends are the engine's preset's, the rest the mix's (#94).
    const controls = Object.keys(change)
    if (controls.some(isStripSend)) this.#syncEffects(engine)
    if (controls.some((control) => !isStripSend(control))) this.#syncStrip(engine)
    this.#stateEvents.request()
    return this.#strips[engine]
  }

  // ---- the store (#94): the mix and each engine's effects block

  /**
   * Start from the store: the mix (the strips, the returns, the modulators,
   * the macro knobs, the global assignments, the MIDI mappings) and each
   * engine's effects block (its inserts, sends and assignments), into the
   * holders — no tree yet, so nothing is sent, and nothing is written back.
   * An assignment or a mapping the holders refuse is logged and left out.
   */
  #restore(): void {
    const mix = this.#store.mix()
    // Each step on its own: what a holder refuses is logged and left at its
    // default, never a rack that fails to construct over a stored value.
    const restore = (what: string, step: () => void): void => {
      try {
        step()
      } catch (err) {
        console.error(`[usyn] could not restore ${what}: ${errorText(err)}`)
      }
    }
    this.#restoring = true
    try {
      this.#strips = Object.fromEntries(
        ENGINE_IDS.map((engine) => {
          const { sends } = this.#store.effects(engine)
          return [
            engine,
            {
              ...mix.strips[engine],
              sendReverb: sends.reverb,
              sendDelay: sends.delay,
              sendDrive: sends.drive,
            },
          ]
        }),
      ) as Record<EngineId, StripState>
      for (const engine of ENGINE_IDS) {
        this.#store.effects(engine).inserts.forEach((insert, slot) => {
          if (insert) {
            restore(`${engine}'s insert ${slot + 1}`, () => this.#inserts.set(engine, slot, insert))
          }
        })
      }
      // The returns' and the master's chains (#190) are the mix's.
      for (const chain of BUS_CHAINS) {
        mix.inserts[chain].forEach((insert, slot) => {
          if (insert) {
            restore(`the ${chain}'s insert ${slot + 1}`, () =>
              this.#inserts.set(chain, slot, insert),
            )
          }
        })
      }
      restore('the reverb', () => this.#returns.setReverb(mix.returns.reverb))
      restore('the delay', () => this.#returns.setDelay(mix.returns.delay))
      restore('the drive', () => this.#returns.setDrive(mix.returns.drive))
      this.#masterSection = mix.master
      mix.modulation.lfos.forEach((lfo, index) => {
        restore(`LFO ${index + 1}`, () => this.#modulation.setLfo(index, lfo))
      })
      restore('the follower', () => this.#modulation.setFollower(mix.modulation.follower))
      mix.modulation.macros.forEach((value, index) => {
        restore(`macro ${index + 1}`, () => this.#modulation.setMacro(index, value))
      })
      for (const request of mix.modulation.assignments) this.#assignStored(request)
      for (const engine of ENGINE_IDS) {
        for (const request of this.#store.effects(engine).assignments) this.#assignStored(request)
      }
      restore('the MIDI mappings', () => this.#midiLearn.load(mix.midi))
      this.#velocityCurve = mix.velocity
      this.#metronomeSettings = mix.metronome
    } finally {
      this.#restoring = false
    }
  }

  /**
   * The sequencer's bank (#131) from the store, into the sequencer — the part of
   * `#restore` that needs the sequencer, which is built after it. Nothing is
   * written back (`#restoring`), and the live slot stays on pattern 1.
   */
  #restoreSequencer(): void {
    this.#restoring = true
    try {
      this.#sequencer.setBank(this.#store.sequencer())
    } catch (err) {
      console.error(`[usyn] could not restore the sequencer's bank: ${errorText(err)}`)
    } finally {
      this.#restoring = false
    }
  }

  #syncSequencer(bank: Bank): void {
    if (this.#restoring) return
    try {
      this.#store.setSequencer(bank)
    } catch (err) {
      console.error(`[usyn] could not store the sequencer's bank: ${errorText(err)}`)
    }
    // A write from anywhere (a request, the recorder, Keep, step entry): the host decides when the window hears it.
    if (!this.#disposed) this.emit('seqBank')
  }

  #announceSeq(): void {
    if (!this.#disposed) this.emit('seq')
  }

  /**
   * The sequencer's state as the `seq` event, the window's snapshot and the
   * mirror carry it (#136): the transport, the live and queued pattern, the
   * chain, the track mutes, a summary of each slot, the live pattern in full,
   * record, the metronome, the saved sets' names (as the store last read them)
   * and Keep's buffer. No position: that is read on demand (`seqState`).
   */
  seqSnapshot(): Omit<SeqState, 'position' | 'read' | 'keep'> {
    const seq = this.#sequencer
    const bank = seq.bank
    return {
      playing: seq.playing,
      countingIn: seq.countingIn,
      current: seq.current,
      queued: seq.queued,
      chainPosition: seq.chainPosition,
      mutes: Object.fromEntries(ENGINE_IDS.map((id) => [id, seq.mutes.has(id)])) as Record<
        EngineId,
        boolean
      >,
      slots: bank.patterns.map(slotSummary),
      following: seq.followingChain,
      chain: bank.chain,
      pattern: seq.pattern,
      recordArmed: this.#recorder.recordArmed,
      metronome: this.#metronomeSettings,
      sets: this.#store.patternSets().map((set) => set.name),
      kept: this.#recorder.buffered,
    }
  }

  /** `seqSnapshot` with the transport's position at this moment: what an empty `seq` request answers. */
  seqState(): SeqState {
    return { ...this.seqSnapshot(), position: this.#sequencer.position() }
  }

  /**
   * The sequencer request (#136: the MCP's `synth_seq`, the WS and IPC `seq`),
   * untrusted. None of its parts reads the state; the parts apply in the fixed
   * order of `SEQ_APPLY_ORDER` (perform/seq-request.ts) after the whole request
   * is checked — the schema, every step edit over a copy of the bank, a set's
   * name, SuperCollider running for a play — so a bad part anywhere changes
   * nothing. The one await (the sets' file, read afresh) comes before the check;
   * from the check to the end of the apply nothing yields. Answers with the
   * state after, and the position.
   */
  async seq(params: unknown, opts: { readonly reload?: boolean } = {}): Promise<SeqState> {
    const request = seqParamsSchema.parse(params)
    // The sets' file is read afresh for a set part and for every request but one told
    // not to (a surface's never touches the file).
    if (request.set || opts.reload !== false) {
      try {
        await this.#store.reloadPresets()
      } catch (err) {
        // A read answers with the sets it last knew; a request that names one needs the file.
        if (request.set) throw err
      }
    }
    if (this.#disposed) throw new Error('the engine rack is disposed')
    const plan = this.#planSeq(request)
    return this.#applySeq(request, plan)
  }

  #planSeq(request: SeqParams) {
    const seq = this.#sequencer
    const { set } = request
    const loaded = set && 'load' in set ? bankSchema.parse(this.#store.patternSet(set.load)) : null
    const planned = request.steps
      ? planStepEdits(request.steps, (loaded ?? seq.bank).patterns, seq.current)
      : new Map<number, Pattern>()
    if (set && 'save' in set) this.#store.checkPatternSetSave(set.save)
    if (set && 'delete' in set) this.#store.checkPatternSetDelete(set.delete)
    if (request.transport?.play && !this.#live) {
      throw new Error('the transport needs SuperCollider running: boot it first')
    }
    return { loaded, planned }
  }

  #applySeq(
    request: SeqParams,
    { loaded, planned }: { loaded: Bank | null; planned: ReadonlyMap<number, Pattern> },
  ): SeqState {
    const seq = this.#sequencer
    if (loaded) seq.setBank(loaded)
    for (const [slot, pattern] of planned) seq.setPatternAt(slot, pattern)
    if (request.chain) {
      seq.setChain(
        {
          links: request.chain.links ?? seq.chain.links,
          loop: request.chain.loop ?? seq.chain.loop,
        },
        // A loop flag alone leaves a hand-picked pattern hand-picked.
        { follow: request.chain.links !== undefined },
      )
    }
    for (const [engine, muted] of Object.entries(request.mutes ?? {}) as [EngineId, boolean][]) {
      seq.setMuted(engine, muted)
    }
    if (request.metronome) this.setMetronome(request.metronome)
    if (request.record !== undefined) this.recordArmed = request.record
    const keep = request.keep ? this.#recorder.keep() : undefined
    const { set } = request
    if (set && 'save' in set) this.#store.savePatternSet(set.save, seq.bank)
    if (set && 'delete' in set) this.#store.deletePatternSet(set.delete)
    const transport = request.transport
    if (transport?.stop) seq.stop()
    if (transport && transport.queue !== undefined) {
      if (transport.queue === null) seq.cancelQueue()
      else seq.queue(transport.queue)
    }
    if (transport?.play) seq.play()
    const read =
      request.pattern === undefined
        ? undefined
        : { slot: request.pattern, pattern: seq.patternAt(request.pattern) }
    return {
      ...this.seqState(),
      ...(read && { read }),
      ...(keep && { keep }),
    }
  }

  /**
   * The named pattern sets (#131): the whole bank saved under a name, as user
   * presets are. Each first takes in what other processes sharing the store's
   * dir saved or deleted (as the `presets` op does). A set is the bank's copy at
   * the time: pattern steps and locks and the chain, nothing else.
   */
  async patternSets(): Promise<PatternSetEntry[]> {
    await this.#store.reloadPresets()
    return this.#store.patternSets()
  }

  /** Save the live bank as set `name` (any case overwrites; the user presets' name rules). */
  async savePatternSet(name: string): Promise<PatternSetEntry> {
    await this.#store.reloadPresets()
    return this.#store.savePatternSet(name, this.#sequencer.bank)
  }

  /**
   * Replace the live bank with set `name`: checked whole by the sequencer
   * (`setBank`), which syncs it to the store. The live slot, a queued pattern
   * and the transport stay as they are.
   */
  async loadPatternSet(name: string): Promise<void> {
    await this.#store.reloadPresets()
    this.#sequencer.setBank(this.#store.patternSet(name))
  }

  async deletePatternSet(name: string): Promise<void> {
    await this.#store.reloadPresets()
    this.#store.deletePatternSet(name)
  }

  /** An assignment from a stored block: the store's load vouched for it, so a refusal is logged, never thrown. */
  #assignStored(request: AssignmentRequest): void {
    try {
      this.#modulation.assign(request)
    } catch (err) {
      console.error(`[usyn] could not restore an assignment: ${errorText(err)}`)
    }
  }

  /**
   * The engine's effects block replaced from the store (a preset load, Init):
   * the assignments onto the engine go, its inserts and sends follow the
   * block, and the block's assignments come in — through the holders, so a
   * live tree hears it. The mix never moves. What the holders took is written
   * back last: the block, less anything they refused.
   */
  #takeStoredEffects(engine: EngineId): void {
    const block = this.#store.effects(engine)
    // The block replaces the chain, even an insert of the same type: its delta listen ends (#174).
    this.#inserts.endDelta(engine)
    this.#restoring = true
    try {
      for (const assignment of this.#modulation.state().assignments) {
        if (isPresetTarget(engine, assignment.target)) this.#modulation.unassign(assignment.id)
      }
      block.inserts.forEach((insert, slot) => {
        try {
          if (insert) this.#inserts.set(engine, slot, insert)
          else if (this.#inserts.slots(engine)[slot]) this.#inserts.clear(engine, slot)
        } catch (err) {
          console.error(`[usyn] could not load the preset's insert ${slot + 1}: ${errorText(err)}`)
          // Never the insert from before: the slot is emptied, and the block
          // written back below says so (the preset shows dirty).
          if (this.#inserts.slots(engine)[slot]) this.#inserts.clear(engine, slot)
        }
      })
      this.setStrip(engine, {
        sendReverb: block.sends.reverb,
        sendDelay: block.sends.delay,
        sendDrive: block.sends.drive,
      })
      for (const request of block.assignments) this.#assignStored(request)
    } finally {
      this.#restoring = false
    }
    this.#syncEffects(engine)
  }

  #effectsOf(engine: EngineId): EffectsBlock {
    const strip = this.#strips[engine]
    return {
      inserts: this.#inserts.slots(engine),
      sends: { reverb: strip.sendReverb, delay: strip.sendDelay, drive: strip.sendDrive },
      assignments: this.#modulation
        .state()
        .assignments.filter((assignment) => isPresetTarget(engine, assignment.target))
        .map(storedAssignment),
    }
  }

  /**
   * An engine's chain, sends and assignments are its preset's: its effects
   * block goes into the store, and a change in it marks the preset dirty. A
   * return's or the master's chain is the mix's (#190).
   */
  #syncEffects(owner: InsertOwner): void {
    if (this.#restoring) return
    if (isBusChain(owner)) {
      this.#store.setBusInserts(
        Object.fromEntries(BUS_CHAINS.map((id) => [id, this.#inserts.slots(id)])) as Record<
          BusChainId,
          readonly (Insert | null)[]
        >,
      )
      // Its assignments are the mix's too, and a move, a clear or a new type changes them.
      this.#syncModulation()
      return
    }
    this.#store.setEffects(owner, this.#effectsOf(owner))
  }

  #syncStrip(engine: EngineId): void {
    if (this.#restoring) return
    this.#store.setMixStrip(engine, mixStripOf(this.#strips[engine]))
  }

  #syncReturns(): void {
    if (this.#restoring) return
    this.#store.setReturns(storedReturns(this.#returns.state()))
  }

  #syncMaster(): void {
    if (this.#restoring) return
    this.#store.setMasterSection(this.#masterSection)
  }

  #syncModulation(): void {
    if (this.#restoring) return
    this.#store.setModulation(storedModulationOf(this.#modulation.state()))
  }

  #syncAssignment(target: ModTarget): void {
    if (isGlobalTarget(target)) this.#syncModulation()
    else this.#syncEffects(target.engine)
  }

  #syncMidi(): void {
    if (this.#restoring) return
    this.#store.setMidiMappings(this.#midiLearn.state().mappings)
  }

  #syncMetronome(): void {
    if (this.#restoring) return
    this.#store.setMetronome(this.#metronomeSettings)
  }

  #syncVelocityCurve(): void {
    if (this.#restoring) return
    this.#store.setVelocityCurve(this.#velocityCurve)
  }

  /**
   * `/n_set` each strip node whose controls differ from `was`; without `was`,
   * every strip node. A tree's strip nodes start silent (`on` 0), and one the
   * rack attaches to may hold another rack's state, so a new generation and
   * every rebuilt tree get every strip in full.
   */
  #sendStrips(was?: Record<EngineId, StripControls>): void {
    const port = this.#readyPort()
    if (!port) return
    const now = stripControls(this.#strips)
    for (const engine of ENGINE_IDS) {
      const controls = now[engine]
      const old = was?.[engine]
      if (
        old &&
        (Object.keys(controls) as (keyof StripControls)[]).every((k) => old[k] === controls[k])
      ) {
        continue
      }
      // A control an assignment holds is never /n_set: that would unmap it (#92).
      const mapped = this.#modulation.mappedStripControls(engine)
      const send = Object.fromEntries(Object.entries(controls).filter(([k]) => !mapped.has(k)))
      port.nSet(stripNodeId(engine), send)
    }
  }

  /** The knob's current value for a modulation target: the base its assignment swings around (#92). */
  #baseOf(target: ModTarget): number {
    switch (target.kind) {
      case 'param':
        return this.#params[target.engine][target.param] ?? 0
      case 'insert':
        return this.#inserts.slots(target.engine)[target.slot]?.params[target.param] ?? 0
      case 'strip':
        return this.#strips[target.engine][target.control]
    }
  }

  /** The knob's value as a MIDI learn mapping reads it (#93); null while the knob isn't there. */
  #knobValue(target: LearnTarget): number | null {
    switch (target.kind) {
      case 'param':
        return this.#params[target.engine][target.param] ?? null
      case 'insert':
        return this.#inserts.slots(target.engine)[target.slot]?.params[target.param] ?? null
      case 'strip':
        return this.#strips[target.engine][target.control]
      case 'macro':
        return this.#modulation.state().macros[target.index] ?? null
    }
  }

  /** A learned controller moves a knob the way any hand does (#93): through the knob's own setter. */
  #moveKnob(target: LearnTarget, value: number): number {
    switch (target.kind) {
      case 'param':
        return this.setParams({ [target.param]: value }, target.engine)[target.param] ?? value
      case 'insert':
        return (
          this.setInsert(target.engine, target.slot, { params: { [target.param]: value } }).params[
            target.param
          ] ?? value
        )
      case 'strip':
        return this.setStrip(target.engine, { [target.control]: value })[target.control]
      case 'macro':
        return this.setMacro(target.index, value)
    }
  }

  /** The MIDI learn mappings and the knob waiting to learn (#93). */
  midiLearn(): MidiLearnState {
    return this.#midiLearn.state()
  }

  /** Arm `target` to learn the next controller (#93); null stops waiting. What isn't a knob throws. */
  learnMidi(target: LearnTarget | null): void {
    this.#midiLearn.learn(target)
    this.#stateEvents.request()
  }

  /** Drop the mapping that moves `target` (#93). */
  unlearnMidi(target: LearnTarget): void {
    this.#midiLearn.unlearn(target)
    this.#syncMidi()
    this.#stateEvents.request()
  }

  /**
   * Pick the curve, the fixed curve's velocity or the soft pedal's depth (#169),
   * each kept when left out; a bad patch throws and changes nothing.
   */
  setVelocityCurve(patch: VelocityCurvePatch): VelocityCurveSetting {
    const parsed = velocityCurvePatchSchema.parse(patch)
    this.#velocityCurve = { ...this.#velocityCurve, ...parsed }
    this.#syncVelocityCurve()
    this.#stateEvents.request()
    return this.#velocityCurve
  }

  /** Replace every MIDI learn mapping; a bad one throws and changes nothing. */
  loadMidiMappings(mappings: readonly unknown[]): void {
    this.#midiLearn.load(mappings)
    this.#syncMidi()
    this.#stateEvents.request()
  }

  /**
   * A control change on a MIDI channel (#93): binds the knob waiting to
   * learn, or moves the knob mapped to it once the controller has picked
   * the knob up. Anything else is nothing.
   */
  controlChange(channel: number, controller: number, value: number): ControlChangeOutcome {
    const outcome = this.#midiLearn.controlChange(channel, controller, value)
    if (outcome.kind === 'bound') {
      this.#syncMidi()
      this.#stateEvents.request()
    }
    return outcome
  }

  /** Each engine's four insert slots (#90). */
  inserts(): Readonly<Record<InsertOwner, readonly (Insert | null)[]>> {
    return this.#inserts.all()
  }

  /** The reverb and the delay return (#91). */
  returns(): Returns {
    return this.#returns.state()
  }

  /** Change the reverb return (#91): a type (or a GVerb size) crossfades a new node in. A bad patch throws and changes nothing. */
  setReverb(patch: ReverbPatch): ReverbReturn {
    const reverb = this.#returns.setReverb(patch)
    this.#syncReturns()
    this.#stateEvents.request()
    return reverb
  }

  /** The LFOs, the follower, the macro knobs and the assignments (#92). */
  modulation(): ModulationState {
    return this.#modulation.state()
  }

  /** Change LFO `index` (0–3): shape, free rate, or a division to sync to (#92). */
  setLfo(index: number, patch: LfoPatch): LfoSettings {
    const lfo = this.#modulation.setLfo(index, patch)
    this.#syncModulation()
    this.#stateEvents.request()
    return lfo
  }

  /** Change the envelope follower: the engine it listens to, attack, release (#92). */
  setFollower(patch: FollowerPatch): FollowerSettings {
    const follower = this.#modulation.setFollower(patch)
    this.#syncModulation()
    this.#stateEvents.request()
    return follower
  }

  /** Move macro knob `index` (0–7) to `value`, 0..1 (#92). */
  setMacro(index: number, value: number): number {
    const macro = this.#modulation.setMacro(index, value)
    this.#syncModulation()
    this.#stateEvents.request()
    return macro
  }

  /**
   * Assign a source to a target with a depth (#92): the knob keeps its place,
   * the modulation swings around it. One per target; a new one replaces it.
   * A bad request, or a target that can't be modulated, throws and changes nothing.
   */
  assign(request: AssignmentRequest): Assignment {
    const assignment = this.#modulation.assign(request)
    this.#syncAssignment(assignment.target)
    this.#stateEvents.request()
    return assignment
  }

  /** Remove an assignment: its target goes back to its knob (#92). */
  unassign(id: string): void {
    const target = this.#modulation.state().assignments.find((a) => a.id === id)?.target
    this.#modulation.unassign(id)
    if (target) this.#syncAssignment(target)
    this.#stateEvents.request()
  }

  /** Change the delay return (#91): its division is a time at the clock's tempo. A bad patch throws and changes nothing. */
  setDelay(patch: DelayPatch): DelayReturn {
    const delay = this.#returns.setDelay(patch)
    this.#syncReturns()
    this.#stateEvents.request()
    return delay
  }

  /** Change the drive return (#189): its drive and its level, each a knob. */
  setDrive(patch: DrivePatch): DriveReturn {
    const drive = this.#returns.setDrive(patch)
    this.#syncReturns()
    this.#stateEvents.request()
    return drive
  }

  /** The master section's EQ and compressor settings (#89). */
  masterSection(): MasterSection {
    return this.#masterSection
  }

  /**
   * Change the master section (#89): the attached session takes the change at
   * once and keeps it for every rebuilt tree; a session attached later gets
   * the whole section. In the store's mix (#94). A bad patch throws and
   * changes nothing.
   */
  setMasterSection(patch: MasterPatch): MasterSection {
    const change = masterPatchSchema.parse(patch)
    this.#masterSection = applyMasterPatch(this.#masterSection, change)
    this.#port?.setMasterSection(change)
    this.#syncMaster()
    this.#stateEvents.request()
    return this.#masterSection
  }

  // ---- the mix and the modulation as one request each (#95)

  /** The mix: every strip, every insert slot, the returns and the master section. */
  mixState(): MixState {
    return {
      strips: this.#strips,
      inserts: this.#inserts.all(),
      returns: this.#returns.state(),
      master: this.#masterSection,
      delta: this.#inserts.delta(),
    }
  }

  /**
   * The mix request (#95: the MCP's `synth_mix`, the WS and IPC `mix`),
   * untrusted: `get` the mix, or `set` part of it. A set is checked whole
   * first — the schema, then every insert change against the slot it lands
   * in and the returns against this scsynth's installed defs, as the
   * setters check — so a bad field changes nothing. Answers with the mix after.
   */
  mix(params: unknown): MixState {
    const request = mixParamsSchema.parse(params)
    if (request.action === 'set') this.#applyMixSet(request)
    return this.mixState()
  }

  #applyMixSet(set: MixSet): void {
    const strips = Object.entries(set.strips ?? {}) as [EngineId, StripPatch][]
    const inserts = Object.entries(set.inserts ?? {}) as [InsertOwner, InsertSlotChange[]][]
    // Every insert change against its slot, in order, and the returns, before
    // anything moves: a param the slot's type lacks, or a def this boot
    // couldn't install, refuses the whole set.
    for (const [engine, changes] of inserts) {
      assertInsertOwner(engine)
      const slots = [...this.#inserts.slots(engine)]
      for (const { slot, clear, ...patch } of changes) {
        slots[slot] = clear ? null : this.#inserts.prepare(slots[slot] ?? null, patch)
      }
    }
    // Delta listen (#174) lands last: checked against its chain as the set leaves it.
    if (set.delta) this.#inserts.assertDelta(set.delta, this.#slotsAfter(set, set.delta.engine))
    if (set.returns?.reverb) this.#returns.checkReverb(set.returns.reverb)
    if (set.returns?.delay) this.#returns.checkDelay(set.returns.delay)
    if (set.returns?.drive) this.#returns.checkDrive(set.returns.drive)
    for (const [engine, patch] of strips) if (patch) this.setStrip(engine, patch)
    for (const [engine, changes] of inserts) {
      for (const { slot, clear, ...patch } of changes) {
        if (!clear) this.setInsert(engine, slot, patch)
        else if (this.#inserts.slots(engine)[slot]) this.clearInsert(engine, slot)
      }
    }
    // After the slot changes: a set can put an insert in and place it.
    for (const [engine, moves] of Object.entries(set.moves ?? {}) as [
      InsertOwner,
      InsertMove[],
    ][]) {
      for (const { from, to } of moves) this.moveInsert(engine, from, to)
    }
    if (set.returns?.reverb) this.setReverb(set.returns.reverb)
    if (set.returns?.delay) this.setDelay(set.returns.delay)
    if (set.returns?.drive) this.setDrive(set.returns.drive)
    if (set.master) this.setMasterSection(set.master)
    // After the slot changes and moves, which end a delta on what they touch.
    if (set.delta !== undefined) this.setDelta(set.delta)
  }

  /** Which of `engine`'s slots hold an insert once `set`'s slot changes and moves land. */
  #slotsAfter(set: MixSet, engine: InsertOwner): (Insert | null)[] {
    const slots = [...this.#inserts.slots(engine)]
    for (const { slot, clear, ...patch } of set.inserts?.[engine] ?? []) {
      slots[slot] = clear ? null : applyInsertPatch(slots[slot] ?? null, patch)
    }
    for (const { from, to } of set.moves?.[engine] ?? []) {
      slots.splice(to, 0, ...slots.splice(from, 1))
    }
    return slots
  }

  /**
   * Delta listen (#174): play `target`'s wet minus its dry in place of its
   * output, past its mix, or end it (null). One insert at a time, never
   * stored, never a preset's: it ends when that insert is cleared, replaced,
   * moved or bypassed, on a preset load of its engine, and with the tree.
   * Throws, changing nothing, on an empty slot or with SC off.
   */
  setDelta(target: DeltaTarget | null): DeltaTarget | null {
    if (target) assertInsertOwner(target.engine)
    const before = this.#inserts.delta()
    this.#inserts.setDelta(target)
    if (this.#inserts.delta() !== before) this.#stateEvents.request()
    return this.#inserts.delta()
  }

  /**
   * The modulation request (#95: the MCP's `synth_mod`, the WS and IPC
   * `mod`; `mod` here is the wheel), untrusted: `get` the LFOs, the follower,
   * the macro knobs and the assignments, or `set` part of it. Checked whole
   * first — the schema, every removal names an assignment, every addition is
   * one this tree can take
   * (a target that can be modulated, a source with a node, the assign def
   * installed) — so a bad field changes nothing; a control bus running out
   * mid-set is the one refusal found only as it lands. Removals run before
   * additions, so one set can move an assignment. Answers with the state after.
   */
  modulate(params: unknown): ModulationState {
    const request = modParamsSchema.parse(params)
    if (request.action === 'set') this.#applyModSet(request)
    return this.modulation()
  }

  #applyModSet(set: ModSet): void {
    const assignments = this.#modulation.state().assignments
    const removals = new Set(
      (set.unassign ?? []).map((which) => {
        const found =
          typeof which === 'string'
            ? assignments.find((a) => a.id === which)
            : assignments.find((a) => targetKey(a.target) === targetKey(which))
        if (!found) {
          throw new Error(
            `no assignment ${typeof which === 'string' ? `'${which}'` : `on ${targetKey(which)}`}`,
          )
        }
        return found.id
      }),
    )
    for (const request of set.assign ?? []) this.#modulation.assertAssignable(request)
    for (const { index, ...patch } of set.lfos ?? []) this.setLfo(index, patch)
    if (set.follower) this.setFollower(set.follower)
    for (const { index, value } of set.macros ?? []) this.setMacro(index, value)
    for (const id of removals) this.unassign(id)
    for (const request of set.assign ?? []) this.assign(request)
  }

  /**
   * Put an insert in `engine`'s `slot` (0–3), or change the one there: a new
   * type, bypass, or params (#90). It fades in, a replaced one fades out.
   * Throws, changing nothing, on a bad engine, slot or patch.
   */
  setInsert(engine: InsertOwner, slot: number, patch: InsertPatch): Insert {
    assertInsertOwner(engine)
    const insert = this.#inserts.set(engine, slot, patch)
    this.#syncEffects(engine)
    this.#stateEvents.request()
    return insert
  }

  /** Empty `engine`'s `slot`: its insert fades out (#90). */
  clearInsert(engine: InsertOwner, slot: number): void {
    assertInsertOwner(engine)
    this.#inserts.clear(engine, slot)
    this.#syncEffects(engine)
    this.#stateEvents.request()
  }

  /** Move `engine`'s insert from slot `from` to `to`; the ones between shift over (#90). */
  moveInsert(engine: InsertOwner, from: number, to: number): void {
    assertInsertOwner(engine)
    this.#inserts.move(engine, from, to)
    this.#syncEffects(engine)
    this.#stateEvents.request()
  }

  /** Pitch wheel, normalized −1..1 (clamped); retunes the active engine's voices. */
  bend(value: number): void {
    const steps = wheelSteps(this.#bend)
    this.#bend = clampFinite('bend', value, -1, 1)
    // The stepped wheel (#170) sends per voice, and only when the step changes.
    if (!this.#steppingScale(this.#active)) this.#retune(this.#active, { bend: this.#bend })
    else if (wheelSteps(this.#bend) !== steps) this.#stepVoices(this.#active)
    this.#stateEvents.request()
  }

  /** The scale `engine`'s wheel steps in (#170), or null for the smooth wheel. */
  #steppingScale(engine: EngineId): SteppingScale {
    return steppingScale(this.#store.performance(engine))
  }

  /** The bend a voice of `engine` sounding `note` takes now: its own stepped one (#170), else the wheel's. */
  #voiceBend(engine: EngineId, note: number): number {
    const scale = this.#steppingScale(engine)
    if (!scale) return this.#bend
    this.#steppedEngines.add(engine)
    return steppedBend(note, this.#bend, scale, getEngine(engine).bendRange)
  }

  /**
   * Each gated voice of `engine` to the bend it takes now (#170, `#voiceBend`):
   * the started ones in one immediate bundle, so a chord steps in one control
   * block; a pending one in a bundle at its start, never before it exists (a
   * stray `/n_set` there is "Node not found"). A timed legato retune still
   * ahead takes the note sounding until then now, and its new note's bend in a
   * bundle at the retune's time: sent after the retune's own, it lands after it
   * (scsynth keeps equal timetags in order). Release tails keep their bend.
   */
  #stepVoices(engine: EngineId): void {
    const port = this.#readyPort()
    if (!port) return
    if (!this.#steppingScale(engine)) this.#steppedEngines.delete(engine)
    const now = this.#clock.now()
    const immediate: OscMessage[] = []
    const later = (at: number, message: OscMessage): void => {
      try {
        this.#scheduler?.at(at, [message])
      } catch (err) {
        // scsynth's queue is full: the voice keeps the bend it was last sent.
        console.error(`[usyn] stepped bend not sent: ${err instanceof Error ? err.message : err}`)
      }
    }
    for (const voice of this.#router.gated(engine)) {
      if (voice.releaseAt !== null && voice.releaseAt <= now) continue
      const set = (note: number) =>
        nSetMessage(voice.nodeId, { bend: this.#voiceBend(engine, note) })
      const retune = voice.retune !== null && voice.retune.at > now ? voice.retune : null
      const first = set(retune ? retune.from : voice.note)
      if (voice.startAt === null) immediate.push(first)
      else later(voice.startAt, first)
      if (retune) later(retune.at, set(voice.note))
    }
    if (immediate.length > 0) port.sendBundle(1n, immediate)
  }

  /** Mod wheel 0..1 (clamped); the active engine's SynthDef applies it to its macro target. */
  mod(value: number): void {
    this.#mod = clampFinite('mod', value, 0, 1)
    this.#retune(this.#active, { mod: this.#mod })
    this.#stateEvents.request()
  }

  /** `source`'s pedal (default: the one default pedal); notes sustain while any pedal is down (#29). */
  sustain(on: boolean, source?: string): void {
    this.#apply(this.#router.sustain(on, source))
    this.#stateEvents.request()
  }

  /** `source`'s sostenuto (#169): holds the notes of its source sounding now, until it comes up. */
  sostenuto(on: boolean, source?: string): void {
    this.#apply(this.#router.sostenuto(on, source))
  }

  /**
   * How long `engine` rings after a note's end, for a capture's tail: its
   * release, or for one-shots (the Drum, #194), which have none, the longest
   * of its pieces' decays.
   */
  #ringSeconds(engine: EngineId): number {
    const params = this.#params[engine]
    if (!getEngine(engine).oneShot) return params.release ?? 0
    const decays = Object.entries(params).filter(([id]) => id.endsWith('Decay'))
    return Math.max(0, ...decays.map(([, seconds]) => seconds))
  }

  /**
   * Whether the note picks `engine`'s SynthDef now (the Drum in Kit, #194):
   * then a key is a piece, not a pitch, and the pitch stages of the note
   * pipeline (transpose, scale lock, chord) leave it alone.
   */
  #noteMapped(engine: EngineId): boolean {
    const { synthDef } = getEngine(engine)
    if (typeof synthDef === 'string' || !synthDef.byNote) return false
    return (
      Math.round(this.#params[engine][synthDef.byNote.param] ?? Number.NaN) ===
      synthDef.byNote.value
    )
  }

  /** `source`'s soft pedal (#169): live notes of its source started while it is down play softer. */
  soft(on: boolean, source?: string): void {
    this.#router.soft(on, source)
  }

  /**
   * A live note (D3): `source` pressed key `note` on the active engine. It
   * passes the note pipeline first — transpose, scale lock, then chord mode in
   * poly (D4; mono and legato play the one note, 49.6) — and the key owns
   * every voice it sounds. Returns the lowest voice's node id, or null if
   * nothing sounded (SC off, or a key the pipeline moved out of MIDI 0–127).
   *
   * On a kit (#132) the key skips transpose, scale lock and chord mode: it
   * plays its own slice, and a key with no slice plays nothing. Voice mode and
   * the arp still apply; a kit wants poly, since mono and legato let one slice
   * sound at a time and a legato key-over-key plays nothing new.
   */
  noteOn(note: number, rawVelocity: number, source: string): number | null {
    assertNote(note, rawVelocity)
    const velocity = this.#liveVelocity(rawVelocity, source)
    const engine = this.#active
    const performance = this.#store.performance(engine)
    // In Kit a key is a piece: transposed or snapped to a scale it would be another piece.
    // A Sampler kit's key is its slice, the same way (#132).
    const notes =
      this.#noteMapped(engine) || this.#isKit(engine)
        ? [note]
        : liveNotes(note, this.#store.transpose, performance, {
            chord: performance.voiceMode === 'poly',
          })
    return this.#liveKeyOn(engine, source, note, notes, velocity)
  }

  /**
   * A chord pad (#164): `source` pressed pad `degree` (1–8), its root in MIDI
   * `octave`. It sounds the active engine's Chord pill voicing on that degree
   * of its Scale pill scale (C major when chromatic), chord mode and scale lock
   * on or off (`padNotes`), past the chord stage but through transpose, the arp
   * and voice mode. The pad is one key of its source, apart from every played
   * note, so `padOff` releases what it started whatever changed since.
   * Returns the lowest voice's node id, or null if nothing sounded.
   */
  padOn(degree: number, octave: number, rawVelocity: number, source: string): number | null {
    assertPad(degree, octave, rawVelocity)
    const velocity = this.#liveVelocity(rawVelocity, source)
    const engine = this.#active
    const performance = this.#store.performance(engine)
    const notes = padNotes(degree, octave, this.#store.transpose, performance, {
      chord: performance.voiceMode === 'poly',
    })
    return this.#liveKeyOn(engine, source, padKey(degree), notes, velocity)
  }

  /** `source` let go of pad `degree`: every voice its press started ends, and it leaves the arp's set. */
  padOff(degree: number, source: string): void {
    this.noteOff(padKey(degree), source)
  }

  /** A live key's velocity as it sounds: shaped for a MIDI input, softened under its source's soft pedal. */
  #liveVelocity(rawVelocity: number, source: string): number {
    // Only a MIDI input's touch is shaped (#168), here before the arp, so a held
    // key's steps replay the shaped velocity; phrases and scheduled notes skip it.
    const shaped = isMidiNoteSource(source)
      ? applyVelocityCurve(rawVelocity, this.#velocityCurve)
      : rawVelocity
    // The soft pedal after the curve (#169): of the note's own source, on the note as it starts.
    return this.#router.softFor(source)
      ? applySoftPedal(shaped, this.#velocityCurve.softDepth)
      : shaped
  }

  /** The recorder's tap: a failure is reported on stderr and never reaches the key (#130). */
  #tapRecorder(tap: () => void): void {
    try {
      tap()
    } catch (err) {
      console.error(`[usyn] step entry or record failed: ${errorText(err)}`)
    }
  }

  /** Live key `key` of `source` sounds `notes` (the pipeline's), or joins the arp's set. */
  #liveKeyOn(
    engine: EngineId,
    source: string,
    key: number,
    notes: readonly number[],
    velocity: number,
  ): number | null {
    if (!this.#readyPort() || this.#unavailableReason(engine)) return null
    // The tap (#130): what the arp or the voice mode is handed, heard now or not.
    this.#tapRecorder(() =>
      this.#recorder.keyDown(
        engine,
        source,
        key,
        notes,
        velocity,
        !this.#store.performance(engine).arp.on &&
          !notes.every((sounding) => this.#outsideKit(engine, sounding)),
      ),
    )
    if (!this.#store.performance(engine).arp.on) {
      // No slice, no voice (#132): nothing is stolen for it.
      if (notes.every((sounding) => this.#outsideKit(engine, sounding))) return null
      const intents = this.#router.chordOn(engine, source, key, notes, velocity)
      this.#apply(intents)
      return intents.find((intent) => intent.type !== 'release')?.nodeId ?? null
    }
    // The arp (D4: after chord expansion): the key joins the held set; its
    // steps are voices of their own (source `arp`), so nothing sounds now. The
    // caller's assert covers the shaped velocity too: a curve keeps 1–127 in 1–127.
    this.#arp.keyDown(
      source,
      key,
      notes.map((sounding) => ({ note: sounding, velocity })),
    )
    return null
  }

  /**
   * Start a note on `engine` at `atMs` (wall-clock ms, `wallClockMs()`; schedule
   * within LOOKAHEAD_MS of now): its `/s_new` goes out now in a bundle scsynth
   * plays then, sample-exact. For the arp and other clock-driven players; live
   * notes use `noteOn`. Returns the voice's node id, or null if nothing will sound.
   *
   * Any engine, active or not (#126): the voice sounds in that engine's group,
   * on its bus and through its strip, under that engine's voice mode and cap,
   * while live keys keep playing the active one. A track plays as its own
   * source (`trackSource(engine)`), on its own engine only.
   */
  scheduleNoteOn(
    engine: EngineId,
    note: number,
    velocity: number,
    source: string,
    atMs: number,
  ): number | null {
    getEngine(engine)
    assertTime(atMs)
    assertSourcePlays(source, engine)
    return this.#noteOn(engine, note, velocity, source, atMs)
  }

  /**
   * Release `source`'s note in `engine` at `atMs` (wall-clock ms) — at its
   * start, if that is later and the voice has not started yet.
   */
  scheduleNoteOff(engine: EngineId, note: number, source: string, atMs: number): void {
    getEngine(engine)
    assertTime(atMs)
    assertSourcePlays(source, engine)
    this.#apply(this.#router.noteOff(source, note, engine, atMs))
  }

  /**
   * Start a whole step on `engine` at `atMs` (#127; times as `scheduleNoteOn`):
   * every note's `/s_new` goes out now in one bundle scsynth plays then, where
   * a `scheduleNoteOn` per note is a bundle each (#124). Each note is a key of
   * its own, which `scheduleStepOff` ends it by, so two steps' voices of one
   * pitch stay apart. Notes play as written, each with its velocity; in mono
   * and legato the step sounds its top note alone. `locks` (#128) are the
   * step's param locks: the voices this step starts get them (#send), nothing
   * else. The step is checked whole before anything moves.
   */
  scheduleStepOn(
    engine: EngineId,
    notes: readonly ScheduledStepNote[],
    source: string,
    atMs: number,
    locks: readonly StepLock[] = [],
  ): void {
    getEngine(engine)
    assertTime(atMs)
    assertSourcePlays(source, engine)
    for (const { note, velocity } of notes) assertNote(note, velocity)
    assertStepLocks(engine, locks)
    this.#stepOn(engine, notes, source, atMs, locks)
  }

  /** Release `source`'s step notes `keys` in `engine` at `atMs`, in one bundle. */
  scheduleStepOff(engine: EngineId, keys: readonly number[], source: string, atMs: number): void {
    getEngine(engine)
    assertTime(atMs)
    assertSourcePlays(source, engine)
    this.#stepOff(engine, keys, source, atMs)
  }

  #stepOn(
    engine: EngineId,
    notes: readonly ScheduledStepNote[],
    source: string,
    atMs: number,
    locks: readonly StepLock[] = [],
  ): void {
    if (notes.length === 0 || !this.#readyPort() || this.#unavailableReason(engine)) return
    // One voice (mono, legato): the top note, once, not eight steals at one time.
    const sounding =
      this.#router.voiceMode(engine) === 'poly'
        ? notes
        : [notes.reduce((top, note) => (note.note > top.note ? note : top))]
    // Every note's intents, then one send: the same time is one bundle (#send).
    const intents = sounding.flatMap(({ key, note, velocity }) =>
      this.#router.chordOn(engine, source, key, [note], velocity, atMs),
    )
    this.#apply(intents, this.#lockedSpawns(engine, intents, locks))
  }

  /**
   * The step's locks (#128) by the node of each voice it starts: its spawns
   * only, never a steal's release or a legato retune (a voice an earlier step
   * started) in the same intents. Values as a knob holds them (`clampParam`).
   */
  #lockedSpawns(
    engine: EngineId,
    intents: readonly VoiceIntent[],
    locks: readonly StepLock[],
  ): ReadonlyMap<number, Readonly<Record<string, number>>> | undefined {
    if (locks.length === 0) return undefined
    const params = getEngine(engine).params
    const values: Record<string, number> = {}
    for (const { param, value } of locks) {
      const def = params.find((candidate) => candidate.id === param)
      if (def) values[param] = clampParam(def, value)
    }
    return new Map(
      intents.filter((intent) => intent.type === 'spawn').map((intent) => [intent.nodeId, values]),
    )
  }

  #stepOff(engine: EngineId, keys: readonly number[], source: string, atMs: number): void {
    this.#apply(keys.flatMap((key) => this.#router.noteOff(source, key, engine, atMs)))
  }

  /**
   * Release `source`'s note in whichever engine holds it (held notes outlive a
   * switch), and take its key out of the arp's set — pedal or not (47.4).
   */
  noteOff(note: number, source: string): void {
    this.#tapRecorder(() => this.#recorder.keyUp(source, note))
    this.#arp.keyUp(source, note)
    this.#apply(this.#router.noteOff(source, note))
  }

  /** Release every note `source` holds, pedal or not (stuck-note safety), and lift its pedal. */
  releaseSource(source: string): void {
    this.#tapRecorder(() => this.#recorder.releaseSource(source))
    this.#arp.releaseSource(source)
    const pedalDown = this.#router.sustained
    this.#apply(this.#router.releaseSource(source))
    if (pedalDown !== this.#router.sustained) this.#stateEvents.request()
  }

  /**
   * Release every held and sustained voice in every engine, and lift every
   * pedal: a source gone with its pedal down would sustain every later note.
   */
  allNotesOff(): void {
    // The latched set too, and the arp stops (47.4); so does the transport (#127).
    this.#arp.clear()
    this.#tapRecorder(() => this.#recorder.releaseAll())
    // Its tracks' voices are released with the rest, just below.
    this.#sequencer.stop({ release: false })
    this.#metronome.stop()
    const pedalDown = this.#router.sustained
    this.#router.liftPedals()
    this.#apply(this.#router.releaseAll())
    if (pedalDown) this.#stateEvents.request()
  }

  /**
   * Play a timed phrase on the engine active now (switching mid-phrase doesn't
   * move it). With `capture`, the phrase starts once the recorder runs, and the
   * recording (phrase + release tail) comes back analyzed.
   */
  async playNotes(
    notes: PlayNotesCommand['notes'],
    opts: { readonly capture?: boolean } = {},
  ): Promise<PlayedPhrase> {
    const { played } = await this.execute({ op: 'playNotes', notes, capture: opts.capture })
    if (!played) throw new Error('playNotes played nothing')
    return played
  }

  async #playNotes(notes: readonly PhraseNote[], capture: boolean): Promise<PlayedPhrase> {
    const engine = this.#active
    const port = this.#readyPort()
    if (!port) throw new Error('SuperCollider is not running')
    const reason = this.#unavailableReason(engine)
    if (reason) throw new Error(`engine '${engine}' can't play: ${reason}`)

    const source = `play:${++this.#phraseCount}`
    const events = phraseEvents(notes)
    const phrase: { playback: PhrasePlayback | null } = { playback: null }
    const start = () => {
      phrase.playback = playPhrase(events, (event) => {
        if (event.kind === 'on') this.#noteOn(engine, event.note, event.velocity, source)
        else this.noteOff(event.note, source)
      })
      this.#phrases.add(phrase.playback)
    }
    const played = { engine, notes: notes.length, seconds: phraseSeconds(notes) }
    try {
      if (!capture) {
        start()
        await phrase.playback?.done
        return played
      }
      const recording = await port.record({
        seconds: captureSeconds(notes, this.#ringSeconds(engine)),
        name: `play-${engine}-${Date.now()}`,
        onStarted: start,
      })
      if (!phrase.playback) throw new Error('the recorder never started; nothing was played')
      await phrase.playback.done
      return { ...played, recording }
    } finally {
      if (phrase.playback) {
        phrase.playback.cancel(new Error('playNotes ended'))
        this.#phrases.delete(phrase.playback)
      }
      this.releaseSource(source)
    }
  }

  /** `notes`: what the key sounds (default: the key itself) — phrases and scheduled notes play as written. */
  #noteOn(
    engine: EngineId,
    note: number,
    velocity: number,
    source: string,
    atMs?: number,
    notes: readonly number[] = [note],
  ): number | null {
    assertNote(note, velocity)
    if (!this.#readyPort() || this.#unavailableReason(engine)) return null
    // No slice, no voice (#132): nothing is stolen for it. Steps that skip this meet #send's rule.
    if (notes.every((sounding) => this.#outsideKit(engine, sounding))) return null
    const intents = this.#router.chordOn(engine, source, note, notes, velocity, atMs)
    this.#apply(intents)
    return intents.find((intent) => intent.type !== 'release')?.nodeId ?? null
  }

  /**
   * Turn voice intents into `/s_new` / `/n_set` on the server, and report the
   * voices — even with no intents, since a pedal-held note-off still turns a
   * held voice into a sustained one. Intents without a time go out at once;
   * timed ones go out now as one bundle per time, in intent order.
   *
   * A retune (legato) is a `/n_set freq` on its own node, never the coalesced
   * group path: it is a note, not a knob. A spawn with `glideFrom` sends that
   * note's pitch as the `glideFrom` control, where the voice's glide starts
   * (synthdefs.ts, GLIDE_LAG).
   */
  #apply(
    intents: readonly VoiceIntent[],
    locks?: ReadonlyMap<number, Readonly<Record<string, number>>>,
  ): void {
    const port = this.#readyPort()
    const scheduler = this.#scheduler
    try {
      if (port && scheduler) this.#send(port, scheduler, intents, locks)
    } finally {
      this.#voiceEvents.request()
    }
  }

  /** An immediate voice send: at once, or held back while a CmdPeriod rebuilds the tree (#heldBack). */
  #sendNow(port: RackPort, send: (port: RackPort) => void): void {
    if (this.#heldBack) this.#heldBack.push(send)
    else send(port)
  }

  /**
   * #apply's sends. A bundle that cannot be scheduled (scsynth's queue full,
   * MAX_SCHEDULED_BUNDLES; or a packet over the UDP ceiling — it is encoded
   * whole before anything goes out) is rolled back (#54 review): its spawns
   * are forgotten, as if never played; what it carried for voices already on
   * the server (a release, a steal, a retune) goes out at once rather than
   * never; what it carried for a voice still pending stays unsent (that voice
   * is in scsynth's queue, which is full). The other bundles still go out;
   * then the first error is thrown.
   *
   * `locks` (#128): a step's param locks by the node of each voice it starts.
   * They are that voice's own `/s_new` controls, so nothing is sent before
   * its node exists, and no other voice, the group or an assignment is
   * touched. A locked param the modulation maps wins for that voice alone:
   * its own `/n_map` for it is left out, never a `/n_set` after the map
   * (`/n_set` on a mapped control unmaps it). A kit's slice still comes after
   * a lock on Start, End or Root (#spawnParams): the slice is not a lock's to move.
   */
  #send(
    port: RackPort,
    scheduler: Scheduler,
    intents: readonly VoiceIntent[],
    locks?: ReadonlyMap<number, Readonly<Record<string, number>>>,
  ): void {
    const bundles = new Map<number, { messages: OscMessage[]; intents: VoiceIntent[] }>()
    const message = (
      intent: Exclude<VoiceIntent, { type: 'spawn' }>,
    ): [number, Record<string, number>] =>
      intent.type === 'release'
        ? [intent.nodeId, { gate: intent.gate }]
        : [intent.nodeId, this.#retuneParams(intent.engine as EngineId, intent.note)]
    for (const intent of intents) {
      if (intent.type !== 'spawn') {
        // A slice voice keeps its slice and its speed: a legato retune never repitches one (#132).
        if (intent.type === 'retune' && this.#isKit(intent.engine as EngineId)) continue
        const [nodeId, params] = message(intent)
        if (intent.at === undefined) this.#sendNow(port, (to) => to.nSet(nodeId, params))
        else queue(bundles, intent.at, intent, nSetMessage(nodeId, params))
        continue
      }
      const engine = intent.engine as EngineId
      // A note outside the kit plays nothing (#132): its voice is forgotten, as if never played.
      if (this.#outsideKit(engine, intent.note)) {
        this.#router.abandon(intent.nodeId)
        continue
      }
      const def = synthDefFor(getEngine(engine), this.#params[engine], intent.note)
      const group = engineGroupId(engine)
      const locked = locks?.get(intent.nodeId)
      const params = this.#spawnParams(
        engine,
        intent.note,
        intent.velocity,
        intent.glideFrom,
        locked,
      )
      // A mapped param reads its assignment's bus: the /n_maps ride in the voice's own bundle (#92).
      // Never a slice voice's own controls (#132): its slice is not the knobs' to move.
      // Nor a param this voice's step locks (#128): the lock is its value, for this voice only.
      const kit = this.#isKit(engine)
      const maps = this.#modulation
        .voiceMaps(engine)
        .filter(
          (m) =>
            !(kit && SLICE_CONTROLS.has(m.param)) && !(locked && Object.hasOwn(locked, m.param)),
        )
        .map((m) => nMapMessage(intent.nodeId, m.param, m.bus))
      if (intent.at === undefined) {
        const nodeId = intent.nodeId
        this.#sendNow(port, (to) => {
          if (maps.length === 0) to.sNew(def, nodeId, ADD_TO_TAIL, group, params)
          else to.sendBundle(1n, [sNewMessage(def, nodeId, ADD_TO_TAIL, group, params), ...maps])
        })
        this.#samples.voiceSpawned(engine, intent.nodeId)
      } else {
        queue(
          bundles,
          intent.at,
          intent,
          sNewMessage(def, intent.nodeId, ADD_TO_TAIL, group, params),
          ...maps,
        )
      }
    }
    let failure: unknown = null
    for (const [at, bundle] of bundles) {
      try {
        scheduler.at(at, bundle.messages)
      } catch (err) {
        failure ??= err
        for (const intent of bundle.intents) {
          if (intent.type === 'spawn') this.#router.abandon(intent.nodeId)
          else if (this.#router.started(intent.nodeId)) {
            const [nodeId, params] = message(intent)
            this.#sendNow(port, (to) => to.nSet(nodeId, params))
          }
        }
        continue
      }
      for (const intent of bundle.intents) {
        if (intent.type === 'spawn')
          this.#samples.voiceSpawned(intent.engine as EngineId, intent.nodeId)
      }
    }
    if (failure !== null) throw failure
  }

  /**
   * A new voice's controls: the engine's current params, its voice controls,
   * its step's param locks over those (#128; never a reserved control),
   * pitch, amp, glide (from `glideFrom`'s pitch; 0 = from its own), the wheels,
   * a kit's slice for the note over all of those (#132, #sliceControls), and —
   * last, so nothing above can override it — `out`, the engine's private bus
   * (#87). `out` is set only here: a retune never moves a voice's bus.
   */
  #spawnParams(
    engine: EngineId,
    note: number,
    velocity: number,
    glideFrom?: number,
    locks?: Readonly<Record<string, number>>,
  ): Record<string, number> {
    return {
      ...this.#params[engine],
      ...this.#voiceControls.get(engine),
      ...this.#samples.controls(engine),
      ...locks,
      freq: midiToFreq(note),
      amp: velocityToAmp(velocity),
      glide: this.#store.performance(engine).glide,
      glideFrom: glideFrom === undefined ? 0 : midiToFreq(glideFrom),
      // The wheels are the active engine's (#126): a track on another engine starts unbent.
      bend: engine === this.#active ? this.#voiceBend(engine, note) : 0,
      mod: engine === this.#active ? this.#mod : 0,
      ...this.#sliceControls(engine, note),
      out: this.#engineBus(engine),
    }
  }

  /** A legato retune's controls: the new pitch, and under the stepped wheel (#170) its own bend. */
  #retuneParams(engine: EngineId, note: number): Record<string, number> {
    const freq = midiToFreq(note)
    return this.#steppingScale(engine) ? { freq, bend: this.#voiceBend(engine, note) } : { freq }
  }

  /**
   * The bus `owner`'s insert chain processes in place (#190): an engine's
   * private bus, a return's own bus (so the chain runs on what the strips
   * sent, before the return), or the mix itself (bus 0) for the master's.
   */
  #chainBus(owner: InsertOwner): number {
    if (!isBusChain(owner)) return this.#engineBus(owner)
    if (owner === 'master') {
      // An insert reads and writes two channels. On a mono output bus 1 is not
      // the mix (it is sclang's first private bus): the master has no chain there.
      if (this.#returnBuses.length > 0 && this.#mixChannels < 2) {
        throw new Error("the master's inserts need a stereo output")
      }
      return 0
    }
    const bus = this.#returnBuses[RETURN_OF_CHAIN[owner]]
    if (bus === undefined) throw new Error(`no ${owner} return bus on this scsynth`)
    return bus
  }

  /** Engine's private bus on this generation's scsynth. */
  #engineBus(engine: EngineId): number {
    const bus = this.#engineBuses[ENGINE_IDS.indexOf(engine)]
    if (bus === undefined) throw new Error(`no engine bus for ${engine} on this scsynth`)
    return bus
  }

  /** `/n_set` the engine group (coalesced to ≤ 60 Hz) — every voice in it retunes. */
  #retune(engine: EngineId, params: Record<string, number>): void {
    if (!this.#live || Object.keys(params).length === 0) return
    let coalescer = this.#coalescers.get(engine)
    if (!coalescer) {
      const group = engineGroupId(engine)
      // A mapped param is never /n_set on the group: that would unmap every voice (#92).
      // Nor, on a kit, what a voice has from its slice (#132): the knob would move every slice.
      coalescer = new ParamCoalescer((merged) => {
        const mapped = this.#modulation.mappedParams(engine)
        // Nor a smooth bend still in the window once the stepped wheel took over (#170).
        const stepped = this.#steppingScale(engine) !== null
        const kit = this.#isKit(engine)
        const rest = Object.fromEntries(
          Object.entries(merged).filter(
            ([id]) =>
              !mapped.has(id) && !(stepped && id === 'bend') && !(kit && SLICE_CONTROLS.has(id)),
          ),
        )
        if (Object.keys(rest).length > 0) this.#readyPort()?.nSet(group, rest)
      })
      this.#coalescers.set(engine, coalescer)
    }
    coalescer.set(params)
  }

  #readyPort(): RackPort | null {
    const port = this.#port
    return port && this.#live && port.state === 'ready' ? port : null
  }

  #onState = (state: SessionState): void => {
    if (state === 'ready') {
      if (!this.#live) this.#startGeneration()
    } else if (this.#live) {
      this.#endGeneration()
    }
  }

  #onNodeEnd = (nodeId: number): void => {
    this.#samples.nodeEnded(nodeId)
    if (this.#router.nodeEnded(nodeId) !== null) this.#voiceEvents.request()
  }

  #onNodeGo = (nodeId: number): void => {
    this.#samples.nodeStarted(nodeId)
    if (this.#router.nodeStarted(nodeId) !== null) {
      this.#voiceEvents.request()
      return
    }
    // A voice the last tree rebuild dropped started after all: end it (VoiceManager.reclaim).
    const reclaimed = this.#router.reclaim(nodeId)
    if (reclaimed.length > 0) this.#apply(reclaimed)
  }

  /** A CmdPeriod began: the voices scheduled so far are the ones its `/clearSched` drops (#54 review). */
  #onCmdPeriod = (): void => {
    this.#tapRecorder(() => this.#recorder.releaseAll())
    // CmdPeriod frees our insert, return and modulation nodes; the rebuilt tree gets them again (#onMaster).
    for (const nodes of this.#treeNodes) nodes.treeGone()
    // Live voice sends wait for the rebuilt tree (#heldBack); a second CmdPeriod keeps the queue.
    this.#heldBack ??= []
    // Panic stops the arp (47.4) and the sequencer (#127), sending nothing: CmdPeriod frees every node.
    const arpHeld = this.#arp.holding
    this.#arp.clear({ release: false })
    const wasPlaying = this.#sequencer.playing
    this.#sequencer.stop({ release: false })
    this.#metronome.stop()
    this.#router.cmdPeriod()
    // Every effect node so far has an id below this one: after the rebuild, one still alive is
    // a stray (#freeStrays). Taken last: an allocator with no id left must not keep the arp running.
    if (this.#live && this.#port) {
      try {
        this.#strayBefore = this.#port.effectNodeIds.alloc()
      } catch {
        // No id left: keep the last bound (older nodes are still strays), or none.
      }
    }
    if (arpHeld) console.error('[usyn] CmdPeriod: cleared the arp')
    if (wasPlaying) console.error('[usyn] CmdPeriod: stopped the sequencer')
  }

  /**
   * The node tree was (re)built: at boot, and after every CmdPeriod — Panic
   * (the app's button, `sc_stop`) and any `CmdPeriod.run` an eval sends. CmdPeriod
   * freed every voice, so the pedals come up with nothing to release: a pedal
   * left down would sustain every note after the Panic (#33 review, M1). Its
   * `/clearSched` dropped every scheduled `/s_new` queued when it began, so
   * those voices that never started are forgotten (no `/n_go` or `/n_end` will
   * come for them) — but not one scheduled after it began (`cmdPeriod`), which
   * still plays; the started ones leave on their `/n_end` as before (#54).
   */
  #onMaster = (nodeId: number): void => {
    // The tree is new: its strip nodes start silent until they hear from us.
    this.#sendStrips()
    // A new master is a rebuilt tree: our inserts aren't on it. The boot's own
    // master event names the tree the generation already spawned them on.
    if (this.#live && nodeId !== this.#insertTree) {
      this.#insertTree = nodeId
      this.#spawnTreeNodes()
      void this.#freeStrays()
    }
    // The tree is on the server: the live voice sends held back since the CmdPeriod go out now.
    const heldBack = this.#heldBack
    this.#heldBack = null
    const port = this.#readyPort()
    if (heldBack && port) for (const send of heldBack) send(port)
    if (this.#router.dropUnstarted()) {
      this.#voiceEvents.request()
      const dropped = this.#router.droppedCount
      console.error(
        `[usyn] CmdPeriod: dropped ${dropped} unstarted voice${dropped === 1 ? '' : 's'}`,
      )
    }
    // Sostenuto and soft too (#169): none may outlive the Panic.
    if (!this.#router.pedalsDown) return
    this.#router.liftPedals()
    this.#stateEvents.request()
  }

  /**
   * After a CmdPeriod's rebuild: free any insert, return or modulation node
   * from before the CmdPeriod that is still on the tree (#97). An `/s_new`
   * the rack sent in the instant before it heard of the CmdPeriod can reach
   * scsynth after sclang rebuilt the tree: it lands on the new tree, the rack
   * has forgotten it, and `spawnAll` builds its slot again — two inserts in
   * one slot until the next CmdPeriod. Effect node ids only grow, so every
   * id below the one taken when the CmdPeriod began belongs to a node that
   * should be gone; scsynth's own tree says which aren't. The query goes out
   * on the socket the stray `/s_new` used, after it, so its reply sees it.
   * Known limit: a query that times out (scsynth stalled for seconds) is not
   * asked again, so a stray from that CmdPeriod stays until the next one.
   */
  async #freeStrays(): Promise<void> {
    const port = this.#port
    // Kept for the next rebuild too: with two CmdPeriods in a row, each rebuilt tree is
    // checked against the latest bound (every id below it was freed by one of them).
    const before = this.#strayBefore
    if (!port || before === null) return
    const generation = this.#generation
    try {
      for (const group of [MODULATION_GROUP, STRIPS_GROUP, RETURNS_GROUP, MASTER_INSERTS_GROUP]) {
        const synths = await port.synthsIn(group)
        if (this.#port !== port || !this.#live || generation !== this.#generation) return
        for (const { node, def } of synths) {
          if (node < port.effectNodeIds.start || node >= before) continue
          console.error(`[usyn] CmdPeriod: freed a stray ${def} (node ${node}) on the rebuilt tree`)
          port.nFree(node)
        }
      }
    } catch (err) {
      console.error(
        `[usyn] CmdPeriod: could not check the rebuilt tree for stray effect nodes: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /**
   * The inserts, the returns and the modulation onto a tree with none of them.
   * One that can't be built (an id or a bus short, a send that throws) is
   * logged and left out: the others, and the rest of the rebuild, go on.
   */
  #spawnTreeNodes(): void {
    for (const nodes of this.#treeNodes) {
      try {
        nodes.spawnAll()
      } catch (err) {
        console.error(
          `[usyn] could not rebuild the ${nodes.constructor.name} on the new tree: ${errorText(err)}`,
        )
      }
    }
  }

  #startGeneration(): void {
    const port = this.#port
    if (!port) return
    this.#live = true
    this.#strayBefore = null
    this.#heldBack = null
    const generation = ++this.#generation
    this.#router.reset()
    // A fresh view, not a reset: an install still running from the old
    // generation keeps its own. The view is of the session's set for this
    // scsynth, so bufnums another rack left occupied (frees unconfirmed) stay taken.
    this.#bufnums = port.bufnums.view()
    this.#engineBuses = port.buses.engineBuses
    this.#returnBuses = port.buses.returnBuses
    this.#mixChannels = port.numOutputChannels ?? 2
    this.#installs = new AbortController()
    this.#voiceControls.clear()
    this.#defFailures = new Map(port.synthDefFailures.map(({ def, error }) => [def, error]))
    this.#installerStatus = new Map(
      this.#installers.map((installer) => [installer, { kind: 'running' }]),
    )
    this.#sendStrips()
    this.#insertTree = port.masterNodeId
    this.#returns.setTempo(this.#clock.bpm)
    this.#spawnTreeNodes()
    this.#stateEvents.request()
    this.#voiceEvents.request()
    // Installers first: they take their bufnum blocks before any sample load awaits.
    void this.#runInstallers(port, generation, this.#installs.signal)
    this.#samples.startGeneration({ port, bufnums: this.#bufnums, signal: this.#installs.signal })
    void this.#loadInitialSamples(generation)
  }

  /**
   * Each sample engine's sample for a new generation: the one the store
   * remembers, or the default. A remembered sample that no longer loads (moved,
   * deleted, now refused) gives way to the default, which the store then
   * remembers instead — the notice on the loaded sample says what happened.
   */
  async #loadInitialSamples(generation: number): Promise<void> {
    for (const engine of this.#samples.engines) {
      const remembered = this.#store.samplePath(engine)
      const intent = this.#sampleIntent.get(engine) ?? 0
      try {
        await this.#samples.load(engine, remembered)
      } catch (err) {
        if (generation !== this.#generation) return
        // A sample picked while the remembered one was failing has already
        // loaded (or failed on its own): the default must not replace it. If
        // that pick fails too, the engine must end failed, not 'loading' for
        // the whole generation (which would also hold off every reap):
        // failInitial is a no-op once a load has taken.
        if ((this.#sampleIntent.get(engine) ?? 0) !== intent) {
          const reason = errorText(err)
          void this.#samples.idle().then(() => {
            if (generation === this.#generation) this.#samples.failInitial(engine, reason)
          })
          continue
        }
        if (remembered === null) {
          this.#samples.failInitial(engine, errorText(err))
          continue
        }
        const notice = `couldn't load the remembered sample (${errorText(err)}); playing the default`
        try {
          await this.#samples.load(engine, null, notice)
          if (generation === this.#generation) this.#store.setSamplePath(engine, null)
        } catch (fallback) {
          if (generation !== this.#generation) return
          this.#samples.failInitial(engine, errorText(fallback))
        }
      }
    }
  }

  #endGeneration(): void {
    this.#arp.clear({ release: false })
    this.#sequencer.stop({ release: false })
    this.#metronome.stop()
    const wasLive = this.#live
    this.#live = false
    this.#generation += 1
    this.#insertTree = null
    // What waited for the rebuilt tree is for voices this generation forgets: none goes out.
    this.#heldBack = null
    this.#installs.abort()
    this.#router.reset()
    for (const coalescer of this.#coalescers.values()) coalescer.dispose()
    this.#coalescers.clear()
    for (const phrase of this.#phrases) {
      phrase.cancel(new Error('SuperCollider stopped during playNotes'))
    }
    this.#phrases.clear()
    this.#voiceControls.clear()
    this.#installerStatus.clear()
    this.#samples.endGeneration()
    if (wasLive) {
      // A delta can't outlive its scsynth: the window could neither see it end nor end it.
      this.#inserts.dropDelta()
      this.#stateEvents.request()
      this.#voiceEvents.request()
    }
  }

  async #runInstallers(port: RackPort, generation: number, signal: AbortSignal): Promise<void> {
    const bufnums = this.#bufnums
    for (const installer of this.#installers) {
      let status: InstallerStatus | null = null
      let controls: Readonly<Record<string, number>> | undefined
      try {
        controls = await installer.install({ port, bufnums, signal })
      } catch (err) {
        status = { kind: 'failed', error: errorText(err) }
      }
      if (generation !== this.#generation) return
      if (status) {
        this.#installerStatus.set(installer, status)
      } else {
        this.#installerStatus.delete(installer)
        for (const engine of installer.engines) {
          this.#voiceControls.set(engine, { ...this.#voiceControls.get(engine), ...controls })
        }
      }
      this.#stateEvents.request()
    }
  }

  #bumpSampleIntent(engine: EngineId): number {
    const next = (this.#sampleIntent.get(engine) ?? 0) + 1
    this.#sampleIntent.set(engine, next)
    return next
  }

  /** Why `engine` can't sound now (null: it can). A reason that will clear ends in `…` (isPreparing). */
  #unavailableReason(engine: EngineId): string | null {
    if (!this.#live) return 'SuperCollider is not running'
    // Every def a note could pick: the one the params name, and under a note
    // map (the Drum's Kit, #194) each of the engine's, since any key may come.
    const catalog = getEngine(engine)
    const noteMapped = typeof catalog.synthDef !== 'string' && catalog.synthDef.byNote !== undefined
    const defs = noteMapped ? synthDefNames(catalog) : [synthDefFor(catalog, this.#params[engine])]
    for (const def of defs) {
      const failure = this.#defFailures.get(def)
      if (failure !== undefined) return `SynthDef ${def} failed to install: ${failure}`
      if (!this.#installedDefs.has(def)) return `SynthDef ${def} is not installed`
    }
    for (const [installer, status] of this.#installerStatus) {
      if (!installer.engines.includes(engine)) continue
      return status.kind === 'running'
        ? `installing ${installer.name}…`
        : `${installer.name} failed: ${status.error}`
    }
    return this.#samples.unavailableReason(engine)
  }

  #state(): RackState {
    const unavailable: Partial<Record<EngineId, string>> = {}
    for (const engine of ENGINE_IDS) {
      const reason = this.#unavailableReason(engine)
      if (reason) unavailable[engine] = reason
    }
    return {
      activeEngine: this.#active,
      params: Object.fromEntries(
        ENGINE_IDS.map((engine) => [engine, { ...this.#params[engine] }]),
      ) as Record<EngineId, Record<string, number>>,
      bend: this.#bend,
      mod: this.#mod,
      sustain: this.#router.sustained,
      unavailable,
      presets: Object.fromEntries(
        ENGINE_IDS.map((engine) => [engine, this.#store.status(engine)]),
      ) as Record<EngineId, PresetStatus>,
      userPresets: Object.fromEntries(
        ENGINE_IDS.map((engine) => [engine, this.#store.userPresetNames(engine)]),
      ) as Record<EngineId, string[]>,
      samples: this.#samples.samples(),
      storedSamples: Object.fromEntries(
        SAMPLE_ENGINES.map((engine) => {
          const path = this.#store.samplePath(engine)
          return [engine, { path, name: path === null ? DEFAULT_SAMPLE_NAME : basename(path) }]
        }),
      ),
      slices: { [SLICE_ENGINE]: this.#store.slices(SLICE_ENGINE) },
      strips: this.#strips,
      inserts: this.#inserts.all(),
      returns: this.#returns.state(),
      master: this.#masterSection,
      modulation: this.#modulation.state(),
      midiLearn: this.#midiLearn.state(),
      velocityCurve: this.#velocityCurve,
      metronome: this.#metronomeSettings,
      rollBack: ENGINE_IDS.filter((engine) => this.#beforeRoll[engine] !== undefined),
    }
  }

  #voices(): RackVoice[] {
    return ENGINE_IDS.flatMap((engine) =>
      this.#router.voices(engine).map((voice) => ({ engine, ...voice })),
    )
  }
}

const FREE_TIMEOUT_MS = 10_000

/**
 * `/b_free` every block `bufnums` holds on a scsynth still running, each
 * block going back to the allocator once scsynth has freed all of it; one
 * not confirmed stays reserved for that scsynth. Never rejects.
 */
function freeBuffers(port: RackPort, bufnums: BufnumAllocator): void {
  for (const { base, count } of bufnums.blocks()) {
    const frees = Array.from({ length: count }, async (_, k) =>
      port.bufferCommand({ address: '/b_free', args: [base + k] }, FREE_TIMEOUT_MS),
    )
    Promise.all(frees).then(
      () => bufnums.free(base),
      () => {},
    )
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Add `message` (for `intent`) to the bundle at `at`, keeping intent order;
 * `more` ride right behind it (a voice's `/n_map`s, #92) under the one intent.
 */
function queue(
  bundles: Map<number, { messages: OscMessage[]; intents: VoiceIntent[] }>,
  at: number,
  intent: VoiceIntent,
  message: OscMessage,
  ...more: OscMessage[]
): void {
  const bundle = bundles.get(at)
  if (bundle) {
    bundle.messages.push(message, ...more)
    bundle.intents.push(intent)
  } else bundles.set(at, { messages: [message, ...more], intents: [intent] })
}

function assertNote(note: number, velocity: number): void {
  if (!Number.isInteger(note) || note < 0 || note > 127) {
    throw new RangeError(`note ${note} is outside MIDI 0–127`)
  }
  if (!Number.isInteger(velocity) || velocity < 1 || velocity > 127) {
    throw new RangeError(`velocity ${velocity} is outside 1–127`)
  }
}

/**
 * A chord pad's owner key (#164): past MIDI's notes, so a pad never shares a
 * key with a note its source plays, and by degree alone, so the release finds
 * what the press started whatever the octave, scale or voicing is by then.
 */
const PAD_KEY_BASE = 128
const padKey = (degree: number) => PAD_KEY_BASE + degree

function assertPad(degree: number, octave: number, velocity: number): void {
  if (!Number.isInteger(degree) || degree < PAD_DEGREE_MIN || degree > PAD_DEGREE_MAX) {
    throw new RangeError(`pad ${degree} is outside ${PAD_DEGREE_MIN}–${PAD_DEGREE_MAX}`)
  }
  if (!Number.isInteger(octave) || octave < PAD_OCTAVE_MIN || octave > PAD_OCTAVE_MAX) {
    throw new RangeError(`pad octave ${octave} is outside ${PAD_OCTAVE_MIN}–${PAD_OCTAVE_MAX}`)
  }
  assertNote(0, velocity)
}

/** The scale a stepped wheel steps in, or null for the smooth wheel (#170). */
type SteppingScale = ReturnType<typeof steppingScale>

/** A track's source plays its own engine only: one track per engine (74.1, #126). */
function assertSourcePlays(source: string, engine: EngineId): void {
  if (isTrackSource(source) && source !== trackSource(engine)) {
    throw new Error(`source '${source}' is another track's: it can't play engine '${engine}'`)
  }
}

function assertTime(atMs: number): void {
  if (!Number.isFinite(atMs)) throw new RangeError(`note time ${atMs} must be a finite number`)
}

function clampFinite(name: string, value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number`)
  return Math.min(max, Math.max(min, value))
}

/** Each return's chain to its return bus index (#190). */
const RETURN_OF_CHAIN: Readonly<Record<Exclude<BusChainId, 'master'>, number>> = {
  reverb: REVERB_RETURN,
  delay: DELAY_RETURN,
  drive: DRIVE_RETURN,
}

/**
 * Where a chain's last node goes (#190): an engine's right before its strip;
 * a return's at the tail of the returns' insert group (before every return);
 * the master's at the tail of its own group (after the returns, before the master).
 */
function chainAnchor(owner: InsertOwner): ChainAnchor {
  if (!isBusChain(owner)) return { before: stripNodeId(owner) }
  return { tailOf: owner === 'master' ? MASTER_INSERTS_GROUP : RETURN_INSERTS_GROUP }
}

function assertInsertOwner(owner: string): asserts owner is InsertOwner {
  if (!isInsertOwner(owner)) throw new Error(`no insert chain '${owner}'`)
}
