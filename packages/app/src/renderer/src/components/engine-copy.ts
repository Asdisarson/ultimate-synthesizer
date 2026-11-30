/**
 * Presentation-only facts about each engine that the catalog doesn't carry:
 * a one-line description for the panel header, and how far the mod wheel
 * pushes the macro target (drawn as the ring around that knob).
 */
import { type EngineDef, type EngineId, toNorm } from '@usyn/sc-core/engines'

export const ENGINE_DESCRIPTIONS: Readonly<Record<EngineId, string>> = {
  subtractive: 'A stack of detuned oscillators and a sub, shaped by a resonant low-pass filter.',
  fm: 'A feedback modulator bends a sine carrier, with its own decaying index.',
  wavetable: 'Sweeps through eight single-cycle tables, from pure sine to formant.',
  additive: 'Up to 32 sine partials, with tilt, stretch and shimmer.',
  sampler: 'Plays a sample across the keyboard, tuned from its root note.',
  granular: 'Clouds of short grains read from a sample.',
  physical: 'Plucked strings, struck bars and blown tubes.',
  fm4: 'Four sine operators in eight routings, each with its own ratio, level and envelope.',
  organ: 'Nine drawbars of sine partials and a key click; its presets carry the rotary speaker.',
  drum: 'Six drum pieces that ring out by themselves: a kit across the keys, or one piece in pitch.',
  vowel: 'Three formant peaks on one pitch, morphing through a, e, i, o, u.',
}

const OCTAVES_TO_NORM = (engine: EngineDef, octaves: number) => {
  const cutoff = engine.params.find((p) => p.id === 'cutoff')
  return cutoff ? octaves / Math.log2(cutoff.max / cutoff.min) : 0
}

/**
 * The knob positions the full mod wheel spans for the engine's macro target,
 * from the current value: [from, to] in 0..1 (to may be below from).
 */
export function macroReach(engine: EngineDef, value: number): [number, number] {
  const param = engine.params.find((p) => p.id === engine.macro.target)
  if (!param) return [0, 0]
  const from = toNorm(param, value)
  const span: Record<EngineId, number> = {
    subtractive: OCTAVES_TO_NORM(engine, 4),
    sampler: OCTAVES_TO_NORM(engine, 4),
    fm: 8 / (param.max - param.min),
    wavetable: 0.5,
    granular: 0.5,
    physical: 0.5,
    vowel: 2 / (param.max - param.min),
    drum: 0.5,
    organ: 0.5,
    fm4: 0.5,
    additive: -from, // tilt × (1 − mod): the wheel flattens the tilt to zero
  }
  return [from, Math.min(1, Math.max(0, from + span[engine.id]))]
}
