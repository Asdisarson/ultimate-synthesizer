/**
 * The mixer's controls as the panel's knob draws them (#96): a ParamDef for
 * each strip control, insert param, return and master field, LFO rate,
 * follower time, macro knob and assignment depth, so ParamControl formats
 * and curves them like an engine param. sc-core's specs carry ranges only;
 * the labels, units and curves are the window's, here. A time in ms is shown
 * in seconds (the formatter's ms↔s banding): its `scale` is 1000, and the
 * knob's value is the raw one over it.
 */
import {
  type InsertType,
  insertParamSpecs,
  LFO_RATE_MAX_HZ,
  LFO_RATE_MIN_HZ,
  type LfoShape,
  MASTER_RANGES,
  type MasterSection,
  type ParamDef,
  type ReverbType,
  STRIP_LEVEL_MAX_DB,
  STRIP_LEVEL_MIN_DB,
  type StripModControl,
} from '@usyn/sc-core/engines'

/** A knob's def and the factor between the value main holds and the one the knob shows. */
export interface MixerParam {
  readonly def: ParamDef
  readonly scale: number
}

type Unit = ParamDef['unit'] | 'ms'

interface Info {
  readonly label: string
  readonly unit: Unit
  readonly curve?: ParamDef['curve']
  readonly kind?: ParamDef['kind']
  /** A pick's words, in the order of the spec's `choices`. */
  readonly choices?: readonly string[]
}

function def(
  id: string,
  label: string,
  min: number,
  max: number,
  fallback: number,
  unit: Unit,
  curve: ParamDef['curve'] = 'lin',
  kind: ParamDef['kind'] = 'continuous',
  choices?: readonly string[],
): MixerParam {
  const scale = unit === 'ms' ? 1000 : 1
  return {
    scale,
    def: {
      id,
      label,
      group: 'tone',
      kind,
      min: min / scale,
      max: max / scale,
      default: fallback / scale,
      // A time in ms steps by 0.1 ms: the grid counts from `min`, which can be 0.1 ms.
      step: kind === 'int' || kind === 'choice' ? 1 : unit === 'ms' ? 0.0001 : 0.001,
      curve,
      unit: unit === 'ms' ? 's' : unit,
      scope: 'live',
      ...(choices ? { choices } : {}),
    },
  }
}

export const INSERT_LABELS: Readonly<Record<InsertType, string>> = {
  drive: 'Drive',
  eq: 'EQ',
  compressor: 'Compressor',
  chorus: 'Chorus',
  bitcrusher: 'Bitcrusher',
  phaser: 'Phaser',
  autofilter: 'Auto-filter',
  tape: 'Tape',
  gate: 'Gate',
  shaper: 'Waveshaper',
  resonator: 'Resonator',
  width: 'Width',
  transient: 'Transient shaper',
  lofi: 'Lo-fi bed',
  envfilter: 'Envelope filter',
  multiband: 'Two-band dynamics',
  rotary: 'Rotary speaker',
}

/** The chip's word: short enough for four in a row. */
export const INSERT_SHORT: Readonly<Record<InsertType, string>> = {
  drive: 'Drive',
  eq: 'EQ',
  compressor: 'Comp',
  chorus: 'Chorus',
  bitcrusher: 'Crush',
  phaser: 'Phaser',
  autofilter: 'Filter',
  tape: 'Tape',
  gate: 'Gate',
  shaper: 'Shaper',
  resonator: 'Reson',
  width: 'Width',
  transient: 'Trans',
  lofi: 'Lo-fi',
  envfilter: 'Env flt',
  multiband: '2-band',
  rotary: 'Rotary',
}

/** The waveshaper's curves as the editor words them, in sc-core's `SHAPER_CURVES` order. */
export const SHAPER_CURVE_LABELS = ['Fold', 'Rectify', 'Tube', 'Chebyshev', 'Hard clip'] as const

/** The resonator's ratio sets as the editor words them, in sc-core's `RESONATOR_RATIOS` order. */
export const RESONATOR_RATIO_LABELS = ['Harmonic', 'Octaves', 'Fifths', 'Minor', 'Major'] as const

const hz = (label: string): Info => ({ label, unit: 'Hz', curve: 'exp' })
const db = (label: string): Info => ({ label, unit: 'dB' })
const ms = (label: string): Info => ({ label, unit: 'ms', curve: 'exp' })
const pct = (label: string): Info => ({ label, unit: '%' })

/** The params every type has from the shared wrapper (#174): one word for all of them. */
export const WRAPPER_PARAM_INFO: Readonly<Record<string, Info>> = { mix: pct('Mix') }

/** Every insert type's own params' label, unit and curve, by type and id (the ranges are sc-core's). */
export const INSERT_PARAM_INFO: Readonly<Record<InsertType, Readonly<Record<string, Info>>>> = {
  drive: { driveDb: db('Drive'), toneHz: hz('Tone'), outDb: db('Output') },
  eq: {
    lowDb: db('Low'),
    lowHz: hz('Low freq'),
    midDb: db('Mid'),
    midHz: hz('Mid freq'),
    highDb: db('High'),
    highHz: hz('High freq'),
  },
  compressor: {
    thresholdDb: db('Threshold'),
    ratio: { label: 'Ratio', unit: 'x', curve: 'exp' },
    attackMs: ms('Attack'),
    releaseMs: ms('Release'),
    makeupDb: db('Makeup'),
  },
  chorus: {
    rateHz: hz('Rate'),
    depthMs: { label: 'Depth', unit: 'ms' },
    delayMs: ms('Delay'),
    feedback: pct('Feedback'),
  },
  bitcrusher: {
    bits: { label: 'Bits', unit: '', kind: 'int' },
    rateHz: hz('Rate'),
  },
  phaser: { rateHz: hz('Rate'), depth: pct('Depth'), feedback: pct('Feedback') },
  autofilter: {
    rateHz: hz('Rate'),
    depthOct: { label: 'Depth', unit: 'oct' },
    cutoffHz: hz('Cutoff'),
    resonance: pct('Resonance'),
  },
  tape: { driveDb: db('Drive'), warmthHz: hz('Warmth'), wow: pct('Wow'), outDb: db('Output') },
  gate: {
    thresholdDb: db('Threshold'),
    attackMs: ms('Attack'),
    releaseMs: ms('Release'),
    rangeDb: db('Range'),
  },
  shaper: {
    driveDb: db('Drive'),
    curve: { label: 'Curve', unit: '', kind: 'choice', choices: SHAPER_CURVE_LABELS },
    bias: { label: 'Bias', unit: '' },
    toneHz: hz('Tone'),
    outDb: db('Output'),
  },
  resonator: {
    rootHz: hz('Root'),
    decayMs: ms('Decay'),
    ratios: { label: 'Ratios', unit: '', kind: 'choice', choices: RESONATOR_RATIO_LABELS },
    outDb: db('Output'),
  },
  width: {
    width: pct('Width'),
    monoHz: hz('Mono below'),
    haasMs: { label: 'Haas', unit: 'ms' },
    outDb: db('Output'),
  },
  transient: {
    attackDb: db('Attack'),
    sustainDb: db('Sustain'),
    detectMs: ms('Detect'),
    outDb: db('Output'),
  },
  lofi: {
    crackle: { label: 'Crackle', unit: '' },
    hiss: pct('Hiss'),
    hissHz: hz('Hiss tone'),
    sagDb: db('Sag'),
    sagHz: hz('Sag rate'),
  },
  envfilter: {
    cutoffHz: hz('Cutoff'),
    resonance: pct('Resonance'),
    sensDb: db('Sensitivity'),
    depthOct: { label: 'Depth', unit: 'oct' },
    attackMs: ms('Attack'),
    releaseMs: ms('Release'),
  },
  multiband: {
    crossHz: hz('Crossover'),
    lowThresholdDb: db('Low thresh'),
    lowRatio: { label: 'Low ratio', unit: 'x', curve: 'exp' },
    highThresholdDb: db('High thresh'),
    highRatio: { label: 'High ratio', unit: 'x', curve: 'exp' },
    attackMs: ms('Attack'),
    releaseMs: ms('Release'),
    makeupDb: db('Makeup'),
  },
  rotary: {
    speed: pct('Speed'),
    slowHz: hz('Slow'),
    fastHz: hz('Fast'),
    depth: pct('Depth'),
  },
}

/** An insert's params as knobs, in the spec's order. */
export function insertParams(type: InsertType): readonly MixerParam[] {
  return insertParamSpecs(type).map((spec) => {
    const info = INSERT_PARAM_INFO[type][spec.id] ??
      WRAPPER_PARAM_INFO[spec.id] ?? { label: spec.id, unit: '' as const }
    return def(
      spec.id,
      info.label,
      spec.min,
      spec.max,
      spec.default,
      info.unit,
      info.curve,
      info.kind,
      info.choices,
    )
  })
}

export function insertParam(type: InsertType, id: string): MixerParam | undefined {
  return insertParams(type).find((param) => param.def.id === id)
}

const STRIP_INFO: Readonly<Record<StripModControl, MixerParam>> = {
  levelDb: def('levelDb', 'Level', STRIP_LEVEL_MIN_DB, STRIP_LEVEL_MAX_DB, 0, 'dB'),
  pan: def('pan', 'Pan', -1, 1, 0, '%'),
  sendReverb: def('sendReverb', 'Reverb', 0, 1, 0, '%'),
  sendDelay: def('sendDelay', 'Delay', 0, 1, 0, '%'),
  sendDrive: def('sendDrive', 'Drive', 0, 1, 0, '%'),
}

export function stripParam(control: StripModControl): MixerParam {
  return STRIP_INFO[control]
}

export const REVERB_LABELS: Readonly<Record<ReverbType, string>> = {
  freeverb: 'FreeVerb',
  gverb: 'GVerb',
}

const REVERB_INFO = {
  size: def('size', 'Size', 0, 1, 0.6, '%'),
  damp: def('damp', 'Damp', 0, 1, 0.5, '%'),
  duck: def('duck', 'Duck', 0, 1, 0, '%'),
  levelDb: def('levelDb', 'Level', STRIP_LEVEL_MIN_DB, STRIP_LEVEL_MAX_DB, 0, 'dB'),
} as const

export function reverbParam(field: keyof typeof REVERB_INFO): MixerParam {
  return REVERB_INFO[field]
}

const DELAY_INFO = {
  feedback: def('feedback', 'Fdbk', 0, 0.9, 0.4, '%'),
  dampHz: def('dampHz', 'Damp', 200, 18000, 6000, 'Hz', 'exp'),
  levelDb: def('levelDb', 'Level', STRIP_LEVEL_MIN_DB, STRIP_LEVEL_MAX_DB, 0, 'dB'),
} as const

export function delayParam(field: keyof typeof DELAY_INFO): MixerParam {
  return DELAY_INFO[field]
}

const DRIVE_INFO = {
  driveDb: def('driveDb', 'Drive', 0, 36, 18, 'dB'),
  levelDb: def('levelDb', 'Level', STRIP_LEVEL_MIN_DB, STRIP_LEVEL_MAX_DB, 0, 'dB'),
} as const

/** The drive return's knobs (#189). */
export function driveParam(field: keyof typeof DRIVE_INFO): MixerParam {
  return DRIVE_INFO[field]
}

const MASTER_INFO: Readonly<Record<keyof MasterSection, Info>> = {
  lowDb: db('Low'),
  lowHz: hz('Low Hz'),
  midDb: db('Mid'),
  midHz: hz('Mid Hz'),
  highDb: db('High'),
  highHz: hz('High Hz'),
  compThresholdDb: db('Thresh'),
  compRatio: { label: 'Ratio', unit: 'x', curve: 'exp' },
  compAttackMs: ms('Attack'),
  compReleaseMs: ms('Release'),
  compMakeupDb: db('Makeup'),
  width: pct('Width'),
}

/** The EQ's fields, then the compressor's, in the section's order. */
export const MASTER_EQ_FIELDS = ['lowDb', 'lowHz', 'midDb', 'midHz', 'highDb', 'highHz'] as const
export const MASTER_COMP_FIELDS = [
  'compThresholdDb',
  'compRatio',
  'compAttackMs',
  'compReleaseMs',
  'compMakeupDb',
] as const

/** The master's own output controls, after the EQ and the compressor (#188). */
export const MASTER_OUT_FIELDS = ['width'] as const

export function masterParam(field: keyof MasterSection, fallback: number): MixerParam {
  const [min, max] = MASTER_RANGES[field]
  const info = MASTER_INFO[field]
  return def(field, info.label, min, max, fallback, info.unit, info.curve)
}

/** The shape segments' words (the full names are their titles). */
export const LFO_SHAPE_LABELS: Readonly<Record<LfoShape, string>> = {
  sine: 'Sin',
  triangle: 'Tri',
  saw: 'Saw',
  square: 'Sqr',
  random: 'Rnd',
  smooth: 'Smth',
  drift: 'Drft',
  lorenz: 'Lrnz',
}

export const LFO_SHAPE_NAMES: Readonly<Record<LfoShape, string>> = {
  sine: 'Sine',
  triangle: 'Triangle',
  saw: 'Saw',
  square: 'Square',
  random: 'Random (sample and hold)',
  smooth: 'Smooth random (glides to a new value each cycle)',
  drift: 'Drift (a random walk)',
  lorenz: 'Lorenz (chaos)',
}

export const LFO_RATE: MixerParam = def(
  'rateHz',
  'Rate',
  LFO_RATE_MIN_HZ,
  LFO_RATE_MAX_HZ,
  1,
  'Hz',
  'exp',
)

const FOLLOWER_INFO = {
  attackMs: def('attackMs', 'Attack', 0.1, 500, 10, 'ms', 'exp'),
  releaseMs: def('releaseMs', 'Release', 1, 5000, 100, 'ms', 'exp'),
} as const

export function followerParam(field: keyof typeof FOLLOWER_INFO): MixerParam {
  return FOLLOWER_INFO[field]
}

/** Macro knob `index` (0-based), labelled M1…M8. */
export function macroParam(index: number): MixerParam {
  return def(`macro${index + 1}`, `M${index + 1}`, 0, 1, 0, '%')
}

/** An assignment's depth: −100…+100 % of the target's range. */
export const DEPTH: MixerParam = def('depth', 'Depth', -1, 1, 0, '%')
