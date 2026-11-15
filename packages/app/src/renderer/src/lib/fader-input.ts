/**
 * How a finger moves a level fader on the control surface (#110), pure so it
 * runs without a DOM. The Mac's faders are native range inputs and stay so;
 * on the surface a fader is its own element with a relative drag — the finger
 * moves the value from where it is, nothing jumps to the finger — with the
 * knobs' travel and sideways fine (lib/knob-input.ts: `TOUCH_PROFILE`, the
 * full range in 320 px, slowed by how far the finger is off the fader's
 * line). The drag itself is a `DragGesture` on the horizontal; this module
 * keeps the value it moves.
 */

import { MASTER_MAX_DB, MASTER_MIN_DB } from './meter.js'

/** A fader's range: dB for the level faders, in `step` steps. */
export interface FaderRange {
  readonly min: number
  readonly max: number
  readonly step: number
}

/** The level faders' range: the master's, −90…+6 dB in half-dB steps (as their native ranges). */
export const LEVEL_FADER: FaderRange = { min: MASTER_MIN_DB, max: MASTER_MAX_DB, step: 0.5 }

const ARROW_STEPS = 1
const PAGE_STEPS = 10

function snap(range: FaderRange, value: number): number {
  const steps = Math.round((value - range.min) / range.step)
  const snapped = range.min + steps * range.step
  // Steps like 0.5 are exact in binary; a step like 0.1 is not.
  const decimals = (String(range.step).split('.')[1] ?? '').length
  return Math.min(range.max, Math.max(range.min, Number(snapped.toFixed(decimals))))
}

/** `value` on the step grid and inside the range. */
export function snapFader(range: FaderRange, value: number): number {
  return snap(range, value)
}

/**
 * The fader's unrounded position across one drag, so moves smaller than a step
 * add up instead of rounding back each time. A value that changed elsewhere
 * since the last move (a double-tap reset, a key, another screen) starts the
 * position again from that value.
 */
export class FaderTracker {
  readonly #range: FaderRange
  #position = 0
  #value = Number.NaN

  constructor(range: FaderRange) {
    this.#range = range
  }

  /** The value `by` of the travel (a share of the range) further along from `value`. */
  move(value: number, by: number): number {
    const { min, max } = this.#range
    if (value !== this.#value) this.#position = (value - min) / (max - min)
    this.#position = Math.min(1, Math.max(0, this.#position + by))
    this.#value = snap(this.#range, min + this.#position * (max - min))
    return this.#value
  }
}

/** The KeyboardEvent fields a fader reads. */
export interface FaderKey {
  readonly key: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
}

/**
 * The value a key moves a fader to, or null for a key it leaves to the page:
 * arrows ±1 step, PageUp/PageDown ±10 steps, Home/End to the ends, as a
 * native range does.
 */
export function faderKeyValue(range: FaderRange, value: number, event: FaderKey): number | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  const by = (steps: number) => snap(range, value + steps * range.step)
  switch (event.key) {
    case 'ArrowUp':
    case 'ArrowRight':
      return by(ARROW_STEPS)
    case 'ArrowDown':
    case 'ArrowLeft':
      return by(-ARROW_STEPS)
    case 'PageUp':
      return by(PAGE_STEPS)
    case 'PageDown':
      return by(-PAGE_STEPS)
    case 'Home':
      return range.min
    case 'End':
      return range.max
    default:
      return null
  }
}
