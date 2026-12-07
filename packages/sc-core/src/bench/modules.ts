/**
 * The Bench's modules (map #231): eight processors that sit in a serial chain
 * on the Bench's bus, and three modulators whose connections move a
 * processor's params. Thin versions: a handful of controls each. Pure and
 * browser-safe: no imports.
 *
 * A param id is the SynthDef control name (bench/defs.ts), as in the rack.
 */

export const PROCESSOR_TYPES = [
  'gen',
  'play',
  'band',
  'pitch',
  'time',
  'gain',
  'viz',
  'comb',
] as const
export const MODULATOR_TYPES = ['agitate', 'lever', 'peak'] as const

/** A recording's length, seconds (#242): a buffer of that many frames is made for it. */
export const BENCH_RECORD_MIN_SECONDS = 0.1
export const BENCH_RECORD_MAX_SECONDS = 30

export type ProcessorType = (typeof PROCESSOR_TYPES)[number]
export type ModulatorType = (typeof MODULATOR_TYPES)[number]
export type ModuleType = ProcessorType | ModulatorType

/** Controls the defs' wrappers own: no param may take one of these names. */
export const BENCH_RESERVED_CONTROLS = [
  'bus',
  'bypass',
  'morph',
  'buf',
  'depth',
  'span',
  't_trig',
  'in',
  'out',
] as const

export interface BenchParamSpec {
  readonly id: string
  readonly label: string
  readonly min: number
  readonly max: number
  readonly default: number
  /** How a roll spreads over the range: `exp` for frequencies and times. Default `lin`. */
  readonly curve?: 'lin' | 'exp'
  /** A level: the randomizer leaves it where it is (a roll must not jump the volume). */
  readonly steady?: boolean
}

export interface BenchModuleSpec {
  readonly type: ModuleType
  readonly kind: 'processor' | 'modulator'
  readonly label: string
  readonly about: string
  readonly params: readonly BenchParamSpec[]
  /** What the node reads or writes in a buffer of its own: a sample, or its level read-out. */
  readonly buffer?: 'sample' | 'levels'
  /** Its node takes a trigger (`t_trig`): the Peak's envelope, the player's one-shot. */
  readonly trigger?: boolean
}

const p = (
  id: string,
  label: string,
  min: number,
  max: number,
  def: number,
  extra: Pick<BenchParamSpec, 'curve' | 'steady'> = {},
): BenchParamSpec => ({ id, label, min, max, default: def, ...extra })
const EXP = { curve: 'exp' } as const
const STEADY = { steady: true } as const

export const BENCH_MODULES: Readonly<Record<ModuleType, BenchModuleSpec>> = {
  gen: {
    type: 'gen',
    kind: 'processor',
    label: 'Generator',
    about: 'A bank of up to eight oscillators and noise, added to what comes in.',
    params: [
      p('freq', 'Frequency', 20, 4000, 110, EXP),
      p('ratio', 'Ratio', 1, 4, 1.5),
      p('count', 'Count', 1, 8, 4),
      p('shape', 'Shape', 0, 1, 0),
      p('noise', 'Noise', 0, 1, 0),
      p('spread', 'Spread', 0, 1, 0.5),
      p('level', 'Level', 0, 1, 0.2, STEADY),
    ],
  },
  play: {
    type: 'play',
    kind: 'processor',
    label: 'Player',
    about:
      'Plays a stretch of a sound file or of a recording, with up to four playheads, looped or once on a trigger.',
    buffer: 'sample',
    trigger: true,
    params: [
      p('rate', 'Rate', -4, 4, 1),
      p('start', 'Start', 0, 1, 0),
      p('length', 'Length', 0.001, 1, 1),
      p('heads', 'Heads', 1, 4, 1),
      p('ratio', 'Ratio', 0.25, 4, 1, EXP),
      p('spacing', 'Spacing', 0, 0.5, 0),
      p('loop', 'Loop', 0, 1, 1, STEADY),
      p('level', 'Level', 0, 1, 0.5, STEADY),
    ],
  },
  band: {
    type: 'band',
    kind: 'processor',
    label: 'Bands',
    about: 'Four bands that pass or reject, spaced by a ratio.',
    params: [
      p('freq', 'Frequency', 40, 8000, 300, EXP),
      p('spacing', 'Spacing', 1, 4, 2),
      p('width', 'Width', 0.02, 2, 0.3, EXP),
      p('reject', 'Reject', 0, 1, 0),
      p('gain', 'Gain', 0, 4, 1, STEADY),
    ],
  },
  pitch: {
    type: 'pitch',
    kind: 'processor',
    label: 'Pitch',
    about: 'A granular pitch shift that can feed itself.',
    params: [
      p('shift', 'Shift', -24, 24, 7),
      p('scatter', 'Scatter', 0, 1, 0.1),
      p('detune', 'Detune', 0, 1, 0),
      p('feedback', 'Feedback', 0, 0.9, 0),
      p('mix', 'Mix', 0, 1, 0.5),
    ],
  },
  time: {
    type: 'time',
    kind: 'processor',
    label: 'Time',
    about: 'Four delay taps spaced by a ratio, with feedback and damping.',
    params: [
      p('time', 'Time', 0.005, 2, 0.25, EXP),
      p('spacing', 'Spacing', 1, 2, 1.5),
      p('feedback', 'Feedback', 0, 0.9, 0.3),
      p('damp', 'Damping', 200, 18000, 6000, EXP),
      p('mix', 'Mix', 0, 1, 0.5),
    ],
  },
  gain: {
    type: 'gain',
    kind: 'processor',
    label: 'Gain',
    about: 'A level tied to distance: farther is duller, later and more reverberant.',
    params: [p('level', 'Level', 0, 2, 1, STEADY), p('distance', 'Distance', 0, 1, 0)],
  },
  viz: {
    type: 'viz',
    kind: 'processor',
    label: 'Levels',
    about: 'Passes the sound on and reports its peak and RMS at that point of the chain.',
    buffer: 'levels',
    params: [],
  },
  comb: {
    type: 'comb',
    kind: 'processor',
    label: 'Comb',
    about: 'Four tuned comb resonators.',
    params: [
      p('pitch', 'Pitch', 24, 96, 45),
      p('ratio', 'Ratio', 1, 4, 1.5),
      p('decay', 'Decay', 0.05, 20, 3, EXP),
      p('damp', 'Damping', 200, 18000, 6000, EXP),
      p('mix', 'Mix', 0, 1, 0.7),
    ],
  },
  agitate: {
    type: 'agitate',
    kind: 'modulator',
    label: 'Agitate',
    about: 'Bounded random motion, stepped or smooth; each connection wanders on its own.',
    params: [
      p('rate', 'Rate', 0.01, 50, 1, EXP),
      p('amount', 'Amount', 0, 1, 0.5),
      p('ease', 'Ease', 0, 1, 1),
    ],
  },
  lever: {
    type: 'lever',
    kind: 'modulator',
    label: 'Lever',
    about: 'One value, smoothed, for every param it is connected to.',
    params: [p('value', 'Value', 0, 1, 0), p('smooth', 'Smooth', 0, 10, 0.05)],
  },
  peak: {
    type: 'peak',
    kind: 'modulator',
    trigger: true,
    label: 'Peak',
    about: 'A rise and a fall, looped or triggered, each time with a chance of happening.',
    params: [
      p('attack', 'Attack', 0.001, 10, 0.01, EXP),
      p('decay', 'Decay', 0.005, 20, 0.3, EXP),
      p('rate', 'Rate', 0, 20, 1),
      p('chance', 'Chance', 0, 1, 1),
      p('amount', 'Amount', 0, 1, 1),
    ],
  },
}

export function isModuleType(value: unknown): value is ModuleType {
  return typeof value === 'string' && Object.hasOwn(BENCH_MODULES, value)
}

export function moduleSpec(type: ModuleType): BenchModuleSpec {
  if (!isModuleType(type)) throw new Error(`unknown module: ${String(type)}`)
  return BENCH_MODULES[type]
}

export function paramSpec(type: ModuleType, param: string): BenchParamSpec {
  const spec = moduleSpec(type).params.find((candidate) => candidate.id === param)
  if (!spec) throw new Error(`${type} has no param ${param}`)
  return spec
}

export function defaultParams(type: ModuleType): Record<string, number> {
  return Object.fromEntries(moduleSpec(type).params.map((spec) => [spec.id, spec.default]))
}

/** `value` inside the param's range; anything but a finite number throws. */
export function clampParam(spec: BenchParamSpec, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${spec.id} must be a finite number`)
  }
  return Math.min(spec.max, Math.max(spec.min, value))
}
