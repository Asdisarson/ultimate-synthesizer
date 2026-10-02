/**
 * Param math: where a value sits on its knob (0..1) and back, and the values a
 * param may hold — clamped into its range, on its step grid. `exp` params
 * travel geometrically, so equal knob travel is an equal ratio (an octave of
 * cutoff is the same turn anywhere on the dial). How a value reads (Hz↔kHz,
 * ms↔s, dB, %, st) is param-display.ts.
 */
import type { ParamDef } from '@usyn/sc-core/engines'

/** The fields the math reads, so a test can describe a range no catalog param has. */
export type ParamRange = Pick<ParamDef, 'kind' | 'curve' | 'min' | 'max' | 'default' | 'step'>

function clamp01(norm: number): number {
  if (!Number.isFinite(norm)) return 0
  return Math.min(1, Math.max(0, norm))
}

/** An `exp` range starting at or below zero has no logarithm to travel along. */
function assertMappable(param: ParamRange): void {
  if (!(param.max > param.min)) {
    throw new RangeError(`a param range needs max > min (got ${param.min}..${param.max})`)
  }
  if (param.curve === 'exp' && !(param.min > 0)) {
    throw new RangeError(`an exp param needs min > 0 (got min ${param.min})`)
  }
}

/** The value's position on the knob, 0..1 — geometric for `exp` params. Non-finite → 0. */
export function toNorm(param: ParamRange, value: number): number {
  assertMappable(param)
  if (!Number.isFinite(value)) return 0
  if (param.curve === 'exp') {
    if (value <= param.min) return 0
    return clamp01(Math.log(value / param.min) / Math.log(param.max / param.min))
  }
  return clamp01((value - param.min) / (param.max - param.min))
}

/** The value at a knob position (clamped to 0..1; non-finite → the bottom). Both ends are exact. */
export function fromNorm(param: ParamRange, norm: number): number {
  assertMappable(param)
  const at = clamp01(norm)
  if (at === 0) return param.min
  if (at === 1) return param.max
  if (param.curve === 'exp') return param.min * (param.max / param.min) ** at
  return param.min + (param.max - param.min) * at
}

/** Inside the range; a non-finite value reads as the default (never NaN). */
export function clampValue(param: ParamRange, value: number): number {
  if (!Number.isFinite(value)) return param.default
  return Math.min(param.max, Math.max(param.min, value))
}

/** Decimal places of a step or bound, so a snapped value can drop the float drift. */
function decimals(n: number): number {
  for (let places = 0; places < 12; places++) {
    const scaled = n * 10 ** places
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9) return places
  }
  return 12
}

/**
 * A value as the param holds it: clamped, then snapped to the step grid counted
 * from `min` (int, toggle and choice params to whole numbers). `max` stays
 * reachable when the grid steps past it.
 */
export function quantize(param: ParamRange, value: number): number {
  const clamped = clampValue(param, value)
  if (param.kind !== 'continuous') return Math.round(clamped)
  if (!(param.step > 0)) return clamped
  const steps = Math.round((clamped - param.min) / param.step)
  const places = Math.max(decimals(param.step), decimals(param.min))
  const snapped = Number((param.min + steps * param.step).toFixed(places))
  return Math.min(param.max, snapped)
}
