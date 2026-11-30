/**
 * Inserts (#90): the nine effects of 75.2, the waveshaper (#140), the
 * resonator (#175), the width (#176), the transient shaper (#177), the lo-fi bed (#178), the envelope filter
 * (#179) and the two-band dynamics (#180), that go in a channel strip's four slots, any one in any
 * slot. Each is its own SynthDef (`usyn-insert-<type>`,
 * engines/defs/inserts.ts) whose controls are these params, under the same
 * names, plus `bus`, `bypass` and `delta`. Ranges and defaults are this ticket's,
 * informed by the CPU measurements (#85): every insert is affordable in every
 * slot. Every type also has the shared wrapper's dry/wet `mix` (#174), added
 * here, so a new type is its own params and a body. Browser-safe: zod only.
 */
import { z } from 'zod'
import { ENGINE_IDS, type EngineId } from '../catalog.js'

export const INSERT_TYPES = [
  'drive',
  'eq',
  'compressor',
  'chorus',
  'bitcrusher',
  'phaser',
  'autofilter',
  'tape',
  'gate',
  'shaper',
  'resonator',
  'width',
  'transient',
  'lofi',
  'envfilter',
  'multiband',
  'rotary',
] as const
export type InsertType = (typeof INSERT_TYPES)[number]

export interface InsertParamSpec {
  /** The control name in the insert's SynthDef. */
  readonly id: string
  readonly min: number
  readonly max: number
  readonly default: number
  /**
   * A pick, not a knob (#140): the value is an index into these words, 0-based,
   * always whole. It can't be modulated or MIDI-learned, and its control is
   * read unlagged.
   */
  readonly choices?: readonly string[]
}

/** The waveshaper's curves, in the order of its def's `Select`. */
export const SHAPER_CURVES = ['fold', 'rectify', 'tube', 'chebyshev', 'clip'] as const

/**
 * The resonator's ratio sets (#175), in the order its def's `Select` reads
 * them. The stored and sent value is the index: this list only grows at the end.
 */
export const RESONATOR_RATIOS = ['harmonic', 'octaves', 'fifths', 'minor', 'major'] as const
export type ResonatorRatios = (typeof RESONATOR_RATIOS)[number]

/**
 * Each set's four comb tunings, as ratios of the root. None is below 1: the
 * def's delay buffer holds one period of the lowest root. Fifths are stacked,
 * each comb a fifth above the one before; minor and major are triads with the
 * octave. The root's comb also rings at every whole multiple of the root.
 */
export const RESONATOR_RATIO_SETS: Readonly<Record<ResonatorRatios, readonly number[]>> = {
  harmonic: [1, 2, 3, 4],
  octaves: [1, 2, 4, 8],
  fifths: [1, 1.5, 2.25, 3.375],
  minor: [1, 1.2, 1.5, 2],
  major: [1, 1.25, 1.5, 2],
}

const pick = (id: string, choices: readonly string[], def: number): InsertParamSpec => ({
  id,
  min: 0,
  max: choices.length - 1,
  default: def,
  choices,
})

const p = (id: string, min: number, max: number, def: number): InsertParamSpec => ({
  id,
  min,
  max,
  default: def,
})

/** Each type's own params; the wrapper's `mix` is added after them (`SPECS`). */
const PARAMS: Readonly<Record<InsertType, readonly InsertParamSpec[]>> = {
  // Soft saturation (tanh), a tone low-pass, and the level after it.
  drive: [p('driveDb', 0, 36, 12), p('toneHz', 500, 18000, 8000), p('outDb', -24, 6, -6)],
  // Low shelf, mid peak (rq 1), high shelf.
  eq: [
    p('lowDb', -15, 15, 0),
    p('lowHz', 30, 1000, 200),
    p('midDb', -15, 15, 0),
    p('midHz', 200, 8000, 1000),
    p('highDb', -15, 15, 0),
    p('highHz', 1000, 12000, 5000),
  ],
  // Stereo-linked, like the master's.
  compressor: [
    p('thresholdDb', -60, 0, -20),
    p('ratio', 1, 20, 4),
    p('attackMs', 0.1, 100, 10),
    p('releaseMs', 10, 1000, 100),
    p('makeupDb', 0, 24, 0),
  ],
  // A modulated delay; feedback turns the chorus into a flanger.
  chorus: [
    p('rateHz', 0.05, 10, 0.5),
    p('depthMs', 0, 10, 3),
    p('delayMs', 1, 25, 8),
    p('feedback', 0, 0.95, 0),
  ],
  // Sample-and-hold at `rateHz`, rounded to `bits`.
  bitcrusher: [p('bits', 1, 16, 8), p('rateHz', 100, 48000, 11025)],
  // Four modulated all-pass stages with feedback.
  phaser: [p('rateHz', 0.05, 10, 0.3), p('depth', 0, 1, 0.8), p('feedback', 0, 0.9, 0.5)],
  // A resonant low-pass swept by its own LFO, `depthOct` octaves each way.
  autofilter: [
    p('rateHz', 0.05, 20, 1),
    p('depthOct', 0, 4, 2),
    p('cutoffHz', 50, 10000, 800),
    p('resonance', 0, 0.95, 0.5),
  ],
  // Soft clipping, a warmth low-pass and a little wow.
  tape: [
    p('driveDb', 0, 24, 6),
    p('warmthHz', 1000, 18000, 9000),
    p('wow', 0, 1, 0.2),
    p('outDb', -24, 6, -3),
  ],
  // Opens above the threshold; closed, the level drops by `rangeDb`.
  gate: [
    p('thresholdDb', -80, 0, -40),
    p('attackMs', 0.1, 50, 1),
    p('releaseMs', 5, 1000, 100),
    p('rangeDb', -90, 0, -90),
  ],
  // The driven signal plus a bias through one of five curves, DC removed, then a tone low-pass.
  // A voice sits near −20 dB on its bus, and the fold and the clip only bite at 0 dB: hence the drive.
  shaper: [
    p('driveDb', 0, 48, 24),
    pick('curve', SHAPER_CURVES, 0),
    p('bias', -1, 1, 0),
    p('toneHz', 500, 18000, 8000),
    p('outDb', -36, 6, -12),
  ],
  // Four tuned combs on a fixed root (not the played note: that waits on a pitch
  // modulation source). The decay is each comb's −60 dB ring time.
  resonator: [
    p('rootHz', 40, 2000, 220),
    p('decayMs', 50, 4000, 1000),
    pick('ratios', RESONATOR_RATIOS, 0),
    p('outDb', -24, 6, -6),
  ],
  // The side signal scaled 0 (mono) to 2, made mono below `monoHz` (at 20 Hz:
  // nothing is), and a Haas delay on the right for a centred source. Neutral
  // at its defaults.
  width: [
    p('width', 0, 2, 1),
    p('monoHz', 20, 1000, 20),
    p('haasMs', 0, 25, 0),
    p('outDb', -24, 6, 0),
  ],
  // The gain while a note starts (`attackDb`) and after (`sustainDb`);
  // `detectMs` is how long a start counts as one. Neutral at its defaults.
  transient: [
    p('attackDb', -18, 18, 0),
    p('sustainDb', -18, 18, 0),
    p('detectMs', 5, 100, 20),
    p('outDb', -24, 6, 0),
  ],
  // A bed under the sound, there with or without a note: crackle (impulses a
  // second), a band of hiss (level, centre) and a slow sag of the level
  // (depth, rate). Each part is off at 0.
  lofi: [
    p('crackle', 0, 50, 5),
    p('hiss', 0, 1, 0.3),
    p('hissHz', 500, 12000, 6000),
    p('sagDb', 0, 12, 2),
    p('sagHz', 0.05, 5, 0.5),
  ],
  // A resonant low-pass that opens with the level of the insert's own input:
  // from `cutoffHz` at rest up `depthOct` octaves at full level. `sensDb` is
  // the gain into the detector (a voice sits near −20 dB on its bus).
  envfilter: [
    p('cutoffHz', 50, 5000, 200),
    p('resonance', 0, 0.95, 0.6),
    p('sensDb', 0, 36, 18),
    p('depthOct', 0, 8, 4),
    p('attackMs', 1, 200, 10),
    p('releaseMs', 10, 2000, 200),
  ],
  // A split at `crossHz` and a compressor on each band, keyed by that band
  // alone; one attack and release for both. At ratio 1 a band passes as it is.
  multiband: [
    p('crossHz', 60, 5000, 200),
    p('lowThresholdDb', -60, 0, -20),
    p('lowRatio', 1, 20, 4),
    p('highThresholdDb', -60, 0, -20),
    p('highRatio', 1, 20, 2),
    p('attackMs', 0.1, 100, 10),
    p('releaseMs', 10, 1000, 100),
    p('makeupDb', 0, 24, 0),
  ],
  // A rotary speaker (#195): `speed` 0 is the slow rate and 1 the fast one,
  // and the rotor takes about a second to get there.
  rotary: [
    p('speed', 0, 1, 0),
    p('slowHz', 0.2, 2, 0.8),
    p('fastHz', 3, 10, 6.6),
    p('depth', 0, 1, 0.6),
  ],
}

/**
 * The wrapper's dry/wet where it isn't fully wet (#174): the chorus and the
 * phaser had their own mix at 0.5 before it moved to the wrapper. Every
 * other type is 1, so a preset stored without a `mix` sounds as it did.
 */
const MIX_DEFAULTS: Readonly<Partial<Record<InsertType, number>>> = { chorus: 0.5, phaser: 0.5 }

/** Every type's params as its SynthDef's controls: its own, then `mix`. Built once. */
const SPECS: Readonly<Record<InsertType, readonly InsertParamSpec[]>> = Object.fromEntries(
  INSERT_TYPES.map((type) => [
    type,
    Object.freeze([...PARAMS[type], p('mix', 0, 1, MIX_DEFAULTS[type] ?? 1)]),
  ]),
) as Record<InsertType, readonly InsertParamSpec[]>

/** Whether the param is a pick (see `InsertParamSpec.choices`): every rule about picks asks here. */
export function isPick(spec: InsertParamSpec): boolean {
  return spec.choices !== undefined
}

/** A value as the param stores it: a pick's is a whole index, a knob's is itself. */
export function insertValue(spec: InsertParamSpec, value: number): number {
  return isPick(spec) ? Math.round(value) : value
}

export function insertParamSpecs(type: InsertType): readonly InsertParamSpec[] {
  return SPECS[type]
}

export function insertDefName(type: InsertType): string {
  return `usyn-insert-${type}`
}

export function defaultInsertParams(type: InsertType): Readonly<Record<string, number>> {
  return Object.fromEntries(SPECS[type].map((spec) => [spec.id, spec.default]))
}

/** One slot's insert: its type, whether it is bypassed, and its params. */
export interface Insert {
  readonly type: InsertType
  readonly bypass: boolean
  readonly params: Readonly<Record<string, number>>
}

export function newInsert(type: InsertType): Insert {
  return { type, bypass: false, params: defaultInsertParams(type) }
}

/**
 * The insert chains that are not an engine's (#190): one on each return's
 * bus, before the return, and one on the mix, before the master. Stored with
 * the mix, never a preset's.
 */
export const BUS_CHAINS = ['reverb', 'delay', 'drive', 'master'] as const
export type BusChainId = (typeof BUS_CHAINS)[number]

/**
 * Whose chain an insert is in: an engine's strip, a return, or the master.
 * The wire and the stored targets call it `engine`, as they did when only
 * engines had chains.
 */
export type InsertOwner = EngineId | BusChainId

/** Every chain, the engines' in rail order, then the returns' and the master's. */
export const INSERT_OWNERS: readonly InsertOwner[] = [...ENGINE_IDS, ...BUS_CHAINS]

export function isBusChain(owner: string): owner is BusChainId {
  return (BUS_CHAINS as readonly string[]).includes(owner)
}

export function isInsertOwner(owner: unknown): owner is InsertOwner {
  return typeof owner === 'string' && (INSERT_OWNERS as readonly string[]).includes(owner)
}

/** An enum, not a custom check: the MCP's tool schemas must be able to print it. */
export const insertOwnerSchema = z.enum(INSERT_OWNERS as unknown as [InsertOwner, ...InsertOwner[]])

/** One insert by its chain and slot: the one delta listen plays (#174). */
export interface DeltaTarget {
  readonly engine: InsertOwner
  readonly slot: number
}

/** A change to one slot: a new type (at its defaults), bypass, or some params. */
export const insertPatchSchema = z
  .object({
    type: z.enum(INSERT_TYPES).exactOptional(),
    bypass: z.boolean().exactOptional(),
    params: z.record(z.string(), z.number()).exactOptional(),
  })
  .strict()
export type InsertPatch = z.infer<typeof insertPatchSchema>

/**
 * `current` (null: an empty slot) with `patch` applied. A new type starts at
 * its defaults. Throws, changing nothing, on a patch to an empty slot without
 * a type, or a param the type doesn't have or out of its range. A pick's
 * value is rounded to a whole index.
 */
export function applyInsertPatch(current: Insert | null, patch: InsertPatch): Insert {
  const change = insertPatchSchema.parse(patch)
  const type = change.type ?? current?.type
  if (type === undefined) throw new Error('an empty insert slot needs a type')
  const base = change.type !== undefined && change.type !== current?.type ? null : current
  const params = { ...(base?.params ?? defaultInsertParams(type)) }
  for (const [id, value] of Object.entries(change.params ?? {})) {
    const spec = SPECS[type].find((candidate) => candidate.id === id)
    if (!spec) throw new Error(`insert '${type}' has no param '${id}'`)
    if (!Number.isFinite(value) || value < spec.min || value > spec.max) {
      throw new RangeError(
        `param '${id}' of insert '${type}' must be ${spec.min}..${spec.max}, got ${value}`,
      )
    }
    params[id] = insertValue(spec, value)
  }
  return { type, bypass: change.bypass ?? base?.bypass ?? false, params }
}
