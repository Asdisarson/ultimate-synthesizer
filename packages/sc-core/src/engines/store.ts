import { join } from 'node:path'
import { z } from 'zod'
import { defaultStateDir } from '../session.js'
import { withFileLock } from '../util/file-lock.js'
import {
  type DebouncedJsonWriter,
  fileFingerprint,
  type JsonLoadOutcome,
  jsonFileLockPath,
  mergeJsonFile,
  openJsonFile,
  readJsonFile,
} from '../util/json-file.js'
import {
  ENGINE_IDS,
  ENGINES,
  type EngineDef,
  type EngineId,
  getEngine,
  isEngineId,
  type PresetDef,
  presetParams,
  presetPerformance,
} from './catalog.js'
import { MAX_PRESET_NAME } from './commands.js'
import {
  DEFAULT_EFFECTS,
  type EffectsBlock,
  isDefaultEffects,
  normalizeEffects,
  presetEffects,
  sameEffects,
} from './mix/effects-block.js'
import type { MasterSection } from './mix/master.js'
import { type MetronomeSettings, normalizeMetronome } from './mix/metronome.js'
import type { MidiMapping } from './mix/midi-learn.js'
import {
  type BusInserts,
  isDefaultMixPart,
  isDefaultMixStrip,
  MIX_PARTS,
  type MixBlock,
  type MixPart,
  type MixStrip,
  type MixStrips,
  normalizeBusInserts,
  normalizeMasterSection,
  normalizeMidiMappings,
  normalizeMix,
  normalizeMixStrip,
  normalizeReturns,
  normalizeStoredModulation,
  pedalMappings,
  pedalMappingsIn,
  type StoredModulation,
} from './mix/mix-block.js'
import type { Returns } from './mix/returns.js'
import {
  normalizeVelocityCurve,
  storedVelocityCurve,
  type VelocityCurveSetting,
} from './mix/velocity-curve.js'
import { type Bank, isEmptyBank, parseBank } from './perform/bank.js'
import {
  CLOCK_SOURCES,
  type ClockSettings,
  DEFAULT_CLOCK_SETTINGS,
} from './perform/clock-schema.js'
import { TRANSPOSE_MAX } from './perform/pipeline.js'
import {
  DEFAULT_PERFORMANCE,
  isDefaultPerformance,
  normalizePerformance,
  type PerformanceBlock,
  samePerformance,
} from './perform/schema.js'
import { normalizeBpm } from './perform/tempo.js'
import {
  factoryLookalike,
  factoryPreset,
  looksAlike,
  normalizeParams,
  normalizePresetName,
  type PresetEntry,
  type PresetListing,
  type PresetStatus,
  sameName,
  sameParams,
} from './presets.js'
import {
  SLICE_ENGINE,
  SLICE_NONE,
  type SliceBlock,
  sliceBlockFrom,
  sliceIsKit,
  sliceSame,
} from './slices.js'

/**
 * Engine state and user presets on disk — what makes a sound survive a
 * restart, in sc-core so the app and headless MCP share it.
 *
 * - `state.json` `{version, activeEngine, engines: {id: {params, preset, samplePath?,
 *   performance?, effects?, slices?}}, clock?: {bpm, source}, transpose?, mix?}`: the active
 *   engine and each engine's last settings, the global tempo, clock source and
 *   transpose (#50, 50.5), the mix (#94, mix/mix-block.ts: strips, returns, master,
 *   modulation, midi) and the sequencer's bank (#131, `sequencer?: {patterns, chain}`,
 *   perform/bank.ts: sixteen patterns and the chain; never the live slot, a queued
 *   pattern, the chain's place or the transport). Never the wheels or the pedal — those are performance gestures,
 *   not settings.
 * - `presets.json` `{version, user: {engineId: [{name, params, samplePath?, performance?,
 *   effects?, slices?, updatedAt}], patternSets?: [{name, bank, updatedAt}]}`: the user's
 *   presets, and the named pattern sets (#131: a saved copy of the whole bank, global, not
 *   per engine). Factory presets live in the catalog, never on disk.
 *
 * The performance layer (#50, 50.1), the effects (#94) and the Sampler's slices (#132)
 * are additive: both files stay version 1. A `performance` block (perform/schema.ts), an
 * `effects` block (mix/effects-block.ts: the strip's inserts, sends and the assignments
 * onto the engine), a `slices` block (slices.ts; the sampler's alone) and each part of
 * `mix` are written only where they differ from the defaults, `clock` and `transpose`
 * only once set off theirs, `sequencer` only once the bank holds something; absent = the defaults, so a file from before loads as it was
 * and is not rewritten until something changes.
 *
 * Loading is tolerant of the catalog drifting under a saved file: unknown
 * params are dropped, values clamped into today's ranges, missing
 * params given their defaults, and a stale preset reference forgotten — the
 * file stays where it is. What this build does not understand in state.json (an
 * engine it has no entry for, a top-level block it never writes) is not read
 * but is not lost either: every write puts those keys back as the file holds
 * them at that moment (`foreignState`), so an older build never strips a newer
 * one's. Only a file that is not JSON, not an object at the
 * top, or of another version is set aside (`.corrupt-<ts>`, see json-file.ts),
 * and one that could not be read is never overwritten: the store then keeps
 * changes in memory only (`readOnly`).
 *
 * Saves are debounced and atomic; `flush()` / `dispose()` make the last change
 * durable or reject. Reads and changes are synchronous — the rack calls them
 * on every knob move.
 *
 * More than one store may have the dir open at once — the app, and a
 * headless MCP server per Claude session — so a save never writes this
 * store's snapshot over the file. Each write holds `<file>.lock`, re-reads the
 * file, merges this store's unsaved changes into it, and writes the result
 * (mergeJsonFile):
 *
 * - presets.json: this store's saves and deletes since its last write are
 *   replayed onto the presets on disk, by name (any case). Of two saves of
 *   one name, the newer `updatedAt` wins, whichever lands last. A delete
 *   removes the preset only if it is no newer than the delete, so it never
 *   undoes a later save elsewhere, and a preset this store still lists comes
 *   back only if this store saves it again. A write also takes in what the
 *   others saved; `reloadPresets()` does that without writing. The rack's
 *   `presets` op reloads first, because the sync preset reads (`presets`,
 *   `loadPreset`, `status`) answer from what the store last read.
 *   A presets.json gone missing or bad while the store is open (deleted, or
 *   set aside by this store or another) is no reset: a reload keeps the
 *   presets the store lists, and a write builds on what the store last read
 *   or wrote instead of the empty defaults, so it writes them back. A preset
 *   only another store had written, and this one never read, is then in the
 *   bad file's `.corrupt-<ts>` copy alone.
 *   The pattern sets (#131) are replayed the same way, by name, with the same
 *   rules for the newer save and the delete.
 * - state.json: a write replaces only the engines (and the active engine)
 *   this store changed since its last write, and of the mix only the parts it
 *   changed (the strips engine by engine); everything else stays as the file
 *   has it. Two stores changing the same engine (or the same part): the last
 *   to write holds that engine's whole slot, so its params never mix with the
 *   other's. The sequencer's bank is one more whole part of that kind (#131): a
 *   store that changed it replaces the file's, one that did not keeps it.
 *   A store never takes in another's state: its rack plays its own
 *   sound, from what it loaded at open and has changed since.
 *
 * A holder that may sit idle while another process owns the instrument (the
 * headless MCP between two tool calls, while the user runs the app) asks
 * `changedOnDisk()` before it acts: true once either file is no longer what
 * this store last read or wrote — the cue to dispose it and open a fresh one,
 * so a stale engine slot is never written back over the other owner's.
 */

export const STATE_FILE = 'state.json'
export const PRESETS_FILE = 'presets.json'
/** Matches the `loadSample` command's path limit. */
export const MAX_SAMPLE_PATH = 4096

const EPOCH = new Date(0).toISOString()
/** The mix's parts written and merged whole; the strips go engine by engine. */
type WholeMixPart = Exclude<MixPart, 'strips'>
const WHOLE_MIX_PARTS: readonly WholeMixPart[] = [
  'returns',
  'master',
  'modulation',
  'midi',
  'velocity',
  'inserts',
  'metronome',
]
const DEFAULT_ENGINE: EngineId = ENGINE_IDS[0]

export interface EngineStoreOptions {
  /** Quiet period after the last change before writing. Default 250 ms. */
  readonly debounceMs?: number
  /** Failed background writes, and the first change a read-only file holds. Default: stderr. */
  readonly onError?: (err: Error) => void
  /**
   * A write landed, and neither file's latest background write is still a
   * failure (onError) — after one, the cue that saving works again (#41 review).
   */
  readonly onSaved?: () => void
  /** The clock user presets are stamped with. */
  readonly now?: () => Date
  /**
   * Leave the mappings on CC66/CC67 (#169) in state.json, every write: an
   * opener with no post log (the headless MCP) leaves the notice to the app,
   * which counts them on its own open and cleans them out. Default false.
   */
  readonly keepPedalMappings?: boolean
}

export interface EngineStoreLoadOutcome {
  readonly state: JsonLoadOutcome
  readonly presets: JsonLoadOutcome
}

interface EngineSlot {
  params: Record<string, number>
  preset: string | null
  samplePath: string | null
  performance: PerformanceBlock
  effects: EffectsBlock
  /** The Sampler's slices (#132); SLICE_NONE on every other engine. */
  slices: SliceBlock
}

interface UserPreset {
  readonly name: string
  readonly params: Readonly<Record<string, number>>
  readonly samplePath?: string
  readonly performance: PerformanceBlock
  readonly effects: EffectsBlock
  readonly slices: SliceBlock
  readonly updatedAt: string
}

type UserPresets = Record<EngineId, UserPreset[]>

/** A saved copy of the whole bank (#131), under a name; global, not an engine's. */
export interface PatternSet {
  readonly name: string
  readonly bank: Bank
  readonly updatedAt: string
}

/** What a listing of the sets shows: the name and when it was saved. */
export interface PatternSetEntry {
  readonly name: string
  readonly updatedAt: string
}

/** A change to the pattern sets, kept until a write has merged it into presets.json. */
type SetOp =
  | { readonly kind: 'save'; readonly set: PatternSet }
  | { readonly kind: 'delete'; readonly name: string; readonly at: string }

/** A change to the user presets, kept until a write has merged it into presets.json. */
type PresetOp =
  | { readonly kind: 'save'; readonly engine: EngineId; readonly preset: UserPreset }
  | {
      readonly kind: 'delete'
      readonly engine: EngineId
      readonly name: string
      /** The preset goes only if it was saved no later than this. */
      readonly at: string
    }

const samplePathSchema = z.string().min(1).max(MAX_SAMPLE_PATH)
const looseRecord = z.record(z.string(), z.unknown())

/**
 * The structure each file must have to be read at all; everything inside is
 * checked field by field when it is normalized, so drift never sets a file aside.
 */
const stateFileSchema = z.looseObject({
  version: z.literal(1).optional(),
  activeEngine: z.unknown().optional(),
  engines: z.unknown().optional(),
  clock: z.unknown().optional(),
  transpose: z.unknown().optional(),
  mix: z.unknown().optional(),
  sequencer: z.unknown().optional(),
})
const presetsFileSchema = z.object({
  version: z.literal(1).optional(),
  user: z.unknown().optional(),
  patternSets: z.unknown().optional(),
})
type StateFile = z.infer<typeof stateFileSchema>
type PresetsFile = z.infer<typeof presetsFileSchema>

/** The top-level keys of state.json this build writes itself; any other is a newer build's, kept as it was. */
const KNOWN_STATE_KEYS: ReadonlySet<string> = new Set(Object.keys(stateFileSchema.shape))

const emptyStateFile = (): StateFile => ({ version: 1 })
const emptyPresetsFile = (): PresetsFile => ({ version: 1 })

/** One engine's entry in state.json: each field falls back on its own. */
const storedEngineSchema = z.object({
  params: looseRecord.catch({}),
  preset: z.string().nullable().catch(null),
  samplePath: samplePathSchema.optional().catch(undefined),
  performance: z.unknown().optional(),
  effects: z.unknown().optional(),
  slices: z.unknown().optional(),
})

/** One user preset in presets.json; a preset without a usable name is dropped. */
const storedPresetSchema = z.object({
  name: z.string(),
  params: looseRecord.catch({}),
  samplePath: samplePathSchema.optional().catch(undefined),
  performance: z.unknown().optional(),
  effects: z.unknown().optional(),
  slices: z.unknown().optional(),
  updatedAt: z.iso.datetime().catch(EPOCH),
})

/** One pattern set in presets.json; the bank is read by parseBank. */
const storedSetSchema = z.object({
  name: z.string(),
  bank: z.unknown(),
  updatedAt: z.iso.datetime().catch(EPOCH),
})

export class EngineStore {
  /** Where the files live; null for an in-memory store. */
  readonly dir: string | null
  readonly loadOutcome: EngineStoreLoadOutcome
  /**
   * The MIDI mappings the load dropped on CC66 or CC67 (#169), pedals now: the
   * owner posts one notice for them (`pedalMappingNotice`). The load writes the
   * mappings back without them, so the next open finds none.
   */
  readonly droppedPedalMappings: number
  readonly #stateWriter: DebouncedJsonWriter | null
  readonly #presetsWriter: DebouncedJsonWriter | null
  readonly #now: () => Date
  #active: EngineId
  readonly #slots: Record<EngineId, EngineSlot>
  /** presets.json's user presets as this store last read or wrote them (on-disk stores only). */
  #base: UserPresets
  /** The user presets as this store sees them: #base plus #presetOps. */
  #user: UserPresets
  /** Preset changes not yet merged into presets.json, in order (on-disk stores only). */
  #presetOps: PresetOp[] = []
  /** presets.json's pattern sets as last read or written (#131), and as this store sees them: plus #setOps. */
  #setsBase: readonly PatternSet[]
  #sets: readonly PatternSet[]
  #setOps: SetOp[] = []
  /** Change counter: what a state write took in is cleared only if nothing changed it since. */
  #changes = 0
  /** Engines changed since the last state write, each with its latest change. */
  readonly #changedEngines = new Map<EngineId, number>()
  /** The latest change of the active engine since the last state write; 0 = none. */
  #activeChange = 0
  /** The global clock settings and transpose (50.5), each with its latest unwritten change (0 = none). */
  #clock: ClockSettings
  #clockChange = 0
  #transpose: number
  #transposeChange = 0
  /**
   * The mix (#94): each whole part with its latest unwritten change (0 =
   * none), and the strips per engine (a strip is one engine's, like its slot).
   */
  #mix: MixBlock
  readonly #mixChanges: Record<WholeMixPart, number> = {
    returns: 0,
    master: 0,
    modulation: 0,
    midi: 0,
    velocity: 0,
    inserts: 0,
    metronome: 0,
  }
  readonly #stripChanges = new Map<EngineId, number>()
  /** The sequencer's bank (#131) and its latest unwritten change (0 = none). */
  #sequencer: Bank
  #sequencerChange = 0
  #disposing: Promise<void> | null = null
  /** Each file's fingerprint (fileFingerprint) as this store last read or wrote it. */
  readonly #seen = { state: 'missing', presets: 'missing' }
  /**
   * A state write found state.json changed by another store and merged over
   * it: this store still plays its old view of the engines that other changed.
   */
  #stateForeign = false
  readonly #keepPedalMappings: boolean

  private constructor(init: {
    dir: string | null
    loadOutcome: EngineStoreLoadOutcome
    stateWriter: DebouncedJsonWriter | null
    presetsWriter: DebouncedJsonWriter | null
    now: () => Date
    state: StateFile
    presets: PresetsFile
    keepPedalMappings: boolean
  }) {
    this.dir = init.dir
    this.loadOutcome = init.loadOutcome
    this.#stateWriter = init.stateWriter
    this.#presetsWriter = init.presetsWriter
    this.#now = init.now
    this.#keepPedalMappings = init.keepPedalMappings
    const { presets, renames } = normalizeUserPresets(init.presets.user)
    this.#base = presets
    this.#user = this.#base
    this.#setsBase = normalizePatternSets(init.presets.patternSets)
    this.#sets = this.#setsBase
    this.#sequencer = parseBank(init.state.sequencer)
    this.#active = isEngineId(init.state.activeEngine) ? init.state.activeEngine : DEFAULT_ENGINE
    this.#clock = normalizeClock(init.state.clock)
    this.#transpose = normalizeTranspose(init.state.transpose)
    this.#mix = normalizeMix(init.state.mix)
    this.droppedPedalMappings = pedalMappingsIn(init.state.mix)
    // Presets that could not be read are no proof a reference is stale (#41):
    // a slot keeps naming its user preset, and the next state write keeps it.
    // Nor are presets in a bad file the load set aside: they are in its copy.
    this.#slots = normalizeSlots(init.state.engines, this.#user, renames, {
      presetsUnread:
        (init.presetsWriter?.readOnly ?? false) ||
        init.loadOutcome.presets.status === 'quarantined',
    })
    // The mappings it dropped leave the file too, so the notice is said once, not at every open.
    // (Debounced: the write runs after `open` holds the store. A read-only store has said why already.)
    // The midi part stays unchanged: the write takes the file's, cleaned, so a mapping
    // another store saves meanwhile is kept.
    if (
      this.droppedPedalMappings > 0 &&
      !init.keepPedalMappings &&
      !(init.stateWriter?.readOnly ?? false)
    ) {
      this.#stateWriter?.save(null)
    }
  }

  /** Load (or start) the store in `dir`, default the support dir shared by app and MCP. */
  static async open(
    dir: string = defaultStateDir(),
    opts: EngineStoreOptions = {},
  ): Promise<EngineStore> {
    // Each writer merges into its file when it writes, from the store built below.
    let store: EngineStore | null = null
    const writeWith =
      (write: (self: EngineStore, path: string) => Promise<void>) =>
      (path: string): Promise<void> => {
        if (!store) return Promise.reject(new Error('the engine store is not open yet'))
        return write(store, path)
      }
    const presetsPath = join(dir, PRESETS_FILE)
    const statePath = join(dir, STATE_FILE)
    // Which files' last background write failed: saving works again once none has.
    const failing = new Set<string>()
    const writerOpts = (path: string) => ({
      debounceMs: opts.debounceMs,
      onError: (err: Error) => {
        failing.add(path)
        if (opts.onError) opts.onError(err)
        else console.error(`[usyn] could not save ${path}: ${err.message}`)
      },
      onSaved: () => {
        failing.delete(path)
        if (failing.size === 0) opts.onSaved?.()
      },
    })
    // Taken before the reads: a write landing in between reads as a change
    // later (a needless reopen), never as none.
    const seen = {
      presets: await fileFingerprint(presetsPath),
      state: await fileFingerprint(statePath),
    }
    const presets = await openJsonFile(presetsPath, presetsFileSchema, emptyPresetsFile, {
      ...writerOpts(presetsPath),
      write: writeWith((self, path) => self.#writePresets(path)),
    })
    const state = await openJsonFile(statePath, stateFileSchema, emptyStateFile, {
      ...writerOpts(statePath),
      write: writeWith((self, path) => self.#writeState(path)),
    })
    // A file the load set aside is gone from the path now.
    if (presets.outcome.status === 'quarantined') seen.presets = await fileFingerprint(presetsPath)
    if (state.outcome.status === 'quarantined') seen.state = await fileFingerprint(statePath)
    store = new EngineStore({
      dir,
      loadOutcome: { state: state.outcome, presets: presets.outcome },
      stateWriter: state.writer,
      presetsWriter: presets.writer,
      now: opts.now ?? (() => new Date()),
      state: state.value,
      presets: presets.value,
      keepPedalMappings: opts.keepPedalMappings ?? false,
    })
    store.#seen.presets = seen.presets
    store.#seen.state = seen.state
    return store
  }

  /** A store that starts from the defaults and never touches the disk (tests, scratch racks). */
  static inMemory(opts: Pick<EngineStoreOptions, 'now'> = {}): EngineStore {
    return new EngineStore({
      dir: null,
      loadOutcome: { state: { status: 'missing' }, presets: { status: 'missing' } },
      stateWriter: null,
      presetsWriter: null,
      now: opts.now ?? (() => new Date()),
      state: emptyStateFile(),
      presets: emptyPresetsFile(),
      keepPedalMappings: false,
    })
  }

  /** True when a file the load could not read is held unwritten (see json-file.ts). */
  get readOnly(): boolean {
    return (this.#stateWriter?.readOnly ?? false) || (this.#presetsWriter?.readOnly ?? false)
  }

  get activeEngine(): EngineId {
    return this.#active
  }

  /** The engine's full param set (a copy). */
  params(engine: EngineId): Record<string, number> {
    return { ...this.#slot(engine).params }
  }

  /** The sample a sample engine plays; null = the default one (and for other engines). */
  samplePath(engine: EngineId): string | null {
    return this.#slot(engine).samplePath
  }

  /** The engine's performance block (50.2): its voice mode, glide, scale, chord and arp. */
  performance(engine: EngineId): PerformanceBlock {
    return this.#slot(engine).performance
  }

  /** Replace the engine's performance block (normalized as a load would). */
  setPerformance(engine: EngineId, block: PerformanceBlock): void {
    this.#assertOpen()
    this.#slot(engine).performance = normalizePerformance(block)
    this.#saveState(engine)
  }

  /** The global tempo and clock source (50.5). */
  clock(): ClockSettings {
    return this.#clock
  }

  setClock(settings: ClockSettings): void {
    this.#assertOpen()
    this.#clock = normalizeClock(settings)
    this.#clockChange = ++this.#changes
    this.#stateWriter?.save(null)
  }

  /** The global transpose in semitones (48.6, 50.5). */
  get transpose(): number {
    return this.#transpose
  }

  setTranspose(semitones: number): void {
    this.#assertOpen()
    this.#transpose = normalizeTranspose(semitones)
    this.#transposeChange = ++this.#changes
    this.#stateWriter?.save(null)
  }

  /** The engine's effects block (#94): its strip's inserts, sends and assignments. */
  effects(engine: EngineId): EffectsBlock {
    return this.#slot(engine).effects
  }

  /** Replace the engine's effects block, normalized as a load would (the rack's holders see it). */
  setEffects(engine: EngineId, block: EffectsBlock): void {
    this.#assertOpen()
    this.#slot(engine).effects = normalizeEffects(getEngine(engine), block)
    this.#saveState(engine)
  }

  /** The Sampler's slices (#132, slices.ts); none for every other engine. */
  slices(engine: EngineId): SliceBlock {
    return this.#slot(engine).slices
  }

  /** Replace the Sampler's slices, normalized as a load would (SLICE_NONE: none). Only the sampler has them. */
  setSlices(engine: EngineId, block: SliceBlock): void {
    this.#assertOpen()
    if (!hasSlices(getEngine(engine))) throw new Error(`engine '${engine}' has no slices`)
    this.#slot(engine).slices = sliceBlockFrom(block)
    this.#saveState(engine)
  }

  /**
   * The mix (#94): the strips' level, pan, mute and solo, the returns, the
   * master section, the modulation and the MIDI mappings.
   */
  mix(): MixBlock {
    return this.#mix
  }

  /** Replace `engine`'s strip: level, pan, mute and solo (its sends are its preset's). */
  setMixStrip(engine: EngineId, strip: MixStrip): void {
    this.#assertOpen()
    getEngine(engine)
    this.#mix = {
      ...this.#mix,
      strips: { ...this.#mix.strips, [engine]: normalizeMixStrip(strip) },
    }
    this.#stripChanges.set(engine, ++this.#changes)
    this.#stateWriter?.save(null)
  }

  /** The returns' and the master's insert chains (#190). */
  setBusInserts(inserts: BusInserts): void {
    this.#setMixPart('inserts', normalizeBusInserts(inserts))
  }

  setReturns(returns: Returns): void {
    this.#setMixPart('returns', normalizeReturns(returns))
  }

  setMasterSection(section: MasterSection): void {
    this.#setMixPart('master', normalizeMasterSection(section))
  }

  /**
   * The modulators, the macro knobs and the assignments onto a strip's level or
   * pan (the preset's assignments go in its effects block).
   */
  setModulation(modulation: StoredModulation): void {
    this.#setMixPart('modulation', normalizeStoredModulation(modulation))
  }

  setMidiMappings(mappings: readonly MidiMapping[]): void {
    this.#setMixPart('midi', normalizeMidiMappings(mappings))
  }

  /** The velocity curve MIDI notes play through (#168): the hardware setup's, beside the mappings. */
  setVelocityCurve(setting: VelocityCurveSetting): void {
    this.#setMixPart('velocity', normalizeVelocityCurve(setting))
  }

  /** The metronome's on/off and level (#133): the hardware setup's, a mix part of its own. */
  setMetronome(setting: MetronomeSettings): void {
    this.#setMixPart('metronome', normalizeMetronome(setting))
  }

  #setMixPart<P extends WholeMixPart>(part: P, value: MixBlock[P]): void {
    this.#assertOpen()
    this.#mix = { ...this.#mix, [part]: value }
    this.#mixChanges[part] = ++this.#changes
    this.#stateWriter?.save(null)
  }

  /**
   * The sequencer's bank (#131): the sixteen patterns and the chain, one global
   * block beside the mix. The live slot is never stored: a restart begins on
   * pattern 1.
   */
  sequencer(): Bank {
    return this.#sequencer
  }

  /**
   * Replace the bank. The sequencer has checked it whole (its setters do), so
   * this takes it as it is: a recorded note is one call, never a re-read of
   * sixteen patterns. Written with the next debounced save, like every part.
   */
  setSequencer(bank: Bank): void {
    this.#assertOpen()
    this.#sequencer = bank
    this.#sequencerChange = ++this.#changes
    this.#stateWriter?.save(null)
  }

  setActiveEngine(engine: EngineId): void {
    this.#assertOpen()
    getEngine(engine)
    this.#active = engine
    this.#activeChange = ++this.#changes
    this.#stateWriter?.save(null)
  }

  /** Merge `params` into the engine's set — unknown ids dropped, values clamped. */
  setParams(engine: EngineId, params: Readonly<Record<string, unknown>>): void {
    this.#assertOpen()
    const slot = this.#slot(engine)
    slot.params = normalizeParams(getEngine(engine), { ...slot.params, ...params })
    this.#saveState(engine)
  }

  /** Remember the sample a sample engine plays (null = the default sample). Loading it is the caller's job. */
  setSamplePath(engine: EngineId, path: string | null): void {
    this.#assertOpen()
    const def = getEngine(engine)
    if (!playsSamples(def)) throw new Error(`engine '${engine}' does not play samples`)
    this.#slot(engine).samplePath = path === null ? null : samplePathSchema.parse(path)
    this.#saveState(engine)
  }

  status(engine: EngineId): PresetStatus {
    const def = getEngine(engine)
    const slot = this.#slot(engine)
    const entry = slot.preset === null ? undefined : this.#find(def, slot.preset)
    if (!entry) return { name: null, factory: false, dirty: false }
    const sampleMoved = entry.samplePath !== undefined && entry.samplePath !== slot.samplePath
    return {
      name: entry.name,
      factory: entry.factory,
      dirty:
        sampleMoved ||
        !sameParams(def, slot.params, entry.params) ||
        !samePerformance(slot.performance, entry.performance) ||
        !sameEffects(slot.effects, entry.effects) ||
        !sliceSame(slot.slices, entry.slices ?? SLICE_NONE),
    }
  }

  /** The engine's presets as this store last read them (see `reloadPresets`). */
  presets(engine: EngineId): PresetListing {
    const def = getEngine(engine)
    return {
      engine,
      factory: def.presets.map((preset) => factoryEntry(def, preset)),
      user: this.#user[engine].map(userEntry),
      current: this.status(engine),
    }
  }

  /** The engine's user preset names, in the order first saved — `presets(engine).user`'s names, without building the listing. */
  userPresetNames(engine: EngineId): string[] {
    getEngine(engine)
    return this.#user[engine].map((preset) => preset.name)
  }

  /**
   * Re-read presets.json to take in what other stores saved or deleted since
   * this one last read or wrote it, keeping this store's unsaved changes on
   * top. Resolves with what the read found. Only a file it read replaces the
   * presets: a missing or bad one (set aside now, or left where it is) and one
   * it could not read leave them as they were, and the next write puts them
   * back. Null, with nothing read, for an in-memory store or read-only presets.
   * `timeoutMs` bounds the wait for the file's lock (file-lock.ts; 0 = one
   * try), and the reload rejects when it runs out.
   */
  async reloadPresets(opts: { readonly timeoutMs?: number } = {}): Promise<JsonLoadOutcome | null> {
    const writer = this.#presetsWriter
    if (!writer || writer.readOnly) return null
    // Under the merge lock, so a read never lands between a write and its commit.
    return withFileLock(
      jsonFileLockPath(writer.path),
      async () => {
        const { value, outcome } = await readJsonFile(
          writer.path,
          presetsFileSchema,
          emptyPresetsFile,
        )
        if (outcome.status === 'loaded') {
          this.#base = normalizeUserPresets(value.user).presets
          this.#user = applyPresetOps(this.#base, this.#presetOps)
          this.#setsBase = normalizePatternSets(value.patternSets)
          this.#sets = applySetOps(this.#setsBase, this.#setOps)
        }
        // Still under the lock: what is there now is what this read found (or
        // nothing, once a bad file is set aside — the store keeps its presets).
        this.#seen.presets = await fileFingerprint(writer.path)
        return outcome
      },
      opts,
    )
  }

  /**
   * True once state.json or presets.json is no longer what this store last
   * read or wrote: another process (the app, another MCP) wrote it, or it was
   * replaced or deleted by hand. Also true after a state write merged over
   * another's changes, which this store never takes in. A holder that sees
   * true disposes this store (its unsaved changes merge in) and opens a fresh
   * one. Each file is checked under its lock, so this store's own write in
   * flight never reads as a change. Always false in memory.
   */
  async changedOnDisk(): Promise<boolean> {
    const files = [
      [this.#stateWriter, 'state'],
      [this.#presetsWriter, 'presets'],
    ] as const
    for (const [writer, file] of files) {
      if (!writer) continue
      const path = writer.path
      const differs = async () => (await fileFingerprint(path)) !== this.#seen[file]
      // One try at the lock (#41 review): this runs before every MCP command,
      // so it never waits out another process's holder (up to ~12 s a file) —
      // a lock it can't have at once gets its answer unlocked. This store's
      // own write in flight still goes first: the lock's queue in this process.
      const changed = await withFileLock(jsonFileLockPath(path), differs, {
        timeoutMs: 0,
      }).catch(differs)
      if (changed || this.#stateForeign) return true
    }
    return this.#stateForeign
  }

  /**
   * Make `name` (any case) the engine's current preset: its full param set
   * replaces the engine's (no merge), its blocks too (the Sampler's slices
   * among them: a preset without slices leaves none), and a user preset that
   * carries a sample brings it back. Throws if the engine has no such preset.
   */
  loadPreset(engine: EngineId, name: string): PresetEntry {
    this.#assertOpen()
    const def = getEngine(engine)
    const entry = this.#find(def, name.trim())
    if (!entry) throw new Error(`engine '${engine}' has no preset '${name.trim()}'`)
    const slot = this.#slot(engine)
    slot.params = { ...entry.params }
    slot.performance = entry.performance
    slot.effects = entry.effects
    slot.slices = entry.slices ?? SLICE_NONE
    if (entry.samplePath !== undefined) slot.samplePath = entry.samplePath
    slot.preset = entry.name
    this.#saveState(engine)
    return entry
  }

  /**
   * Init: every param of the engine back to its default, its performance and
   * effects blocks too, and no current preset — the engine's zero point, which
   * the store holds no preset for. One change, so no reader ever sees the
   * defaults still named after the preset loaded before (which a later Save
   * would then overwrite). A sample engine keeps its sample: Init resets the
   * knobs, not what is loaded. The Sampler's slices go (#132): it plays that
   * sample whole again.
   */
  loadInit(engine: EngineId): void {
    this.#assertOpen()
    const slot = this.#slot(engine)
    slot.params = normalizeParams(getEngine(engine), {})
    slot.performance = DEFAULT_PERFORMANCE
    slot.effects = DEFAULT_EFFECTS
    slot.slices = SLICE_NONE
    slot.preset = null
    this.#saveState(engine)
  }

  /**
   * Save the engine's current params (and, on a sample engine, its sample) as
   * user preset `name`, overwriting a user preset of that name in any case,
   * and make it current. Factory names are reserved.
   */
  savePreset(engine: EngineId, name: string): PresetEntry {
    this.#assertOpen()
    const def = getEngine(engine)
    const clean = normalizePresetName(name)
    const factory = factoryLookalike(def, clean)
    if (factory) {
      throw new Error(
        sameName(factory.name, clean)
          ? `'${clean}' is a factory preset of ${engine}, and factory presets are read-only — save under another name`
          : `'${clean}' looks like ${engine}'s factory preset '${factory.name}' — save under another name`,
      )
    }
    const replaced = this.#user[engine].find((candidate) => sameName(candidate.name, clean))
    // A new name that looks like another user preset would pass for it in the
    // list (#41 review). Saving over a preset adds no name, so it is never
    // refused — not even beside a lookalike stored before this rule.
    const lookalike = replaced
      ? undefined
      : this.#user[engine].find((other) => looksAlike(other.name, clean))
    if (lookalike) {
      throw new Error(
        `'${clean}' looks like your preset '${lookalike.name}' — save over it under that name, or pick another`,
      )
    }
    this.#assertPresetsWritable()
    const slot = this.#slot(engine)
    const preset: UserPreset = {
      name: clean,
      params: { ...slot.params },
      ...(playsSamples(def) && slot.samplePath !== null ? { samplePath: slot.samplePath } : {}),
      performance: slot.performance,
      effects: slot.effects,
      slices: slot.slices,
      // Never older than the preset it replaces, so the merge keeps this save over it.
      updatedAt: latest(this.#now().toISOString(), replaced?.updatedAt),
    }
    this.#changePresets({ kind: 'save', engine, preset })
    slot.preset = clean
    this.#saveState(engine)
    return userEntry(preset)
  }

  /** Delete user preset `name` (any case); if it was current, the engine keeps its params with no preset. */
  deletePreset(engine: EngineId, name: string): void {
    this.#assertOpen()
    const def = getEngine(engine)
    const clean = name.trim()
    if (factoryPreset(def, clean)) {
      throw new Error(
        `'${clean}' is a factory preset of ${engine}, and factory presets are read-only`,
      )
    }
    const doomed = this.#user[engine].find((candidate) => sameName(candidate.name, clean))
    if (!doomed) throw new Error(`engine '${engine}' has no user preset '${clean}'`)
    this.#assertPresetsWritable()
    this.#changePresets({
      kind: 'delete',
      engine,
      name: doomed.name,
      at: latest(this.#now().toISOString(), doomed.updatedAt),
    })
    const slot = this.#slot(engine)
    if (slot.preset !== null && sameName(slot.preset, doomed.name)) slot.preset = null
    this.#saveState(engine)
  }

  /** The named pattern sets (#131) as this store last read them (see `reloadPresets`), in the order first saved. */
  patternSets(): PatternSetEntry[] {
    return this.#sets.map(({ name, updatedAt }) => ({ name, updatedAt }))
  }

  /** The bank saved under `name` (any case); throws if there is none. */
  patternSet(name: string): Bank {
    const found = this.#sets.find((set) => sameName(set.name, name.trim()))
    if (!found) throw new Error(`there is no pattern set '${name.trim()}'`)
    return found.bank
  }

  /**
   * Save `bank` as pattern set `name`, overwriting one of that name in any
   * case. The name rules are the user presets' (normalizePresetName), and a
   * new name that looks like another set's is refused (looksAlike), as a
   * preset's is. There are no factory sets.
   */
  savePatternSet(name: string, bank: Bank): PatternSetEntry {
    const { clean, replaced } = this.#checkSetSave(name)
    const set: PatternSet = {
      name: clean,
      bank,
      // Never older than the set it replaces, so the merge keeps this save over it.
      updatedAt: latest(this.#now().toISOString(), replaced?.updatedAt),
    }
    this.#changeSets({ kind: 'save', set })
    return { name: set.name, updatedAt: set.updatedAt }
  }

  /**
   * Everything `savePatternSet` would refuse `name` for, without saving (#136:
   * the `seq` request checks a whole request before anything moves, and the save
   * is applied after other parts). Throws as the save would.
   */
  checkPatternSetSave(name: string): void {
    this.#checkSetSave(name)
  }

  /** The same, for `deletePatternSet`. */
  checkPatternSetDelete(name: string): void {
    this.#checkSetDelete(name)
  }

  #checkSetSave(name: string): { clean: string; replaced: PatternSet | undefined } {
    this.#assertOpen()
    const clean = normalizePresetName(name)
    const replaced = this.#sets.find((candidate) => sameName(candidate.name, clean))
    const lookalike = replaced
      ? undefined
      : this.#sets.find((other) => looksAlike(other.name, clean))
    if (lookalike) {
      throw new Error(
        `'${clean}' looks like your pattern set '${lookalike.name}' — save over it under that name, or pick another`,
      )
    }
    this.#assertPresetsWritable()
    return { clean, replaced }
  }

  #checkSetDelete(name: string): PatternSet {
    this.#assertOpen()
    const clean = name.trim()
    const doomed = this.#sets.find((candidate) => sameName(candidate.name, clean))
    if (!doomed) throw new Error(`there is no pattern set '${clean}'`)
    this.#assertPresetsWritable()
    return doomed
  }

  /** Delete pattern set `name` (any case). */
  deletePatternSet(name: string): void {
    const doomed = this.#checkSetDelete(name)
    this.#changeSets({
      kind: 'delete',
      name: doomed.name,
      at: latest(this.#now().toISOString(), doomed.updatedAt),
    })
  }

  /** Write anything unsaved now; resolves once both files hold the latest, else rejects. */
  async flush(): Promise<void> {
    const results = await Promise.allSettled([
      this.#stateWriter?.flush(),
      this.#presetsWriter?.flush(),
    ])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  /** Flush and stop taking changes. Safe to call again (it returns the same outcome). */
  dispose(): Promise<void> {
    this.#disposing ??= this.flush()
    return this.#disposing
  }

  #slot(engine: EngineId): EngineSlot {
    const slot = this.#slots[engine]
    if (!slot) throw new Error(`unknown engine: ${engine}`)
    return slot
  }

  /** The engine's factory or user preset called `name` (any case). */
  #find(def: EngineDef, name: string): PresetEntry | undefined {
    const factory = factoryPreset(def, name)
    if (factory) return factoryEntry(def, factory)
    const user = this.#user[def.id].find((preset) => sameName(preset.name, name))
    return user ? userEntry(user) : undefined
  }

  #assertOpen(): void {
    if (this.#disposing) throw new Error('the engine store is disposed')
  }

  #assertPresetsWritable(): void {
    if (!this.#presetsWriter?.readOnly) return
    const outcome = this.loadOutcome.presets
    const why =
      outcome.status === 'unreadable'
        ? `could not be read when it was loaded (${outcome.error.message})`
        : 'was bad and could not be set aside'
    throw new Error(
      `user presets are read-only this session: ${this.#presetsWriter.path} ${why}, so it is left as it is`,
    )
  }

  /** Apply a preset change here and now, and keep it for the next presets.json merge. */
  #changePresets(op: PresetOp): void {
    this.#user = applyPresetOps(this.#user, [op])
    if (!this.#presetsWriter) return
    this.#presetOps.push(op)
    this.#presetsWriter.save(null) // the merge builds what it writes when it runs
  }

  /** Apply a set change here and now, and keep it for the next presets.json merge. */
  #changeSets(op: SetOp): void {
    this.#sets = applySetOps(this.#sets, [op])
    if (!this.#presetsWriter) return
    this.#setOps.push(op)
    this.#presetsWriter.save(null)
  }

  #saveState(engine: EngineId): void {
    this.#changedEngines.set(engine, ++this.#changes)
    this.#stateWriter?.save(null) // the merge builds what it writes when it runs
  }

  /** The presets writer's write: replay this store's unsaved preset changes onto presets.json. */
  async #writePresets(path: string): Promise<void> {
    let merged: UserPresets | null = null
    let mergedSets: readonly PatternSet[] | null = null
    let replayed = 0
    let replayedSets = 0
    await mergeJsonFile(
      path,
      presetsFileSchema,
      emptyPresetsFile,
      (current, outcome) => {
        replayed = this.#presetOps.length
        replayedSets = this.#setOps.length
        // A file gone missing or bad since this store last read it (set aside
        // just now, or by another store) is no reset: build on the presets
        // this store last read or wrote, not the empty defaults, so it loses none.
        const base =
          outcome.status === 'loaded' ? normalizeUserPresets(current.user).presets : this.#base
        merged = applyPresetOps(base, this.#presetOps)
        const setsBase =
          outcome.status === 'loaded' ? normalizePatternSets(current.patternSets) : this.#setsBase
        mergedSets = applySetOps(setsBase, this.#setOps)
        return presetsFileValue(merged, mergedSets)
      },
      async () => {
        if (!merged) return
        this.#base = merged
        // Changes made while the write ran stay queued for the next one.
        this.#presetOps = this.#presetOps.slice(replayed)
        this.#user = applyPresetOps(merged, this.#presetOps)
        if (mergedSets) {
          this.#setsBase = mergedSets
          this.#setOps = this.#setOps.slice(replayedSets)
          this.#sets = applySetOps(mergedSets, this.#setOps)
        }
        // The write took in what others saved: this store has read it all.
        this.#seen.presets = await fileFingerprint(path)
      },
    )
  }

  /** The state writer's write: the engines this store changed, over what state.json holds. */
  async #writeState(path: string): Promise<void> {
    let changed = new Map<EngineId, number>()
    let activeChange = 0
    let clockChange = 0
    let transposeChange = 0
    let mixChanges: Record<WholeMixPart, number> = { ...this.#mixChanges }
    let stripChanges = new Map<EngineId, number>()
    let sequencerChange = 0
    await mergeJsonFile(
      path,
      stateFileSchema,
      emptyStateFile,
      async (current) => {
        // Under the lock, after the read: is it still what this store last saw?
        // If not, this write merges over another's change it never takes in.
        if ((await fileFingerprint(path)) !== this.#seen.state) this.#stateForeign = true
        changed = new Map(this.#changedEngines)
        activeChange = this.#activeChange
        clockChange = this.#clockChange
        transposeChange = this.#transposeChange
        mixChanges = { ...this.#mixChanges }
        stripChanges = new Map(this.#stripChanges)
        sequencerChange = this.#sequencerChange
        const onDisk = storedSlots(current.engines)
        const active =
          activeChange === 0 && isEngineId(current.activeEngine)
            ? current.activeEngine
            : this.#active
        // The globals too: only what this store changed replaces the file's (50.5).
        const clock = clockChange === 0 ? normalizeClock(current.clock) : this.#clock
        const transpose =
          transposeChange === 0 ? normalizeTranspose(current.transpose) : this.#transpose
        const onDiskMix = normalizeMix(current.mix)
        const part = <P extends WholeMixPart>(name: P): MixBlock[P] =>
          mixChanges[name] === 0 ? onDiskMix[name] : this.#mix[name]
        // Kept for the app to report (keepPedalMappings): never learnable, so no clash.
        const midi = this.#keepPedalMappings
          ? [...part('midi'), ...pedalMappings(current.mix)]
          : part('midi')
        return stateFileValue(
          active,
          (engine) =>
            changed.has(engine) ? this.#slot(engine) : (onDisk[engine] ?? this.#slot(engine)),
          clock,
          transpose,
          {
            strips: Object.fromEntries(
              ENGINE_IDS.map((engine) => [
                engine,
                stripChanges.has(engine) ? this.#mix.strips[engine] : onDiskMix.strips[engine],
              ]),
            ) as MixStrips,
            returns: part('returns'),
            master: part('master'),
            modulation: part('modulation'),
            midi,
            velocity: part('velocity'),
            inserts: part('inserts'),
            metronome: part('metronome'),
          },
          // Not changed here: the file's value goes back as it was read, never parsed (a newer build's block stays whole).
          sequencerChange === 0 ? { raw: current.sequencer } : { bank: this.#sequencer },
          // What a newer build wrote, from the file as it is now (under the lock), never from the load.
          foreignState(current),
        )
      },
      async () => {
        // Cleared only if nothing changed it while the write ran.
        for (const [engine, change] of changed) {
          if (this.#changedEngines.get(engine) === change) this.#changedEngines.delete(engine)
        }
        if (this.#activeChange === activeChange) this.#activeChange = 0
        if (this.#clockChange === clockChange) this.#clockChange = 0
        if (this.#transposeChange === transposeChange) this.#transposeChange = 0
        for (const part of WHOLE_MIX_PARTS) {
          if (this.#mixChanges[part] === mixChanges[part]) this.#mixChanges[part] = 0
        }
        for (const [engine, change] of stripChanges) {
          if (this.#stripChanges.get(engine) === change) this.#stripChanges.delete(engine)
        }
        if (this.#sequencerChange === sequencerChange) this.#sequencerChange = 0
        this.#seen.state = await fileFingerprint(path)
      },
    )
  }
}

function playsSamples(engine: EngineDef): boolean {
  return engine.needs.includes('sample')
}

/** Only the sampler has slices (#132): the granular engine plays a sample too, never as a kit. */
function hasSlices(engine: EngineDef): boolean {
  return engine.id === SLICE_ENGINE
}

function factoryEntry(engine: EngineDef, preset: PresetDef): PresetEntry {
  return {
    name: preset.name,
    factory: true,
    params: normalizeParams(engine, presetParams(engine, preset)),
    performance: presetPerformance(preset),
    effects: presetEffects(engine, preset),
  }
}

function userEntry(preset: UserPreset): PresetEntry {
  return {
    name: preset.name,
    factory: false,
    params: { ...preset.params },
    performance: preset.performance,
    effects: preset.effects,
    ...slicesField(preset.slices),
    ...(preset.samplePath !== undefined ? { samplePath: preset.samplePath } : {}),
    updatedAt: preset.updatedAt,
  }
}

function stateFileValue(
  active: EngineId,
  slotOf: (engine: EngineId) => EngineSlot,
  clock: ClockSettings,
  transpose: number,
  mix: MixBlock,
  sequencer: { readonly raw: unknown } | { readonly bank: Bank },
  foreign: ForeignState,
): StateFile {
  const isDefaultClock =
    clock.bpm === DEFAULT_CLOCK_SETTINGS.bpm && clock.source === DEFAULT_CLOCK_SETTINGS.source
  return {
    version: 1,
    activeEngine: active,
    engines: Object.fromEntries([
      ...ENGINE_IDS.map((engine) => {
        const { params, preset, samplePath, performance, effects, slices } = slotOf(engine)
        return [
          engine,
          {
            params: { ...params },
            preset,
            ...(samplePath !== null ? { samplePath } : {}),
            ...performanceField(performance),
            ...effectsField(effects),
            ...slicesField(slices),
          },
        ]
      }),
      // After the known engines, and never one of their ids (foreignState).
      ...Object.entries(foreign.engines),
    ]),
    ...(isDefaultClock ? {} : { clock: { bpm: clock.bpm, source: clock.source } }),
    ...(transpose === 0 ? {} : { transpose }),
    ...mixField(mix),
    ...('raw' in sequencer
      ? sequencer.raw === undefined
        ? {}
        : { sequencer: sequencer.raw }
      : isEmptyBank(sequencer.bank)
        ? {}
        : { sequencer: sequencer.bank }),
    // Keys this build does not know, none of them a key above: a known key is never shadowed.
    ...foreign.top,
  }
}

/** What state.json holds that this build does not understand, as raw JSON: top-level keys and engines' entries. */
interface ForeignState {
  readonly top: Readonly<Record<string, unknown>>
  readonly engines: Readonly<Record<string, unknown>>
}

/**
 * The parts of state.json a newer build wrote: every top-level key this build
 * does not write, and every entry of `engines` that is not one of its engines,
 * each as read, never parsed. Taken from the file as the merge reads it, so a
 * write keeps what is there now, not what this store saw at its load. (Built
 * with `fromEntries`: a key named `__proto__` stays data, never a prototype.)
 */
function foreignState(current: StateFile): ForeignState {
  const engines = looseRecord.safeParse(current.engines)
  return {
    top: Object.fromEntries(Object.entries(current).filter(([key]) => !KNOWN_STATE_KEYS.has(key))),
    engines: engines.success
      ? Object.fromEntries(
          Object.entries(engines.data).filter(
            ([id]) => !(ENGINE_IDS as readonly string[]).includes(id),
          ),
        )
      : {},
  }
}

/** The block as a file stores it: only where it differs from the defaults (absent = the defaults). */
function performanceField(block: PerformanceBlock): { performance?: PerformanceBlock } {
  return isDefaultPerformance(block) ? {} : { performance: block }
}

/** The block as a file stores it: only when it holds something (absent = none). */
function effectsField(block: EffectsBlock): { effects?: EffectsBlock } {
  return isDefaultEffects(block) ? {} : { effects: block }
}

/** The block as a file (and a preset listing) holds it: only when there are slices (absent = none). */
function slicesField(block: SliceBlock): { slices?: SliceBlock } {
  return sliceIsKit(block) ? { slices: block } : {}
}

/**
 * The mix as a file stores it (#94): each part only where it differs from
 * the defaults, the strips only the engines whose strip does; no `mix` at
 * all when every part is at the defaults.
 */
function mixField(mix: MixBlock): { mix?: Partial<MixBlock> } {
  const parts: Partial<Record<MixPart, unknown>> = {}
  for (const part of MIX_PARTS) {
    if (isDefaultMixPart(mix, part)) continue
    parts[part] =
      part === 'strips'
        ? Object.fromEntries(
            ENGINE_IDS.filter((engine) => !isDefaultMixStrip(mix.strips[engine])).map((engine) => [
              engine,
              mix.strips[engine],
            ]),
          )
        : part === 'velocity'
          ? storedVelocityCurve(mix.velocity)
          : mix[part]
  }
  return Object.keys(parts).length === 0 ? {} : { mix: parts as Partial<MixBlock> }
}

/** state.json's `clock`, tolerantly: each field on its own, the tempo clamped into 20-300. */
function normalizeClock(raw: unknown): ClockSettings {
  const clock =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const bpm =
    typeof clock.bpm === 'number' && Number.isFinite(clock.bpm)
      ? normalizeBpm(clock.bpm)
      : DEFAULT_CLOCK_SETTINGS.bpm
  const source = (CLOCK_SOURCES as readonly unknown[]).includes(clock.source)
    ? (clock.source as ClockSettings['source'])
    : DEFAULT_CLOCK_SETTINGS.source
  return { bpm, source }
}

/** state.json's `transpose`: whole semitones clamped into ±24; anything else is 0. */
function normalizeTranspose(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.min(TRANSPOSE_MAX, Math.max(-TRANSPOSE_MAX, Math.round(raw)))
}

function presetsFileValue(user: Readonly<UserPresets>, sets: readonly PatternSet[]): PresetsFile {
  return {
    version: 1,
    user: Object.fromEntries(
      ENGINE_IDS.filter((engine) => user[engine].length > 0).map((engine) => [
        engine,
        user[engine].map(({ performance, effects, slices, ...preset }) => ({
          ...preset,
          params: { ...preset.params },
          ...performanceField(performance),
          ...effectsField(effects),
          ...slicesField(slices),
        })),
      ]),
    ),
    ...(sets.length > 0 ? { patternSets: sets.map((set) => ({ ...set })) } : {}),
  }
}

/**
 * presets.json's `patternSets` (#131), tolerantly: a set without a usable name
 * or an object bank is dropped, its bank is read part by part (parseBank), and
 * of sets whose names are one name (sameName) the newest stays.
 */
function normalizePatternSets(raw: unknown): readonly PatternSet[] {
  if (!Array.isArray(raw)) return []
  const kept: PatternSet[] = []
  for (const item of raw) {
    const parsed = storedSetSchema.safeParse(item)
    if (!parsed.success || typeof parsed.data.bank !== 'object' || parsed.data.bank === null) {
      continue
    }
    let name: string
    try {
      name = normalizePresetName(parsed.data.name)
    } catch {
      continue
    }
    const set: PatternSet = {
      name,
      bank: parseBank(parsed.data.bank),
      updatedAt: parsed.data.updatedAt,
    }
    const twin = kept.findIndex((other) => sameName(other.name, name))
    if (twin < 0) kept.push(set)
    else if (savedAt(set.updatedAt) > savedAt((kept[twin] as PatternSet).updatedAt)) {
      kept[twin] = set
    }
  }
  return kept
}

/** Set changes replayed in order onto `base`, by name in any case, with the preset rules (newer save wins, a delete takes no newer set). */
function applySetOps(base: readonly PatternSet[], ops: readonly SetOp[]): readonly PatternSet[] {
  const list = [...base]
  for (const op of ops) {
    const name = op.kind === 'save' ? op.set.name : op.name
    const index = list.findIndex((set) => sameName(set.name, name))
    const current = list[index]
    if (op.kind === 'save') {
      if (!current) list.push(op.set)
      else if (savedAt(current.updatedAt) <= savedAt(op.set.updatedAt)) list[index] = op.set
    } else if (current && savedAt(current.updatedAt) <= savedAt(op.at)) {
      list.splice(index, 1)
    }
  }
  return list
}

/**
 * Preset changes replayed in order onto `base` (which is left as it is), by
 * name in any case. A save replaces a preset of its name unless that one is
 * newer, and otherwise joins the end of the list. A delete removes a preset
 * of its name that is no newer than the delete.
 */
function applyPresetOps(base: Readonly<UserPresets>, ops: readonly PresetOp[]): UserPresets {
  const result = Object.fromEntries(
    ENGINE_IDS.map((engine) => [engine, [...base[engine]]]),
  ) as unknown as UserPresets
  for (const op of ops) {
    const list = result[op.engine]
    const name = op.kind === 'save' ? op.preset.name : op.name
    const index = list.findIndex((preset) => sameName(preset.name, name))
    const current = list[index]
    if (op.kind === 'save') {
      if (!current) list.push(op.preset)
      else if (savedAt(current.updatedAt) <= savedAt(op.preset.updatedAt)) list[index] = op.preset
    } else if (current && savedAt(current.updatedAt) <= savedAt(op.at)) {
      list.splice(index, 1)
    }
  }
  return result
}

/** state.json's entries for catalog engines, each normalized on its own; an unusable entry is absent. */
function storedSlots(raw: unknown): Partial<Record<EngineId, EngineSlot>> {
  const engines = looseRecord.safeParse(raw)
  const slots: Partial<Record<EngineId, EngineSlot>> = {}
  if (!engines.success) return slots
  for (const engine of ENGINES) {
    if (!Object.hasOwn(engines.data, engine.id)) continue
    const entry = storedEngineSchema.safeParse(engines.data[engine.id])
    if (!entry.success) continue
    slots[engine.id] = {
      params: normalizeParams(engine, entry.data.params),
      preset: entry.data.preset,
      samplePath: playsSamples(engine) ? (entry.data.samplePath ?? null) : null,
      performance: normalizePerformance(entry.data.performance),
      effects: normalizeEffects(engine, entry.data.effects),
      slices: hasSlices(engine) ? sliceBlockFrom(entry.data.slices) : SLICE_NONE,
    }
  }
  return slots
}

/**
 * Each catalog engine's slot from state.json's `engines`, with stale preset
 * references forgotten — except, while `presetsUnread` (presets.json is there
 * but could not be read, or was bad and set aside, so its presets are
 * unknown, not gone), a reference to a user preset is kept as stored. A
 * reference to a user preset the load renamed follows it (`renames`).
 */
function normalizeSlots(
  raw: unknown,
  user: Readonly<Record<EngineId, readonly UserPreset[]>>,
  renames: Readonly<Record<EngineId, PresetRenames>>,
  opts: { readonly presetsUnread: boolean },
): Record<EngineId, EngineSlot> {
  const stored = storedSlots(raw)
  const slots = {} as Record<EngineId, EngineSlot>
  for (const engine of ENGINES) {
    const slot = stored[engine.id]
    const name = slot?.preset ?? null
    slots[engine.id] = {
      params: slot?.params ?? normalizeParams(engine, {}),
      preset:
        knownPreset(engine, name, user[engine.id], renames[engine.id]) ??
        (opts.presetsUnread ? name : null),
      samplePath: slot?.samplePath ?? null,
      performance: slot?.performance ?? DEFAULT_PERFORMANCE,
      effects: slot?.effects ?? DEFAULT_EFFECTS,
      slices: slot?.slices ?? SLICE_NONE,
    }
  }
  return slots
}

/**
 * A stored current-preset name, as the preset's own name — or null when it no
 * longer exists. A factory preset named exactly (a factory load stores its
 * own name); then a user preset the load renamed (a lookalike of a factory
 * name, a twin of another name), found by the name it was stored under — so
 * "Acid" + U+2800 + "Bass", whose canonical name is the factory's, follows
 * its user preset to "Acid Bass (user)"; then a factory preset, and last a
 * user preset, of that name in any case.
 */
function knownPreset(
  engine: EngineDef,
  name: string | null,
  user: readonly UserPreset[],
  renames: PresetRenames,
): string | null {
  if (name === null) return null
  const stored = name.trim()
  const factory = factoryPreset(engine, name)
  if (factory?.name === stored) return factory.name
  return (
    renames.get(stored) ??
    factory?.name ??
    user.find((preset) => sameName(preset.name, name))?.name ??
    null
  )
}

/** One engine's user presets that a load renamed or merged: the name each was stored under (trimmed) → its name now. */
type PresetRenames = ReadonlyMap<string, string>

interface NormalizedUserPresets {
  readonly presets: UserPresets
  readonly renames: Record<EngineId, PresetRenames>
}

/** A preset as presets.json stored it, on its way to a UserPreset. */
interface StoredPreset {
  /** Its stored name, trimmed. */
  readonly stored: string
  /** How names were compared before #41: trimmed, then lower case. */
  readonly oldKey: string
  preset: UserPreset
}

/**
 * presets.json's `user` map, per catalog engine: entries without a usable name
 * dropped, params normalized, and every other preset kept:
 *
 * - presets whose names matched before #41 (the same but for case) are one
 *   preset, the newest — they never were two;
 * - presets whose names only match now that a name is canonical (#41: one
 *   with an invisible character, or decomposed, beside one without) were two
 *   presets, so both stay: the later one in the list is renamed "Name (2)"…;
 * - a user preset a factory preset now shadows (or that looks like one) is
 *   renamed "Name (user)"….
 *
 * `renames` says where each renamed or merged preset went, by the name it was
 * stored under, so a slot that names it follows (normalizeSlots).
 */
function normalizeUserPresets(raw: unknown): NormalizedUserPresets {
  const presets = Object.fromEntries(
    ENGINE_IDS.map((engine) => [engine, []]),
  ) as unknown as UserPresets
  const renames = Object.fromEntries(
    ENGINE_IDS.map((engine) => [engine, new Map<string, string>()]),
  ) as unknown as Record<EngineId, PresetRenames>
  const user = looseRecord.safeParse(raw)
  if (!user.success) return { presets, renames }
  for (const engine of ENGINES) {
    const list = Object.hasOwn(user.data, engine.id) ? user.data[engine.id] : undefined
    if (!Array.isArray(list)) continue
    const kept: StoredPreset[] = []
    /** Each stored name → the kept entry it now is (itself, or the newer of its case-only twins). */
    const keptAs = new Map<string, StoredPreset>()
    for (const item of list) {
      const parsed = storedPresetSchema.safeParse(item)
      if (!parsed.success) continue
      let name: string
      try {
        name = normalizePresetName(parsed.data.name)
      } catch {
        continue
      }
      const { samplePath, updatedAt } = parsed.data
      const stored = parsed.data.name.trim()
      const entry: StoredPreset = {
        stored,
        oldKey: stored.toLowerCase(),
        preset: {
          name,
          params: normalizeParams(engine, parsed.data.params),
          ...(playsSamples(engine) && samplePath !== undefined ? { samplePath } : {}),
          performance: normalizePerformance(parsed.data.performance),
          effects: normalizeEffects(engine, parsed.data.effects),
          slices: hasSlices(engine) ? sliceBlockFrom(parsed.data.slices) : SLICE_NONE,
          updatedAt,
        },
      }
      // Only a twin as names were compared when it was saved is the same preset.
      const twin = kept.find((candidate) => candidate.oldKey === entry.oldKey)
      if (!twin) {
        kept.push(entry)
        keptAs.set(stored, entry)
        continue
      }
      if (savedAt(entry.preset.updatedAt) > savedAt(twin.preset.updatedAt)) {
        twin.preset = entry.preset
      }
      keptAs.set(stored, twin)
    }
    const names = keptPresetNames(
      engine,
      kept.map((entry) => entry.preset.name),
    )
    kept.forEach((entry, index) => {
      entry.preset = { ...entry.preset, name: names[index] as string }
    })
    presets[engine.id] = kept.map((entry) => entry.preset)
    const moved = renames[engine.id] as Map<string, string>
    for (const [stored, entry] of keptAs) {
      if (stored !== entry.preset.name) moved.set(stored, entry.preset.name)
    }
  }
  return { presets, renames }
}

/**
 * Names for one engine's kept presets, in order, so no two are one name and
 * none takes a factory name: a name an earlier preset holds (sameName) is
 * renamed "Name (2)", "Name (3)"…, then a name a factory preset holds or looks
 * like (factoryLookalike — saved before #41, or by hand) "Name (user)", "Name
 * (user 2)"…. Never a name another preset holds or looks like.
 */
function keptPresetNames(engine: EngineDef, stored: readonly string[]): string[] {
  const names = [...stored]
  const others = (index: number) => names.filter((_, other) => other !== index)
  names.forEach((name, index) => {
    if (!names.slice(0, index).some((earlier) => sameName(earlier, name))) return
    names[index] = freeName(engine, name, others(index), (n) => ` (${n + 1})`)
  })
  names.forEach((name, index) => {
    if (!factoryLookalike(engine, name)) return
    names[index] = freeName(engine, name, others(index), (n) =>
      n === 1 ? ' (user)' : ` (user ${n})`,
    )
  })
  return names
}

function savedAt(iso: string): number {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

/** The later of two ISO timestamps (`b` may be absent). */
function latest(a: string, b: string | undefined): string {
  return b !== undefined && savedAt(b) > savedAt(a) ? b : a
}

/**
 * `name` with the first suffix (`suffix(1)`, `suffix(2)`…) that makes it free:
 * no factory lookalike, and no lookalike of a name in `taken` (looksAlike —
 * so a renamed preset never passes for another). Cut to fit MAX_PRESET_NAME,
 * in UTF-16 units as the name rule counts them, on a character boundary: an
 * emoji is never split in two.
 */
function freeName(
  engine: EngineDef,
  name: string,
  taken: readonly string[],
  suffix: (n: number) => string,
): string {
  for (let n = 1; ; n++) {
    const tail = suffix(n)
    const candidate = `${cutTo(name, MAX_PRESET_NAME - tail.length).trimEnd()}${tail}`
    const free =
      !factoryLookalike(engine, candidate) && !taken.some((other) => looksAlike(other, candidate))
    if (free) return candidate
  }
}

/** The longest start of `text` that is at most `units` UTF-16 units and ends on a code point boundary. */
function cutTo(text: string, units: number): string {
  let cut = ''
  for (const char of text) {
    if (cut.length + char.length > units) break
    cut += char
  }
  return cut
}
