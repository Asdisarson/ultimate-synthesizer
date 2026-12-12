/**
 * The engine catalog — the one typed description of every synthesis engine,
 * shared by sc-core (rack, SynthDef generator), the app renderer (panels,
 * knobs) and the MCP server (`synth_*` tools). Data only: this module is
 * exported browser-safe as `@usyn/sc-core/engines`, so it must never import
 * `node:*` (a test walks its import graph).
 *
 * A param id IS the SynthDef control name: `/n_set` on an engine group with
 * `{ cutoff: 800 }` retunes every voice, with no mapping table to drift.
 */

import { DRUM_DEFS, DRUM_KIT_MAP } from './defs/drum.js'
import { FM4_DEFS } from './defs/fm4.js'
import { DEFAULT_UNISON, MAX_UNISON } from './defs/unison.js'
import type { InsertType } from './mix/inserts.js'
import type { AssignmentRequest } from './mix/modulation.js'
import {
  applyPerformancePatch,
  DEFAULT_PERFORMANCE,
  type PerformanceBlock,
  type PerformancePatch,
} from './perform/schema.js'

export const ENGINE_IDS = [
  'subtractive',
  'fm',
  'wavetable',
  'additive',
  'sampler',
  'granular',
  'physical',
  'vowel',
  'drum',
  'organ',
  'fm4',
] as const
export type EngineId = (typeof ENGINE_IDS)[number]

/**
 * Controls the rack sets on every voice itself (pitch, gate, velocity, wheels,
 * routing, buffers, the glide time) — no engine param may reuse these names.
 */
export const RESERVED_CONTROLS = [
  'freq',
  'gate',
  'amp',
  'bend',
  'mod',
  'out',
  'pan',
  'buf',
  'tableBase',
  'numTables',
  'glide',
  'glideFrom',
] as const

/** Panel sections, in display order; an engine lists its params in this order. */
export const PARAM_GROUPS = [
  { id: 'source', label: 'Source' },
  { id: 'tone', label: 'Tone' },
  { id: 'motion', label: 'Motion' },
  { id: 'env', label: 'Envelope' },
  { id: 'amp', label: 'Amp' },
] as const
export type ParamGroup = (typeof PARAM_GROUPS)[number]['id']

/** `int`, `toggle` and `choice` hold integers (step 1); a choice indexes `choices`. */
export type ParamKind = 'continuous' | 'int' | 'toggle' | 'choice'
/** Knob travel: `exp` spreads the range geometrically (needs `min > 0`). */
export type ParamCurve = 'lin' | 'exp'
/** `live` params retune sounding voices; `noteOn` ones only take effect on the next note. */
export type ParamScope = 'live' | 'noteOn'
/**
 * Display unit. `%` marks a 0–1 (or −1–1) amount shown ×100; `note` is a MIDI
 * note number; `x` a ratio or speed multiple; `ct` cents; `st` semitones.
 */
export type ParamUnit = '' | 'Hz' | 's' | 'dB' | '%' | 'st' | 'ct' | 'oct' | 'x' | 'note' | '/s'

export interface ParamDef {
  /** SynthDef control name. */
  readonly id: string
  readonly label: string
  readonly group: ParamGroup
  readonly kind: ParamKind
  readonly min: number
  readonly max: number
  readonly default: number
  readonly step: number
  readonly curve: ParamCurve
  readonly unit: ParamUnit
  readonly choices?: readonly string[]
  readonly scope: ParamScope
}

/** An engine with several SynthDefs, picked per note by a `choice` or `int` param (`defs[value]`). */
export interface SynthDefSelector {
  readonly byParam: string
  readonly defs: readonly string[]
  /**
   * The Drum's Kit map (#194): while `param` reads `value`, the note picks the
   * def instead of `byParam`, by its pitch class (an index into `defs` for each
   * of C to B).
   */
  readonly byNote?: {
    readonly param: string
    readonly value: number
    readonly byPitchClass: readonly number[]
  }
}

/** The mod wheel's target: applied inside the SynthDef via `mod`; the knob never moves. */
export interface MacroDef {
  readonly target: string
  readonly label: string
}

/** Server resources an engine's voices read: a loaded sample, or the wavetable set. */
export type EngineNeed = 'sample' | 'wavetables'

/** A factory preset: overrides laid over the engine defaults (see `presetParams`). */
export interface PresetDef {
  readonly name: string
  readonly params: Readonly<Record<string, number>>
  /** Its performance block's changes from the defaults (50.4); absent = the defaults. */
  readonly performance?: PerformancePatch
  /** Its effects block (#94): inserts, sends and assignments onto the engine; absent = none. */
  readonly effects?: FactoryEffects
}

/** An insert in a factory preset's block: its type, at its defaults but for `params`. */
export interface FactoryInsert {
  readonly type: InsertType
  readonly bypass?: boolean
  readonly params?: Readonly<Record<string, number>>
}

/**
 * A factory preset's effects block (#94, 75.6): what its channel strip's
 * four slots hold (absent or short = empty), its send amounts (absent = 0)
 * and the assignments onto the engine (`mix/effects-block.ts`,
 * `presetEffects`). The modulators the assignments name are the mix's,
 * global: a preset says "LFO 1 moves my cutoff", not what LFO 1 does.
 */
export interface FactoryEffects {
  readonly inserts?: readonly (FactoryInsert | null)[]
  readonly sends?: { readonly reverb?: number; readonly delay?: number; readonly drive?: number }
  readonly assignments?: readonly AssignmentRequest[]
}

export interface EngineDef {
  readonly id: EngineId
  readonly label: string
  readonly synthDef: string | SynthDefSelector
  /** Polyphony cap; the voice manager steals beyond it. */
  readonly voiceCap: number
  readonly macro: MacroDef
  readonly needs: readonly EngineNeed[]
  /** Semitones at full pitch-bend deflection (bend is sent normalized −1..1). */
  readonly bendRange: number
  /**
   * Its voices are one-shots (the Drum, #194): each ends by itself and ignores
   * the key's release, so a sounding voice can't be moved to another key.
   */
  readonly oneShot?: true
  readonly params: readonly ParamDef[]
  readonly presets: readonly PresetDef[]
}

type ParamSpec = Pick<ParamDef, 'min' | 'max' | 'default' | 'step'> &
  Partial<Pick<ParamDef, 'kind' | 'curve' | 'unit' | 'choices' | 'scope'>>

function param(id: string, label: string, group: ParamGroup, spec: ParamSpec): ParamDef {
  return { id, label, group, kind: 'continuous', curve: 'lin', unit: '', scope: 'live', ...spec }
}

/** A 0–1 amount, shown as a percentage. */
function amount(
  id: string,
  label: string,
  group: ParamGroup,
  value: number,
  overrides: Partial<ParamSpec> = {},
): ParamDef {
  return param(id, label, group, {
    min: 0,
    max: 1,
    default: value,
    step: 0.001,
    unit: '%',
    ...overrides,
  })
}

const cutoff = (value: number): ParamDef =>
  param('cutoff', 'Cutoff', 'tone', {
    min: 30,
    max: 18_000,
    default: value,
    step: 1,
    curve: 'exp',
    unit: 'Hz',
  })

const resonance = (value: number): ParamDef => amount('res', 'Resonance', 'tone', value)

const detune = (value: number): ParamDef =>
  param('detune', 'Detune', 'source', { min: 0, max: 50, default: value, step: 0.1, unit: 'ct' })

/** How many copies of the oscillator a voice stacks; it picks the SynthDef, so it takes the next note (#140). */
const unison = (): ParamDef =>
  param('unison', 'Unison', 'source', {
    kind: 'int',
    min: 1,
    max: MAX_UNISON,
    default: DEFAULT_UNISON,
    step: 1,
    scope: 'noteOn',
  })

/** The unison stack's width across the stereo field. */
const unisonSpread = (): ParamDef => amount('spread', 'Spread', 'source', 0)

/**
 * One SynthDef per unison count, indexed by the count itself (0 plays one
 * copy, like 1). Two copies keep the engine's plain def name.
 */
function unisonDefs(base: string): SynthDefSelector {
  const name = (voices: number) => (voices === DEFAULT_UNISON ? base : `${base}-u${voices}`)
  return {
    byParam: 'unison',
    defs: Array.from({ length: MAX_UNISON + 1 }, (_, value) => name(Math.max(value, 1))),
  }
}

/** The MIDI note at which a sample plays back at its recorded pitch. */
const rootNote = (): ParamDef =>
  param('root', 'Root', 'source', {
    kind: 'int',
    min: 24,
    max: 96,
    default: 60,
    step: 1,
    unit: 'note',
  })

const seconds = (id: string, label: string, group: ParamGroup, max: number, value: number) =>
  param(id, label, group, {
    min: 0.001,
    max,
    default: value,
    step: 0.001,
    curve: 'exp',
    unit: 's',
  })

/** The ADSR every engine carries (attack/decay/release in seconds, sustain 0–1). */
function envelope(env: {
  attack: number
  decay: number
  sustain: number
  release: number
}): ParamDef[] {
  return [
    seconds('attack', 'Attack', 'env', 10, env.attack),
    seconds('decay', 'Decay', 'env', 10, env.decay),
    amount('sustain', 'Sustain', 'env', env.sustain),
    seconds('release', 'Release', 'env', 20, env.release),
  ]
}

/** Output trim in dB, on top of the velocity-scaled `amp` the rack sets. */
const level = (): ParamDef =>
  param('level', 'Level', 'amp', { min: -60, max: 6, default: 0, step: 0.1, unit: 'dB' })

/**
 * How long a knob's move takes to arrive in a sounding voice: the preamble lags
 * every continuous live param by it (`synthdefs.ts`), so a stepped controller
 * never zippers and a long setting turns a move into a glide. The id is not
 * `lag`: a body may name a variable that.
 */
export const LAG_PARAM = 'slew'
const lag = (): ParamDef => seconds(LAG_PARAM, 'Lag', 'amp', 2, 0.03)

/**
 * The engines, in engine-rail order: the first seven, then the engine pack's
 * (#193). The first seven's param sets, voice caps and macro targets follow
 * the "Engine designs" table of the design grill (#2); each engine ships
 * exactly three factory presets.
 */
export const ENGINES: readonly EngineDef[] = [
  {
    id: 'subtractive',
    label: 'Subtractive',
    synthDef: unisonDefs('usyn-subtractive'),
    voiceCap: 16,
    macro: { target: 'cutoff', label: 'Cutoff +4 oct' },
    needs: [],
    bendRange: 2,
    params: [
      amount('shape', 'Shape', 'source', 0), // saw → pulse crossfade
      amount('pw', 'Pulse Width', 'source', 0.5, { min: 0.05, max: 0.95 }),
      detune(7),
      unison(),
      unisonSpread(),
      amount('sub', 'Sub', 'source', 0.3),
      amount('noise', 'Noise', 'source', 0),
      // Hard sync (#197): the stack becomes saws restarted at the note's pitch,
      // running `syncRatio` times faster, swept up by the envelope.
      param('sync', 'Sync', 'source', { kind: 'toggle', min: 0, max: 1, default: 0, step: 1 }),
      param('syncRatio', 'Sync Ratio', 'source', {
        min: 1,
        max: 8,
        default: 2,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      amount('syncEnv', 'Sync Env', 'source', 0.5),
      cutoff(2000),
      resonance(0.2),
      amount('envAmt', 'Env Amount', 'tone', 0.3, { min: -1 }), // ×5 octaves of cutoff sweep
      amount('keyTrack', 'Key Track', 'tone', 0.5),
      ...envelope({ attack: 0.01, decay: 0.3, sustain: 0.7, release: 0.4 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Warm Pad',
        params: {
          detune: 14,
          sub: 0.2,
          noise: 0.02,
          cutoff: 900,
          res: 0.15,
          envAmt: 0.2,
          keyTrack: 0.3,
          attack: 0.8,
          decay: 1.5,
          sustain: 0.8,
          release: 2.5,
          level: -3,
        },
        effects: {
          inserts: [{ type: 'chorus', params: { rateHz: 0.3, depthMs: 4, mix: 0.4 } }],
          sends: { reverb: 0.35 },
        },
      },
      {
        name: 'Acid Bass',
        performance: { arp: { on: true, mode: 'up', division: '1/16', octaves: 1, gate: 0.5 } },
        params: {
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
        },
      },
      {
        name: 'Bright Lead',
        params: {
          shape: 0.6,
          pw: 0.35,
          detune: 9,
          sub: 0.1,
          cutoff: 5000,
          res: 0.3,
          keyTrack: 0.8,
          decay: 0.4,
          sustain: 0.75,
          release: 0.3,
        },
      },
    ],
  },
  {
    id: 'fm',
    label: 'FM',
    synthDef: 'usyn-fm',
    voiceCap: 16,
    macro: { target: 'index', label: 'Index +8' },
    needs: [],
    bendRange: 2,
    params: [
      param('ratio', 'Ratio', 'source', {
        min: 0.25,
        max: 16,
        default: 1,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      amount('feedback', 'Feedback', 'source', 0),
      param('index', 'Index', 'tone', { min: 0, max: 20, default: 2, step: 0.01 }),
      amount('indexEnv', 'Index Env', 'motion', 0.5), // share of the index under the decay env
      param('modDecay', 'Mod Decay', 'motion', {
        min: 0.01,
        max: 10,
        default: 0.8,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      ...envelope({ attack: 0.002, decay: 1, sustain: 0.4, release: 0.5 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'E-Piano',
        params: {
          index: 3,
          indexEnv: 0.9,
          modDecay: 0.9,
          decay: 1.8,
          sustain: 0.25,
          release: 0.6,
        },
      },
      {
        name: 'Bell',
        params: {
          ratio: 3.5,
          index: 6,
          indexEnv: 0.8,
          modDecay: 3,
          attack: 0.001,
          decay: 4,
          sustain: 0,
          release: 3,
        },
        effects: { sends: { reverb: 0.4, delay: 0.15 } },
      },
      {
        name: 'Growl Bass',
        params: {
          ratio: 0.5,
          index: 8,
          indexEnv: 0.3,
          modDecay: 0.4,
          feedback: 0.99, // ≈ 0.94 rad (defs/fm.ts scales the knob to 0–0.95 rad)
          attack: 0.005,
          decay: 0.5,
          sustain: 0.6,
          release: 0.15,
        },
      },
    ],
  },
  {
    id: 'wavetable',
    label: 'Wavetable',
    synthDef: unisonDefs('usyn-wavetable'),
    voiceCap: 16,
    macro: { target: 'position', label: 'Position +0.5' },
    needs: ['wavetables'],
    bendRange: 2,
    params: [
      amount('position', 'Position', 'source', 0.3), // across 8 tables, brightness rising
      detune(6),
      unison(),
      unisonSpread(),
      cutoff(8000),
      resonance(0.1),
      param('lfoRate', 'LFO Rate', 'motion', {
        min: 0.01,
        max: 20,
        default: 0.5,
        step: 0.01,
        curve: 'exp',
        unit: 'Hz',
      }),
      amount('lfoDepth', 'LFO Depth', 'motion', 0),
      ...envelope({ attack: 0.01, decay: 0.5, sustain: 0.7, release: 0.5 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Morph Pad',
        params: {
          position: 0.2,
          detune: 12,
          cutoff: 3000,
          lfoRate: 0.15,
          lfoDepth: 0.35,
          attack: 1.2,
          decay: 2,
          sustain: 0.8,
          release: 3,
        },
        effects: {
          sends: { reverb: 0.3 },
          assignments: [
            {
              source: { kind: 'lfo', index: 0 },
              target: { kind: 'param', engine: 'wavetable', param: 'position' },
              depth: 0.3,
            },
          ],
        },
      },
      {
        name: 'Digital Pluck',
        performance: { arp: { on: true, mode: 'upDown', division: '1/16', octaves: 2 } },
        params: {
          position: 0.75,
          detune: 4,
          cutoff: 6000,
          res: 0.25,
          attack: 0.001,
          decay: 0.35,
          sustain: 0,
          release: 0.3,
        },
      },
      {
        name: 'Glass Lead',
        params: {
          position: 0.55,
          detune: 3,
          cutoff: 9000,
          res: 0.35,
          lfoRate: 5,
          lfoDepth: 0.05,
          attack: 0.02,
          decay: 0.6,
          release: 0.4,
        },
      },
    ],
  },
  {
    id: 'additive',
    label: 'Additive',
    synthDef: 'usyn-additive',
    voiceCap: 16,
    macro: { target: 'tilt', label: 'Tilt × (1 − mod)' },
    needs: [],
    bendRange: 2,
    params: [
      param('partials', 'Partials', 'source', {
        kind: 'int',
        min: 1,
        max: 32,
        default: 16,
        step: 1,
      }),
      param('stretch', 'Stretch', 'source', { min: 0, max: 0.05, default: 0, step: 0.0001 }),
      param('tilt', 'Tilt', 'tone', { min: 0, max: 3, default: 1, step: 0.01 }), // a_k = k^−tilt
      amount('evenLevel', 'Even Level', 'tone', 1),
      amount('shimmer', 'Shimmer', 'motion', 0),
      ...envelope({ attack: 0.02, decay: 0.3, sustain: 0.8, release: 0.4 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Organ',
        params: { partials: 9, tilt: 0.8, attack: 0.005, decay: 0.1, sustain: 1, release: 0.08 },
      },
      {
        name: 'Hollow Clarinet',
        params: {
          partials: 15,
          evenLevel: 0.05,
          shimmer: 0.05,
          attack: 0.04,
          decay: 0.2,
          sustain: 0.85,
          release: 0.15,
        },
      },
      {
        name: 'Shimmer Choir',
        // 50.4 says spread 0.5; spread is whole octaves (0-3) since #52.
        performance: { chord: { shape: 'triad', spread: 1 } },
        params: {
          partials: 24,
          tilt: 1.6,
          evenLevel: 0.7,
          stretch: 0.004,
          shimmer: 0.6,
          attack: 0.9,
          decay: 1,
          sustain: 0.85,
          release: 2,
        },
        effects: {
          inserts: [{ type: 'phaser', params: { rateHz: 0.15, depth: 0.6, mix: 0.4 } }],
          sends: { reverb: 0.5 },
        },
      },
    ],
  },
  {
    id: 'sampler',
    label: 'Sampler',
    synthDef: 'usyn-sampler',
    voiceCap: 16,
    macro: { target: 'cutoff', label: 'Cutoff +4 oct' },
    needs: ['sample'],
    bendRange: 2,
    params: [
      rootNote(),
      param('tune', 'Tune', 'source', { min: -24, max: 24, default: 0, step: 0.01, unit: 'st' }),
      // What plays is from Start to End of the sample; with Loop on, that stretch repeats (#114).
      amount('start', 'Start', 'source', 0),
      amount('end', 'End', 'source', 1),
      param('loop', 'Loop', 'source', { kind: 'toggle', min: 0, max: 1, default: 0, step: 1 }),
      cutoff(12_000),
      resonance(0),
      ...envelope({ attack: 0.002, decay: 0.5, sustain: 1, release: 0.2 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Tape Voice',
        params: { cutoff: 7000, res: 0.1, attack: 0.005, release: 0.3 },
      },
      {
        name: 'Looped Texture',
        params: {
          start: 0.3,
          loop: 1,
          cutoff: 4000,
          res: 0.2,
          attack: 0.4,
          sustain: 0.9,
          release: 1.5,
        },
      },
      {
        name: 'Low Drone',
        params: {
          tune: -12,
          start: 0.1,
          loop: 1,
          cutoff: 900,
          res: 0.3,
          attack: 1.5,
          release: 3,
        },
      },
    ],
  },
  {
    id: 'granular',
    label: 'Granular',
    synthDef: 'usyn-granular',
    voiceCap: 8,
    macro: { target: 'spray', label: 'Spray +0.5' },
    needs: ['sample'],
    bendRange: 2,
    params: [
      amount('position', 'Position', 'source', 0.3),
      rootNote(),
      param('density', 'Density', 'source', {
        min: 1,
        max: 200,
        default: 20,
        step: 0.1,
        curve: 'exp',
        unit: '/s',
      }),
      // Lock (#198): the grains start at the note's frequency times the ratio,
      // not at Density.
      param('lock', 'Lock', 'source', { kind: 'toggle', min: 0, max: 1, default: 0, step: 1 }),
      param('lockRatio', 'Lock Ratio', 'source', {
        min: 0.25,
        max: 4,
        default: 1,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      param('size', 'Grain Size', 'source', {
        min: 0.01,
        max: 0.5,
        default: 0.1,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      // Playhead drift as a multiple of real time (negative scans backwards).
      param('scan', 'Scan', 'motion', { min: -1, max: 1, default: 0, step: 0.001, unit: 'x' }),
      amount('spray', 'Spray', 'motion', 0.1),
      param('pitchJitter', 'Pitch Jitter', 'motion', {
        min: 0,
        max: 12,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      amount('spread', 'Spread', 'motion', 0.5),
      ...envelope({ attack: 0.3, decay: 0.5, sustain: 1, release: 1 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Cloud',
        params: {
          density: 40,
          size: 0.15,
          scan: 0.05,
          spray: 0.3,
          pitchJitter: 0.2,
          spread: 0.8,
          attack: 0.8,
          release: 2,
        },
      },
      {
        name: 'Frozen',
        params: {
          position: 0.45,
          density: 60,
          size: 0.25,
          spray: 0.02,
          spread: 0.4,
          attack: 0.5,
          release: 2.5,
        },
      },
      {
        name: 'Stutter',
        performance: { arp: { on: true, mode: 'random', division: '1/32', octaves: 1 } },
        params: {
          position: 0.2,
          density: 8,
          size: 0.06,
          scan: 0.5,
          spray: 0,
          spread: 0.2,
          attack: 0.005,
          release: 0.2,
        },
      },
    ],
  },
  {
    id: 'physical',
    label: 'Physical',
    synthDef: { byParam: 'model', defs: ['usyn-phys-string', 'usyn-phys-bar', 'usyn-phys-tube'] },
    voiceCap: 16,
    macro: { target: 'brightness', label: 'Brightness +0.5' },
    needs: [],
    bendRange: 2,
    params: [
      param('model', 'Model', 'source', {
        kind: 'choice',
        min: 0,
        max: 2,
        default: 0,
        step: 1,
        choices: ['String', 'Bar', 'Tube'],
        scope: 'noteOn',
      }),
      amount('material', 'Material', 'source', 0.5), // bar: harmonic → free-bar mode ratios
      amount('breath', 'Breath', 'source', 0.6), // tube
      amount('noise', 'Noise', 'source', 0.1),
      amount('brightness', 'Brightness', 'tone', 0.6),
      // The design's resonator "decay", renamed: `decay` is the ADSR's control.
      param('decayTime', 'Decay Time', 'tone', {
        min: 0.1,
        max: 10,
        default: 2,
        step: 0.01,
        curve: 'exp',
        unit: 's',
      }),
      amount('damping', 'Damping', 'tone', 0.3),
      ...envelope({ attack: 0.001, decay: 0.5, sustain: 1, release: 0.5 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Nylon Pluck',
        params: { model: 0, brightness: 0.45, decayTime: 3, damping: 0.4 },
        effects: { sends: { reverb: 0.25, delay: 0.2 } },
      },
      {
        name: 'Marimba',
        params: { model: 1, material: 0.3, brightness: 0.5, decayTime: 1.2, damping: 0.5 },
      },
      {
        name: 'Breathy Flute',
        params: {
          model: 2,
          breath: 0.7,
          noise: 0.35,
          brightness: 0.5,
          attack: 0.08,
          sustain: 0.9,
          release: 0.25,
        },
      },
    ],
  },
  {
    id: 'vowel',
    label: 'Vowel',
    synthDef: 'usyn-vowel',
    voiceCap: 16,
    macro: { target: 'vowel', label: 'Vowel +2' },
    needs: [],
    bendRange: 2,
    params: [
      // 0 a, 1 e, 2 i, 3 o, 4 u: the knob morphs between neighbours.
      param('vowel', 'Vowel', 'source', { min: 0, max: 4, default: 0, step: 0.01 }),
      param('size', 'Size', 'source', { min: -12, max: 12, default: 0, step: 0.01, unit: 'st' }),
      param('width', 'Width', 'tone', {
        min: 0.5,
        max: 4,
        default: 1,
        step: 0.01,
        curve: 'exp',
        unit: 'x',
      }),
      amount('bright', 'Bright', 'tone', 0.7),
      param('vibrato', 'Vibrato', 'motion', {
        min: 0,
        max: 100,
        default: 12,
        step: 0.1,
        unit: 'ct',
      }),
      param('vibRate', 'Vib Rate', 'motion', {
        min: 0.5,
        max: 12,
        default: 5.2,
        step: 0.01,
        curve: 'exp',
        unit: 'Hz',
      }),
      ...envelope({ attack: 0.06, decay: 0.4, sustain: 0.85, release: 0.35 }),
      level(),
      lag(),
    ],
    presets: [
      {
        name: 'Choir Ah',
        params: { vowel: 0, bright: 0.6, vibrato: 16, attack: 0.25, sustain: 0.9, release: 0.9 },
        effects: { sends: { reverb: 0.45 } },
      },
      {
        name: 'Ooh Pad',
        params: {
          vowel: 3.6,
          size: -2,
          width: 1.6,
          bright: 0.45,
          vibrato: 8,
          vibRate: 4.4,
          attack: 0.6,
          release: 1.4,
        },
        effects: { sends: { reverb: 0.5, delay: 0.15 } },
      },
      {
        name: 'Vox Lead',
        params: {
          vowel: 1.4,
          size: 3,
          width: 0.8,
          bright: 0.9,
          vibrato: 22,
          vibRate: 5.8,
          attack: 0.01,
          decay: 0.3,
          sustain: 0.75,
          release: 0.2,
        },
        effects: { sends: { delay: 0.25 } },
      },
    ],
  },
  {
    id: 'drum',
    label: 'Drum',
    synthDef: {
      byParam: 'piece',
      defs: DRUM_DEFS,
      // Kit: the key picks the piece, in every octave.
      byNote: { param: 'map', value: 0, byPitchClass: DRUM_KIT_MAP },
    },
    voiceCap: 16,
    macro: { target: 'punch', label: 'Punch +0.5' },
    needs: [],
    bendRange: 2,
    oneShot: true,
    params: [
      param('map', 'Map', 'source', {
        kind: 'choice',
        min: 0,
        max: 1,
        default: 0,
        step: 1,
        choices: ['Kit', 'Pitched'],
        scope: 'noteOn',
      }),
      // Pitched plays this piece on every key; Kit ignores it.
      param('piece', 'Piece', 'source', {
        kind: 'choice',
        min: 0,
        max: 5,
        default: 0,
        step: 1,
        choices: ['Kick', 'Snare', 'Hat', 'Open', 'Tom', 'Clap'],
        scope: 'noteOn',
      }),
      amount('punch', 'Punch', 'source', 0.5),
      param('kickTune', 'Kick Tune', 'tone', {
        min: -24,
        max: 24,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      param('snareTune', 'Snare Tune', 'tone', {
        min: -24,
        max: 24,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      param('hatTune', 'Hat Tune', 'tone', {
        min: -24,
        max: 24,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      param('openTune', 'Open Tune', 'tone', {
        min: -24,
        max: 24,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      param('tomTune', 'Tom Tune', 'tone', {
        min: -24,
        max: 24,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      param('clapTune', 'Clap Tune', 'tone', {
        min: -24,
        max: 24,
        default: 0,
        step: 0.01,
        unit: 'st',
      }),
      param('kickDecay', 'Kick Decay', 'env', {
        min: 0.02,
        max: 3,
        default: 0.35,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('snareDecay', 'Snare Decay', 'env', {
        min: 0.02,
        max: 2,
        default: 0.2,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('hatDecay', 'Hat Decay', 'env', {
        min: 0.02,
        max: 1,
        default: 0.05,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('openDecay', 'Open Decay', 'env', {
        min: 0.02,
        max: 3,
        default: 0.4,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('tomDecay', 'Tom Decay', 'env', {
        min: 0.02,
        max: 3,
        default: 0.3,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('clapDecay', 'Clap Decay', 'env', {
        min: 0.02,
        max: 2,
        default: 0.25,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      level(),
      lag(),
    ],
    presets: [
      { name: 'Box Kit', params: { punch: 0.6, kickDecay: 0.45, openDecay: 0.5, tomDecay: 0.35 } },
      {
        name: 'Tight Kit',
        params: {
          punch: 0.8,
          kickTune: 4,
          kickDecay: 0.18,
          snareTune: 3,
          snareDecay: 0.12,
          hatDecay: 0.03,
          openDecay: 0.18,
          tomTune: 5,
          tomDecay: 0.16,
          clapDecay: 0.12,
        },
        effects: { sends: { drive: 0.2 } },
      },
      {
        name: 'Sub Kick Bass',
        params: { map: 1, piece: 0, punch: 0.3, kickDecay: 1.2 },
      },
    ],
  },
  {
    id: 'organ',
    label: 'Organ',
    synthDef: 'usyn-organ',
    voiceCap: 16,
    macro: { target: 'vibrato', label: 'Vibrato +0.5' },
    needs: [],
    bendRange: 2,
    params: [
      // The nine drawbars in console order, by footage (defs/organ.ts).
      amount('draw1', "16'", 'source', 1),
      amount('draw2', "5 1/3'", 'source', 1),
      amount('draw3', "8'", 'source', 1),
      amount('draw4', "4'", 'source', 0),
      amount('draw5', "2 2/3'", 'source', 0),
      amount('draw6', "2'", 'source', 0),
      amount('draw7', "1 3/5'", 'source', 0),
      amount('draw8', "1 1/3'", 'source', 0),
      amount('draw9', "1'", 'source', 0),
      amount('click', 'Click', 'tone', 0.3),
      amount('vibrato', 'Vibrato', 'motion', 0),
      ...envelope({ attack: 0.003, decay: 0.05, sustain: 1, release: 0.04 }),
      level(),
      lag(),
    ],
    presets: [
      {
        // 88 8000 000 and a slow rotor.
        name: 'Jazz Trio',
        params: { click: 0.45 },
        effects: { inserts: [{ type: 'rotary', params: { speed: 0 } }], sends: { reverb: 0.15 } },
      },
      {
        // Every bar out, the rotor fast.
        name: 'Full Gospel',
        params: {
          draw1: 1,
          draw2: 1,
          draw3: 1,
          draw4: 1,
          draw5: 1,
          draw6: 1,
          draw7: 1,
          draw8: 1,
          draw9: 1,
          click: 0.2,
          level: -4,
        },
        effects: {
          inserts: [{ type: 'rotary', params: { speed: 1, depth: 0.8 } }],
          sends: { reverb: 0.25, drive: 0.04 },
        },
      },
      {
        // 00 8400 020: flutes, no click, a little vibrato.
        name: 'Soft Flutes',
        params: {
          draw1: 0,
          draw2: 0,
          draw3: 1,
          draw4: 0.5,
          draw5: 0,
          draw6: 0,
          draw7: 0,
          draw8: 0.25,
          draw9: 0,
          click: 0,
          vibrato: 0.25,
          attack: 0.02,
          release: 0.12,
        },
        effects: {
          inserts: [{ type: 'rotary', params: { speed: 0, depth: 0.4 } }],
          sends: { reverb: 0.35 },
        },
      },
    ],
  },
  {
    id: 'fm4',
    label: 'FM 4',
    synthDef: { byParam: 'algorithm', defs: FM4_DEFS },
    voiceCap: 16,
    macro: { target: 'feedback', label: 'Feedback +0.5' },
    needs: [],
    bendRange: 2,
    params: [
      // The routing (defs/fm4.ts): a new note takes it, a held one keeps its own.
      param('algorithm', 'Algorithm', 'source', {
        kind: 'choice',
        min: 0,
        max: 7,
        default: 0,
        step: 1,
        choices: ['1', '2', '3', '4', '5', '6', '7', '8'],
        scope: 'noteOn',
      }),
      amount('feedback', 'Feedback', 'source', 0), // operator 4's own
      param('ratio1', 'Ratio 1', 'tone', {
        min: 0.25,
        max: 16,
        default: 1,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      param('ratio2', 'Ratio 2', 'tone', {
        min: 0.25,
        max: 16,
        default: 1,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      param('ratio3', 'Ratio 3', 'tone', {
        min: 0.25,
        max: 16,
        default: 1,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      param('ratio4', 'Ratio 4', 'tone', {
        min: 0.25,
        max: 16,
        default: 1,
        step: 0.001,
        curve: 'exp',
        unit: 'x',
      }),
      amount('level1', 'Level 1', 'tone', 1),
      amount('level2', 'Level 2', 'tone', 0.3),
      amount('level3', 'Level 3', 'tone', 0),
      amount('level4', 'Level 4', 'tone', 0),
      // Each operator's own envelope, under the voice's ADSR: up, then down to silence;
      // at the top of Decay (30 s) the level holds.
      param('attack1', 'Attack 1', 'env', {
        min: 0.001,
        max: 5,
        default: 0.001,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('attack2', 'Attack 2', 'env', {
        min: 0.001,
        max: 5,
        default: 0.001,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('attack3', 'Attack 3', 'env', {
        min: 0.001,
        max: 5,
        default: 0.001,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('attack4', 'Attack 4', 'env', {
        min: 0.001,
        max: 5,
        default: 0.001,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('decay1', 'Decay 1', 'env', {
        min: 0.01,
        max: 30,
        default: 30,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('decay2', 'Decay 2', 'env', {
        min: 0.01,
        max: 30,
        default: 30,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('decay3', 'Decay 3', 'env', {
        min: 0.01,
        max: 30,
        default: 30,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      param('decay4', 'Decay 4', 'env', {
        min: 0.01,
        max: 30,
        default: 30,
        step: 0.001,
        curve: 'exp',
        unit: 's',
      }),
      ...envelope({ attack: 0.002, decay: 0.3, sustain: 1, release: 0.3 }),
      level(),
      lag(),
    ],
    presets: [
      {
        // Two pairs: a bell-like tine over a soft body.
        name: 'Tine Piano',
        params: {
          algorithm: 4,
          ratio2: 14,
          level2: 0.25,
          decay2: 0.25,
          level3: 0.8,
          level4: 0.2,
          decay4: 1.5,
          decay1: 4,
          decay3: 5,
          release: 0.5,
        },
        effects: { sends: { reverb: 0.2 } },
      },
      {
        // A chain with feedback at the top: the stack opens as the note starts.
        name: 'Brass Stack',
        params: {
          algorithm: 0,
          feedback: 0.6,
          level2: 0.35,
          attack2: 0.08,
          level3: 0.2,
          attack3: 0.12,
          level4: 0.15,
          attack: 0.04,
          release: 0.2,
        },
      },
      {
        // One modulator at an uneven ratio into three carriers.
        name: 'Glass Bells',
        params: {
          algorithm: 5,
          ratio2: 2,
          ratio3: 4,
          ratio4: 3.5,
          level2: 0.6,
          level3: 0.4,
          level4: 0.35,
          decay1: 6,
          decay2: 4,
          decay3: 2.5,
          decay4: 5,
          sustain: 0.6,
          release: 3,
        },
        effects: { sends: { reverb: 0.45, delay: 0.15 } },
      },
    ],
  },
]

export function getEngine(id: EngineId): EngineDef {
  const engine = ENGINES.find((candidate) => candidate.id === id)
  if (!engine) throw new Error(`unknown engine: ${id}`)
  return engine
}

export function defaultParams(engine: EngineDef): Record<string, number> {
  return Object.fromEntries(engine.params.map((p) => [p.id, p.default]))
}

/**
 * A value as the engine will hold it: clamped into the param's range, and
 * rounded for `int`, `toggle` and `choice` params (which hold whole steps).
 */
export function clampParam(param: ParamDef, value: number): number {
  const clamped = Math.min(param.max, Math.max(param.min, value))
  return param.kind === 'continuous' ? clamped : Math.round(clamped)
}

export function isEngineId(value: unknown): value is EngineId {
  return (ENGINE_IDS as readonly unknown[]).includes(value)
}

/** A preset's full param set: its overrides on top of the engine defaults. */
export function presetParams(engine: EngineDef, preset: PresetDef): Record<string, number> {
  return { ...defaultParams(engine), ...preset.params }
}

/** A preset's full performance block: its changes on top of the defaults (50.4). */
export function presetPerformance(preset: PresetDef): PerformanceBlock {
  return preset.performance
    ? applyPerformancePatch(DEFAULT_PERFORMANCE, preset.performance)
    : DEFAULT_PERFORMANCE
}

/** Every SynthDef the engine needs installed. */
export function synthDefNames(engine: EngineDef): readonly string[] {
  return typeof engine.synthDef === 'string'
    ? [engine.synthDef]
    : [...new Set(engine.synthDef.defs)]
}

/**
 * The SynthDef a new note on this engine uses. A selector value is rounded and
 * clamped onto the def list (unset or non-finite → the selector's default), so a
 * stray value still plays something instead of `/s_new`-ing an undefined def.
 */
export function synthDefFor(
  engine: EngineDef,
  params: Readonly<Record<string, number>>,
  note?: number,
): string {
  if (typeof engine.synthDef === 'string') return engine.synthDef
  const { byParam, defs, byNote } = engine.synthDef
  if (
    byNote &&
    note !== undefined &&
    Math.round(params[byNote.param] ?? Number.NaN) === byNote.value
  ) {
    const piece = byNote.byPitchClass[((Math.round(note) % 12) + 12) % 12]
    const def = piece === undefined ? undefined : defs[piece]
    if (def !== undefined) return def
  }
  const fallback = engine.params.find((p) => p.id === byParam)?.default ?? 0
  const raw = params[byParam]
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
  const def = defs[Math.min(Math.max(Math.round(value), 0), defs.length - 1)]
  if (def === undefined) throw new Error(`engine '${engine.id}' has no SynthDef for ${byParam}`)
  return def
}
