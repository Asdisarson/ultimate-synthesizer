/**
 * The mix block (#94, 75.6): the global mix state `state.json` keeps beside
 * the engines, in eight parts — the strips' level, pan, mute and solo (`strips`),
 * the three returns (`returns`), the master section (`master`), the modulators,
 * the macro knobs and the global assignments (`modulation`), the MIDI learn
 * mappings (`midi`), beside them the velocity curve MIDI notes play through
 * (`velocity`, #168), the returns' and the master's insert chains
 * (`inserts`, #190), and the metronome's on/off and level (`metronome`, #133). What a preset carries (its engine's inserts, sends and
 * the assignments onto its engine) is its effects block (effects-block.ts),
 * never here. Each part is written only
 * where it differs from the defaults and merged on its own, so the app and a
 * headless MCP changing different parts never overwrite each other's.
 *
 * `normalizeMix` is the tolerant load (each field on its own; see
 * tolerant.ts): an assignment or a mapping nothing could take is dropped,
 * one per target (and per controller) stays. Browser-safe: no `node:*` (the
 * engines subpath's test walks the graph).
 */

import { z } from 'zod'
import { INSERT_SLOTS } from '../../server/layout.js'
import { ENGINE_IDS, type EngineId, getEngine, isEngineId } from '../catalog.js'
import { isDivision } from '../perform/divisions.js'
import { bool, clamped, list, oneOf, record } from '../tolerant.js'
import {
  isGlobalTarget,
  normalizeAssignments,
  normalizeInsert,
  storedAssignment,
} from './effects-block.js'
import { BUS_CHAINS, type BusChainId, type Insert } from './inserts.js'
import {
  DEFAULT_MASTER_SECTION,
  isDefaultMasterSection,
  MASTER_RANGES,
  type MasterSection,
} from './master.js'
import {
  DEFAULT_METRONOME,
  isDefaultMetronome,
  type MetronomeSettings,
  normalizeMetronome,
} from './metronome.js'
import {
  CC_SOFT,
  CC_SOSTENUTO,
  isLearnable,
  type LearnTarget,
  learnTargetKey,
  type MidiMapping,
  mappingKey,
  midiMappingSchema,
} from './midi-learn.js'
import {
  type AssignmentRequest,
  DEFAULT_FOLLOWER,
  DEFAULT_LFO,
  DEFAULT_MODULATION,
  FOLLOWER_RANGES,
  type FollowerSettings,
  LFO_COUNT,
  LFO_RATE_MAX_HZ,
  LFO_RATE_MIN_HZ,
  LFO_SHAPES,
  type LfoSettings,
  MACRO_COUNT,
  type ModulationState,
} from './modulation.js'
import {
  DEFAULT_RETURNS,
  DELAY_RANGES,
  DRIVE_RANGES,
  RETURN_LEVEL_MAX_DB,
  RETURN_LEVEL_MIN_DB,
  REVERB_RANGES,
  REVERB_TYPES,
  type Returns,
} from './returns.js'
import { STRIP_LEVEL_MAX_DB, STRIP_LEVEL_MIN_DB, type StripState } from './strip.js'
import {
  DEFAULT_VELOCITY_CURVE,
  isDefaultVelocityCurve,
  normalizeVelocityCurve,
  type VelocityCurveSetting,
} from './velocity-curve.js'

/** A strip as the mix keeps it: its sends are its engine's preset's. */
export type MixStrip = Pick<StripState, 'levelDb' | 'pan' | 'mute' | 'solo' | 'toBench'>
export type MixStrips = Readonly<Record<EngineId, MixStrip>>

/** The modulation as the mix keeps it: the sources, and the assignments onto a strip's level or pan. */
export interface StoredModulation {
  readonly lfos: readonly LfoSettings[]
  readonly follower: FollowerSettings
  readonly macros: readonly number[]
  readonly assignments: readonly AssignmentRequest[]
}

export interface MixBlock {
  readonly strips: MixStrips
  readonly returns: Returns
  readonly master: MasterSection
  readonly modulation: StoredModulation
  readonly midi: readonly MidiMapping[]
  /** The hardware setup's like the mappings, but a part of its own: an older build keeps reading `midi` as it is. */
  readonly velocity: VelocityCurveSetting
  /** The returns' and the master's insert chains (#190): the mix's, never a preset's. */
  readonly inserts: BusInserts
  /** The click's on/off and level (#133): the hardware setup's, a part of its own. */
  readonly metronome: MetronomeSettings
}

/** Each bus chain's four slots, in order (null: empty). */
export type BusInserts = Readonly<Record<BusChainId, readonly (Insert | null)[]>>

export const DEFAULT_BUS_INSERTS: BusInserts = Object.fromEntries(
  BUS_CHAINS.map((id) => [id, Array.from({ length: INSERT_SLOTS }, () => null)]),
) as Record<BusChainId, (Insert | null)[]>

export const MIX_PARTS = [
  'strips',
  'returns',
  'master',
  'modulation',
  'midi',
  'velocity',
  'inserts',
  'metronome',
] as const
export type MixPart = (typeof MIX_PARTS)[number]

export const DEFAULT_MIX_STRIP: MixStrip = {
  levelDb: 0,
  pan: 0,
  mute: false,
  solo: false,
  toBench: 0,
}

export const DEFAULT_MIX: MixBlock = {
  strips: Object.fromEntries(ENGINE_IDS.map((id) => [id, DEFAULT_MIX_STRIP])) as Record<
    EngineId,
    MixStrip
  >,
  returns: DEFAULT_RETURNS,
  master: DEFAULT_MASTER_SECTION,
  modulation: {
    lfos: DEFAULT_MODULATION.lfos,
    follower: DEFAULT_MODULATION.follower,
    macros: DEFAULT_MODULATION.macros,
    assignments: [],
  },
  midi: [],
  velocity: DEFAULT_VELOCITY_CURVE,
  inserts: DEFAULT_BUS_INSERTS,
  metronome: DEFAULT_METRONOME,
}

/** The mix's part of a strip. */
export function mixStripOf(strip: StripState): MixStrip {
  const { levelDb, pan, mute, solo, toBench } = strip
  return { levelDb, pan, mute, solo, toBench }
}

/** The mix's part of the modulation: its sources, and the assignments onto a strip's level or pan, without ids. */
export function storedModulationOf(state: ModulationState): StoredModulation {
  return {
    lfos: state.lfos,
    follower: state.follower,
    macros: state.macros,
    assignments: state.assignments.filter((a) => isGlobalTarget(a.target)).map(storedAssignment),
  }
}

/**
 * The bus chains as a file may hold them (#190): each slot through the
 * effects block's own tolerant insert load, a missing chain empty.
 */
export function normalizeBusInserts(raw: unknown): BusInserts {
  const chains = record(raw)
  return Object.fromEntries(
    BUS_CHAINS.map((id) => {
      const stored = list(chains[id])
      return [id, Array.from({ length: INSERT_SLOTS }, (_, slot) => normalizeInsert(stored[slot]))]
    }),
  ) as Record<BusChainId, (Insert | null)[]>
}

export function normalizeMix(raw: unknown): MixBlock {
  const mix = record(raw)
  return {
    strips: normalizeMixStrips(mix.strips),
    returns: normalizeReturns(mix.returns),
    master: normalizeMasterSection(mix.master),
    modulation: normalizeStoredModulation(mix.modulation),
    midi: normalizeMidiMappings(mix.midi),
    velocity: normalizeVelocityCurve(mix.velocity),
    inserts: normalizeBusInserts(mix.inserts),
    // A mix stored before the metronome (#133) has none: off, at the default level.
    metronome: normalizeMetronome(mix.metronome),
  }
}

export function normalizeMixStrips(raw: unknown): MixStrips {
  const strips = record(raw)
  return Object.fromEntries(ENGINE_IDS.map((id) => [id, normalizeMixStrip(strips[id])])) as Record<
    EngineId,
    MixStrip
  >
}

export function normalizeMixStrip(raw: unknown): MixStrip {
  const strip = record(raw)
  return {
    levelDb: clamped(strip.levelDb, STRIP_LEVEL_MIN_DB, STRIP_LEVEL_MAX_DB, 0),
    pan: clamped(strip.pan, -1, 1, 0),
    mute: bool(strip.mute, false),
    solo: bool(strip.solo, false),
    toBench: clamped(strip.toBench, 0, 1, 0),
  }
}

export function normalizeReturns(raw: unknown): Returns {
  const returns = record(raw)
  const reverb = record(returns.reverb)
  const delay = record(returns.delay)
  const drive = record(returns.drive)
  const defaults = DEFAULT_RETURNS
  return {
    reverb: {
      type: oneOf(reverb.type, REVERB_TYPES, defaults.reverb.type),
      size: clamped(reverb.size, ...REVERB_RANGES.size, defaults.reverb.size),
      damp: clamped(reverb.damp, ...REVERB_RANGES.damp, defaults.reverb.damp),
      // A mix stored before #187 has no duck: 0, the reverb as it was.
      duck: clamped(reverb.duck, ...REVERB_RANGES.duck, defaults.reverb.duck),
      levelDb: clamped(
        reverb.levelDb,
        RETURN_LEVEL_MIN_DB,
        RETURN_LEVEL_MAX_DB,
        defaults.reverb.levelDb,
      ),
    },
    delay: {
      division: isDivision(delay.division) ? delay.division : defaults.delay.division,
      feedback: clamped(delay.feedback, ...DELAY_RANGES.feedback, defaults.delay.feedback),
      pingPong: bool(delay.pingPong, defaults.delay.pingPong),
      // A mix stored before #185 has no freeze: off. The brake is never stored: always off.
      freeze: bool(delay.freeze, defaults.delay.freeze),
      brake: false,
      dampHz: clamped(delay.dampHz, ...DELAY_RANGES.dampHz, defaults.delay.dampHz),
      levelDb: clamped(
        delay.levelDb,
        RETURN_LEVEL_MIN_DB,
        RETURN_LEVEL_MAX_DB,
        defaults.delay.levelDb,
      ),
    },
    // A mix stored before the drive return (#189) has none: its defaults.
    drive: {
      driveDb: clamped(drive.driveDb, ...DRIVE_RANGES.driveDb, defaults.drive.driveDb),
      levelDb: clamped(
        drive.levelDb,
        RETURN_LEVEL_MIN_DB,
        RETURN_LEVEL_MAX_DB,
        defaults.drive.levelDb,
      ),
    },
  }
}

export function normalizeMasterSection(raw: unknown): MasterSection {
  const master = record(raw)
  return Object.fromEntries(
    (Object.keys(DEFAULT_MASTER_SECTION) as (keyof MasterSection)[]).map((key) => {
      const [min, max] = MASTER_RANGES[key]
      return [key, clamped(master[key], min, max, DEFAULT_MASTER_SECTION[key])]
    }),
  ) as unknown as MasterSection
}

export function normalizeStoredModulation(raw: unknown): StoredModulation {
  const modulation = record(raw)
  const lfos = list(modulation.lfos)
  const follower = record(modulation.follower)
  const macros = list(modulation.macros)
  const assignments = normalizeAssignments(modulation.assignments, (assignment) =>
    isGlobalTarget(assignment.target),
  )
  return {
    lfos: Array.from({ length: LFO_COUNT }, (_, index) => {
      const lfo = record(lfos[index])
      return {
        shape: oneOf(lfo.shape, LFO_SHAPES, DEFAULT_LFO.shape),
        rateHz: clamped(lfo.rateHz, LFO_RATE_MIN_HZ, LFO_RATE_MAX_HZ, DEFAULT_LFO.rateHz),
        sync: isDivision(lfo.sync) ? lfo.sync : null,
      }
    }),
    follower: {
      engine: isEngineId(follower.engine) ? follower.engine : DEFAULT_FOLLOWER.engine,
      attackMs: clamped(follower.attackMs, ...FOLLOWER_RANGES.attackMs, DEFAULT_FOLLOWER.attackMs),
      releaseMs: clamped(
        follower.releaseMs,
        ...FOLLOWER_RANGES.releaseMs,
        DEFAULT_FOLLOWER.releaseMs,
      ),
    },
    macros: Array.from({ length: MACRO_COUNT }, (_, index) => clamped(macros[index], 0, 1, 0)),
    assignments,
  }
}

/**
 * The mappings from what a file holds: each the mapping schema accepts whose
 * knob exists (a param that is a knob; an insert param is kept whatever the
 * slot holds, dormant as a learned one is), one per controller and per knob
 * (the last one in the file).
 */
export function normalizeMidiMappings(raw: unknown): readonly MidiMapping[] {
  return keptMappings(raw, midiMappingSchema)
}

/** A mapping as it was before #169 made CC66 and CC67 pedals: only to read them back out. */
const prePedalMappingSchema = midiMappingSchema.extend({
  controller: z
    .number()
    .int()
    .refine((controller) => isLearnable(controller) || isPedalController(controller)),
})

function isPedalController(controller: unknown): boolean {
  return controller === CC_SOSTENUTO || controller === CC_SOFT
}

function keptMappings(
  raw: unknown,
  schema: typeof midiMappingSchema | typeof prePedalMappingSchema,
): readonly MidiMapping[] {
  // The last mapping on a controller or a knob wins, as a learn would and as
  // `MidiLearn.load` keeps them: a file loads the same through either.
  const byController = new Map<string, MidiMapping>()
  const byKnob = new Map<string, MidiMapping>()
  for (const item of list(raw)) {
    const parsed = schema.safeParse(item)
    if (!parsed.success || !isKnob(parsed.data.target)) continue
    byController.set(mappingKey(parsed.data.channel, parsed.data.controller), parsed.data)
    byKnob.set(learnTargetKey(parsed.data.target), parsed.data)
  }
  return [...byController.values()].filter(
    (mapping) => byKnob.get(learnTargetKey(mapping.target)) === mapping,
  )
}

/**
 * The mappings in a file's mix on the sostenuto or the soft pedal's controller
 * (#169) that a load would have kept before: learnable then, pedals now, so
 * `normalizeMix` drops them, and the app says so once in the post log. Junk,
 * a bad channel or a duplicate was never a mapping, so it is not counted.
 */
export function pedalMappings(rawMix: unknown): readonly MidiMapping[] {
  return keptMappings(record(rawMix).midi, prePedalMappingSchema).filter((mapping) =>
    isPedalController(mapping.controller),
  )
}

/** How many `pedalMappings` a file's mix holds: the notice's count. */
export function pedalMappingsIn(rawMix: unknown): number {
  return pedalMappings(rawMix).length
}

/** The post log's one line for the mappings a load dropped on those two pedals. */
export function pedalMappingNotice(count: number): string {
  return `[usyn] dropped ${count} MIDI mapping${count === 1 ? '' : 's'} on CC66/CC67: they are the sostenuto and soft pedals now, which can’t be learned`
}

/** What a MIDI mapping may move (midi-learn.ts): a continuous or whole-number param, any insert param, a strip control, a macro knob. */
function isKnob(target: LearnTarget): boolean {
  if (target.kind !== 'param') return true
  const spec = getEngine(target.engine).params.find((candidate) => candidate.id === target.param)
  return spec !== undefined && (spec.kind === 'continuous' || spec.kind === 'int')
}

export function isDefaultMixStrips(strips: MixStrips): boolean {
  return ENGINE_IDS.every((id) => isDefaultMixStrip(strips[id]))
}

export function isDefaultMixStrip(strip: MixStrip): boolean {
  return (
    strip.levelDb === DEFAULT_MIX_STRIP.levelDb &&
    strip.pan === DEFAULT_MIX_STRIP.pan &&
    strip.mute === DEFAULT_MIX_STRIP.mute &&
    strip.solo === DEFAULT_MIX_STRIP.solo &&
    strip.toBench === DEFAULT_MIX_STRIP.toBench
  )
}

export function isDefaultReturns(returns: Returns): boolean {
  return (
    JSON.stringify(canonicalReturns(returns)) === JSON.stringify(canonicalReturns(DEFAULT_RETURNS))
  )
}

function canonicalReturns({ reverb, delay, drive }: Returns): unknown[] {
  return [
    reverb.type,
    reverb.size,
    reverb.damp,
    reverb.levelDb,
    reverb.duck,
    delay.division,
    delay.feedback,
    delay.pingPong,
    delay.dampHz,
    delay.levelDb,
    delay.freeze,
    drive.driveDb,
    drive.levelDb,
  ]
}

export function isDefaultStoredModulation(modulation: StoredModulation): boolean {
  return (
    JSON.stringify(canonicalModulation(modulation)) ===
    JSON.stringify(canonicalModulation(DEFAULT_MIX.modulation))
  )
}

function canonicalModulation({ lfos, follower, macros, assignments }: StoredModulation): unknown[] {
  return [
    lfos.map((lfo) => [lfo.shape, lfo.rateHz, lfo.sync]),
    [follower.engine, follower.attackMs, follower.releaseMs],
    [...macros],
    assignments.length,
  ]
}

/** Whether `part` of `mix` is at the defaults (absent from a file). */
export function isDefaultMixPart(mix: MixBlock, part: MixPart): boolean {
  switch (part) {
    case 'strips':
      return isDefaultMixStrips(mix.strips)
    case 'returns':
      return isDefaultReturns(mix.returns)
    case 'master':
      return isDefaultMasterSection(mix.master)
    case 'modulation':
      return isDefaultStoredModulation(mix.modulation)
    case 'midi':
      return mix.midi.length === 0
    case 'velocity':
      return isDefaultVelocityCurve(mix.velocity)
    case 'inserts':
      return BUS_CHAINS.every((id) => mix.inserts[id].every((insert) => insert === null))
    case 'metronome':
      return isDefaultMetronome(mix.metronome)
  }
}
