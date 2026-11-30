/**
 * Modulation (#92): four LFOs, an envelope follower on one engine's strip
 * and eight macro knobs — each a source on a control bus — and the
 * assignments that move a target (an engine param, an insert param, or a
 * strip's level, pan or send) by a depth around the knob's base value. Per
 * 75.6, assignments onto an engine's params, inserts or sends travel with
 * its preset; the rest is global (persistence: #94). Browser-safe: zod and
 * the performance layer's divisions and tempo maths.
 */
import { z } from 'zod'
import { INSERT_SLOTS } from '../../server/layout.js'
import { ENGINE_IDS, type EngineId } from '../catalog.js'
import { type Division, divisionBeats, isDivision } from '../perform/divisions.js'
import { msPerBeat } from '../perform/tempo.js'
import { type InsertOwner, insertOwnerSchema } from './inserts.js'

export const LFO_COUNT = 4
export const MACRO_COUNT = 8
/**
 * In the order of the `usyn-lfo` def's shapes: the index is what is sent, so
 * a new shape goes at the end. The last three wander and never repeat (#140).
 */
export const LFO_SHAPES = [
  'sine',
  'triangle',
  'saw',
  'square',
  'random',
  'smooth',
  'drift',
  'lorenz',
] as const
export type LfoShape = (typeof LFO_SHAPES)[number]
export const LFO_RATE_MIN_HZ = 0.01
export const LFO_RATE_MAX_HZ = 20

export interface LfoSettings {
  readonly shape: LfoShape
  /** Free rate, Hz; used when `sync` is null. */
  readonly rateHz: number
  /** One cycle per this division of the clock's beat, or null for the free rate. */
  readonly sync: Division | null
}

export interface FollowerSettings {
  /** The engine whose strip the follower listens to (after its inserts, before its fader). */
  readonly engine: EngineId
  readonly attackMs: number
  readonly releaseMs: number
}

/** Where a modulation comes from. */
export type ModSource =
  | { readonly kind: 'lfo'; readonly index: number }
  | { readonly kind: 'follower' }
  | { readonly kind: 'macro'; readonly index: number }

/** The strip controls a modulation can move. */
export const STRIP_MOD_CONTROLS = [
  'levelDb',
  'pan',
  'sendReverb',
  'sendDelay',
  'sendDrive',
] as const
export type StripModControl = (typeof STRIP_MOD_CONTROLS)[number]

/** What a modulation moves. */
export type ModTarget =
  | { readonly kind: 'param'; readonly engine: EngineId; readonly param: string }
  | {
      readonly kind: 'insert'
      /** The chain's owner: an engine, or a return or the master (#190). */
      readonly engine: InsertOwner
      readonly slot: number
      readonly param: string
    }
  | { readonly kind: 'strip'; readonly engine: EngineId; readonly control: StripModControl }

export interface Assignment {
  readonly id: string
  readonly source: ModSource
  readonly target: ModTarget
  /** −1..1 of the target's range, added to the knob's base per unit of the source. */
  readonly depth: number
}

export interface ModulationState {
  readonly lfos: readonly LfoSettings[]
  readonly follower: FollowerSettings
  /** Eight knobs, 0..1. */
  readonly macros: readonly number[]
  readonly assignments: readonly Assignment[]
}

export const DEFAULT_LFO: LfoSettings = { shape: 'sine', rateHz: 1, sync: null }
export const DEFAULT_FOLLOWER: FollowerSettings = {
  engine: 'subtractive',
  attackMs: 10,
  releaseMs: 100,
}
export const DEFAULT_MODULATION: ModulationState = {
  lfos: Array.from({ length: LFO_COUNT }, () => DEFAULT_LFO),
  follower: DEFAULT_FOLLOWER,
  macros: Array.from({ length: MACRO_COUNT }, () => 0),
  assignments: [],
}

const engineSchema = z.enum(ENGINE_IDS as unknown as [EngineId, ...EngineId[]])

export const lfoPatchSchema = z
  .object({
    shape: z
      .enum(LFO_SHAPES)
      .describe(
        'random steps to a new value each cycle; smooth glides to one; drift is a random walk; lorenz is chaos, with no phase to restart. Those four never repeat',
      )
      .exactOptional(),
    rateHz: z.number().min(LFO_RATE_MIN_HZ).max(LFO_RATE_MAX_HZ).exactOptional(),
    sync: z.custom<Division>(isDivision, 'not a division').nullable().exactOptional(),
  })
  .strict()
export type LfoPatch = z.infer<typeof lfoPatchSchema>

/** The follower's attack and release ranges, ms. */
export const FOLLOWER_RANGES = {
  attackMs: [0.1, 500],
  releaseMs: [1, 5000],
} as const satisfies Record<string, readonly [number, number]>

export const followerPatchSchema = z
  .object({
    engine: engineSchema.exactOptional(),
    attackMs: z
      .number()
      .min(FOLLOWER_RANGES.attackMs[0])
      .max(FOLLOWER_RANGES.attackMs[1])
      .exactOptional(),
    releaseMs: z
      .number()
      .min(FOLLOWER_RANGES.releaseMs[0])
      .max(FOLLOWER_RANGES.releaseMs[1])
      .exactOptional(),
  })
  .strict()
export type FollowerPatch = z.infer<typeof followerPatchSchema>

export const macroValueSchema = z.number().min(0).max(1)

export const modSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('lfo'),
      index: z
        .number()
        .int()
        .min(0)
        .max(LFO_COUNT - 1),
    })
    .strict(),
  z.object({ kind: z.literal('follower') }).strict(),
  z
    .object({
      kind: z.literal('macro'),
      index: z
        .number()
        .int()
        .min(0)
        .max(MACRO_COUNT - 1),
    })
    .strict(),
])

export const modTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('param'), engine: engineSchema, param: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('insert'),
      engine: insertOwnerSchema,
      slot: z
        .number()
        .int()
        .min(0)
        .max(INSERT_SLOTS - 1),
      param: z.string().min(1),
    })
    .strict(),
  z
    .object({ kind: z.literal('strip'), engine: engineSchema, control: z.enum(STRIP_MOD_CONTROLS) })
    .strict(),
])

/** A new assignment (its id is the rack's to give). */
export const assignmentRequestSchema = z
  .object({
    source: modSourceSchema,
    target: modTargetSchema,
    depth: z.number().min(-1).max(1),
  })
  .strict()
export type AssignmentRequest = z.infer<typeof assignmentRequestSchema>

/** One key per target: an assignment replaces the one on the same target. */
export function targetKey(target: ModTarget): string {
  switch (target.kind) {
    case 'param':
      return `param:${target.engine}:${target.param}`
    case 'insert':
      return `insert:${target.engine}:${target.slot}:${target.param}`
    case 'strip':
      return `strip:${target.engine}:${target.control}`
  }
}

export function sourceKey(source: ModSource): string {
  return source.kind === 'follower' ? 'follower' : `${source.kind}:${source.index}`
}

/** A follower or a macro gives 0..1; an LFO swings −1..1. */
export function sourceIsUnipolar(source: ModSource): boolean {
  return source.kind !== 'lfo'
}

/** An LFO's rate in Hz: its free rate, or one cycle per its division at `bpm`. */
export function lfoHz(lfo: LfoSettings, bpm: number): number {
  if (lfo.sync === null) return lfo.rateHz
  return 1000 / (divisionBeats(lfo.sync) * msPerBeat(bpm))
}

/** The strip controls' ranges, the assignment's `lo`..`hi`. */
export const STRIP_MOD_RANGES: Readonly<Record<StripModControl, readonly [number, number]>> = {
  levelDb: [-90, 6],
  pan: [-1, 1],
  sendReverb: [0, 1],
  sendDelay: [0, 1],
  sendDrive: [0, 1],
}

/** The LFO shapes' indexes, the `usyn-lfo` def's `shape` control. */
export function lfoShapeIndex(shape: LfoShape): number {
  return LFO_SHAPES.indexOf(shape)
}
