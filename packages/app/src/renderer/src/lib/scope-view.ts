/**
 * The display slot's pure maths (#38): a frame's spectrum on a log-frequency
 * axis, its smoothing, the scope's trigger, and the pacing of canvas draws.
 * The FFT itself is sc-core's (`@usyn/sc-core/dsp`).
 */
import { type FrameSpectrum, SPECTRUM_FLOOR_DB } from '@usyn/sc-core/dsp'

export const SPECTRUM_MIN_HZ = 20
export const SPECTRUM_MAX_HZ = 20_000
/** The level axis: the top is full scale, the bottom is drawn as nothing. */
export const SPECTRUM_TOP_DB = 0
export const SPECTRUM_BOTTOM_DB = -96
/** How fast a column falls once its level drops (it rises at once). */
export const SPECTRUM_FALL_DB_PER_S = 60
/** Samples the scope shows: ≈ 21 ms at 48 kHz, half the frame, so a trigger has room. */
export const SCOPE_SPAN = 1024
/** The least time between two draws: every frame of a ≤ 30 Hz stream, never faster. */
export const DRAW_INTERVAL_MS = 30
/** Under `prefers-reduced-motion`: a few calm updates a second, no smoothing. */
export const REDUCED_MOTION_INTERVAL_MS = 250

const LOG_SPAN = Math.log(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ)

/** The frequency at column `x` (fractional allowed) of `columns`, log-spaced 20 Hz … 20 kHz. */
export function columnHz(x: number, columns: number): number {
  const at = columns > 1 ? x / (columns - 1) : 0
  return SPECTRUM_MIN_HZ * Math.exp(at * LOG_SPAN)
}

/**
 * The spectrum as `columns` levels in dB, log-spaced: each column takes the
 * loudest bin inside its band; a band narrower than a bin (the low end) reads
 * the level interpolated between the bins around its centre. Above Nyquist:
 * the floor. Writes into `out` when it is given (and the right length).
 */
export function spectrumColumns(
  spectrum: FrameSpectrum,
  columns: number,
  out?: Float32Array,
): Float32Array {
  const target = out && out.length === columns ? out : new Float32Array(columns)
  const { db, binHz } = spectrum
  const last = db.length - 1
  for (let x = 0; x < columns; x++) {
    const lo = columnHz(x - 0.5, columns) / binHz
    const hi = columnHz(x + 0.5, columns) / binHz
    const first = Math.ceil(lo)
    const end = Math.min(last, Math.floor(hi))
    let level = SPECTRUM_FLOOR_DB
    if (first <= end) {
      for (let k = Math.max(1, first); k <= end; k++) level = Math.max(level, db[k] as number)
    } else {
      const centre = columnHz(x, columns) / binHz
      if (centre < last) {
        const k = Math.floor(centre)
        const t = centre - k
        level = (db[k] as number) * (1 - t) + (db[k + 1] as number) * t
      }
    }
    target[x] = level
  }
  return target
}

/**
 * Peak-style smoothing: a column rises to a louder frame at once and falls
 * at `fallDbPerS`, never below the new frame. Nothing to smooth from (no
 * previous frame, or one of another width): the new frame as it is.
 */
export function smoothColumns(
  prev: Float32Array | null,
  next: Float32Array,
  dtMs: number,
  fallDbPerS = SPECTRUM_FALL_DB_PER_S,
): Float32Array {
  if (!prev || prev.length !== next.length) return next.slice()
  const fall = (fallDbPerS * Math.max(0, dtMs)) / 1000
  const out = new Float32Array(next.length)
  for (let i = 0; i < next.length; i++) {
    out[i] = Math.max(next[i] as number, (prev[i] as number) - fall)
  }
  return out
}

/**
 * The scope's trigger: the latest rising zero crossing that leaves `span`
 * samples after it, so the trace is as fresh as it can be and a steady tone
 * stands still. A crossing counts only once the signal has been below
 * −hysteresis since the last one (a quarter of the frame's peak), so wiggles
 * around zero on a falling slope never trigger. −1 when nothing triggers
 * (silence, DC): the caller free-runs.
 */
export function findTrigger(samples: ArrayLike<number>, span: number): number {
  const limit = samples.length - span
  if (limit < 1) return -1
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i] as number))
  if (!(peak > 1e-12)) return -1
  const hysteresis = peak * 0.25
  let armed = false
  let found = -1
  for (let i = 0; i <= limit; i++) {
    const v = samples[i] as number
    if (v < -hysteresis) armed = true
    else if (armed && v >= 0 && i > 0) {
      found = i
      armed = false
    }
  }
  return found
}

/** The scope's auto-gain stops here (−60 dBFS): anything quieter is drawn at that gain, small. */
export const SCOPE_MIN_PEAK = 0.001

/**
 * The scope's gain for `span` samples from `start`: 1 / their peak, so the
 * trace fills the screen whatever the master level — but never more than
 * 1 / SCOPE_MIN_PEAK, so silence and hiss stay a flat line.
 */
export function scopeGain(samples: ArrayLike<number>, start: number, span: number): number {
  return 1 / Math.max(scopePeak(samples, start, span), SCOPE_MIN_PEAK)
}

/** The largest |sample| of `span` samples from `start` — the trace's true peak, however quiet. */
export function scopePeak(samples: ArrayLike<number>, start: number, span: number): number {
  let peak = 0
  const end = Math.min(samples.length, start + span)
  for (let i = Math.max(0, start); i < end; i++)
    peak = Math.max(peak, Math.abs(samples[i] as number))
  return peak
}

/** The quietest level the scope labels (−90 dBFS, the master fader's floor). */
const SCOPE_SILENCE_DB = -90
export const SCOPE_SILENCE_PEAK = 10 ** (SCOPE_SILENCE_DB / 20)

/**
 * The scope trace's label: its peak in whole dBFS — even where the auto-gain
 * has stopped (−60 dBFS) and the trace is drawn small — or "silent" once that
 * rounds below −90 dBFS (#33).
 */
export function scopeLabel(peak: number): string {
  const db = peak > 0 ? Math.round(20 * Math.log10(peak)) : Number.NEGATIVE_INFINITY
  if (db < SCOPE_SILENCE_DB) return 'silent'
  return `peak ${db < 0 ? `−${-db}` : db} dBFS`
}

export interface DrawPacer {
  /** May a draw run at `now`? */
  due(now: number, reducedMotion: boolean): boolean
  /** How long from `now` until one may (0: now). */
  wait(now: number, reducedMotion: boolean): number
  drew(now: number): void
}

/** Throttles the canvas: one draw per DRAW_INTERVAL_MS at most (REDUCED_MOTION_INTERVAL_MS reduced). */
export function createDrawPacer(): DrawPacer {
  let last = Number.NEGATIVE_INFINITY
  const interval = (reduced: boolean) => (reduced ? REDUCED_MOTION_INTERVAL_MS : DRAW_INTERVAL_MS)
  return {
    due: (now, reduced) => now - last >= interval(reduced),
    wait: (now, reduced) => Math.max(0, last + interval(reduced) - now),
    drew: (now) => {
      last = now
    },
  }
}
