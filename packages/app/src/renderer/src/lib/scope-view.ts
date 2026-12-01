/**
 * The display slot's pure maths (#38): a frame's spectrum on a log-frequency
 * axis, its smoothing, the scope's trigger, and the pacing of canvas draws.
 * The FFT itself is sc-core's (`@usyn/sc-core/dsp`).
 */
import { type FrameSpectrum, SPECTRUM_FLOOR_DB } from '@usyn/sc-core/dsp'
import { noteName } from './param-display.js'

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

/** How many cycles a note-locked trace shows. */
export const LOCK_CYCLES = 2
/** A period counts only when the frame repeats this well at it (1 = exactly): noise and drums don't. */
export const LOCK_MIN_CLARITY = 0.8
/** Of the repeats found, the first within this share of the best is the period (not a multiple of it). */
const LOCK_FIRST_PEAK_SHARE = 0.9
/**
 * A hard-synced saw whose slave runs near a whole multiple of the note repeats
 * almost as well at the slave's period as at the note's, and the first strong
 * repeat is then the slave's. The note's period (a whole multiple of it) is
 * taken instead when it repeats clearly better: the shorter one misses by
 * more than SYNC_MIN_MISS, the longer by under a third of that. A plain bright
 * wave never qualifies: its period misses by far less, also between samples
 * (the tests' band-limited saws). Under SYNC_MIN_PERIOD samples nothing is
 * told apart, and the slave's period stands (a synced note above about C6).
 */
const SYNC_MIN_MISS = 0.015
const SYNC_MIN_PERIOD = 8
const SYNC_MAX_MULTIPLE = 8

/**
 * The period of a steady tone in `samples`, in samples (fractional), or null:
 * silence, no clear pitch (noise, a drum), or a period over a third of the
 * frame — LOCK_CYCLES of it and one more to find a stable start must fit.
 * Measured from the sound itself (the normalised square difference function,
 * McLeod and Wyvill's NSDF), so it follows whatever plays: transpose, a bend,
 * MIDI, the MCP's notes. Its first strong peak, refined between samples.
 */
export function findPeriod(samples: ArrayLike<number>): number | null {
  const n = samples.length
  const maxLag = Math.floor(n / (LOCK_CYCLES + 1))
  if (maxLag < 4) return null
  // Silence, or a frame a blown-up filter left non-finite: nothing to measure.
  const peak = scopePeak(samples, 0, n)
  if (!(peak >= SCOPE_SILENCE_PEAK) || !Number.isFinite(peak)) return null
  // One lag past the range, so a peak at its edge is told from a rise still going.
  // The energy of each lag's two overlapping stretches from one running sum of
  // squares, so the loop over lags is one product per sample pair.
  // Around its own mean: an offset wave (a narrow pulse) repeats as clearly as any.
  const x = Float64Array.from(samples)
  let mean = 0
  for (let i = 0; i < n; i++) mean += x[i] as number
  mean /= n
  for (let i = 0; i < n; i++) x[i] = (x[i] as number) - mean
  const squares = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) squares[i + 1] = (squares[i] as number) + (x[i] as number) ** 2
  const total = squares[n] as number
  const nsdf = new Float64Array(maxLag + 2)
  for (let lag = 0; lag < nsdf.length; lag++) {
    let product = 0
    for (let i = 0, j = lag; j < n; i++, j++) product += (x[i] as number) * (x[j] as number)
    const energy = (squares[n - lag] as number) + total - (squares[lag] as number)
    nsdf[lag] = energy > 0 ? (2 * product) / energy : 0
  }
  // The peak of each positive stretch after the first dip below zero.
  const peaks: number[] = []
  let lag = 1
  while (lag <= maxLag && (nsdf[lag] as number) > 0) lag += 1
  while (lag <= maxLag) {
    // `!(> 0)`, never `<= 0`: a NaN must move the scan on, not hold it forever.
    while (lag <= maxLag && !((nsdf[lag] as number) > 0)) lag += 1
    let best = -1
    while (lag <= maxLag && (nsdf[lag] as number) > 0) {
      if (best < 0 || (nsdf[lag] as number) > (nsdf[best] as number)) best = lag
      lag += 1
    }
    // A stretch cut off by the range is a peak only if it had turned down by then.
    if (best > 0 && (nsdf[best] as number) >= (nsdf[best + 1] as number)) peaks.push(best)
  }
  // Each peak refined by a parabola through it and its neighbours: the period
  // between samples, and its height there — an edge half a sample off must not
  // make a period look worse than its double.
  const refined = peaks.map((peak) => {
    const before = nsdf[peak - 1] as number
    const at = nsdf[peak] as number
    const after = nsdf[peak + 1] as number
    const curve = before - 2 * at + after
    const shift = curve < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (before - after)) / curve)) : 0
    return { lag: peak + shift, height: at - 0.25 * (before - after) * shift }
  })
  let top = 0
  for (const peak of refined) top = Math.max(top, peak.height)
  if (top < LOCK_MIN_CLARITY) return null
  const first = refined.find((peak) => peak.height >= top * LOCK_FIRST_PEAK_SHARE)
  if (!first) return null
  let period = first.lag
  const miss = 1 - first.height
  if (period >= SYNC_MIN_PERIOD && miss > SYNC_MIN_MISS) {
    for (let multiple = 2; multiple <= SYNC_MAX_MULTIPLE; multiple++) {
      const want = first.lag * multiple
      const longer = refined.find((peak) => Math.abs(peak.lag - want) < multiple + 1)
      if (longer && 1 - longer.height < miss / 3) {
        period = longer.lag
        break
      }
    }
  }
  return period <= maxLag ? period : null
}

/**
 * Where a note-locked trace of `span` samples starts: the rising zero crossing
 * that follows the deepest point of the frame's last whole period, so a wave
 * with several crossings a cycle (hard sync, FM) starts at the same one every
 * frame. Moved a period back when it would leave fewer than `span` samples.
 */
export function findLockedStart(samples: ArrayLike<number>, period: number, span: number): number {
  const limit = Math.max(0, samples.length - Math.ceil(span))
  const step = Math.max(1, Math.round(period))
  const from = Math.max(0, limit - step)
  let low = from
  for (let i = from; i <= limit; i++) {
    if ((samples[i] as number) < (samples[low] as number)) low = i
  }
  let start = low
  for (let i = low + 1; i < Math.min(samples.length, low + step); i++) {
    if ((samples[i] as number) >= 0 && (samples[i - 1] as number) < 0) {
      start = i
      break
    }
  }
  while (start > limit) start -= step
  return Math.max(0, start)
}

/** How many samples each side the trace's interpolation reads (a Lanczos window). */
const SINC_REACH = 4

/**
 * The signal between its samples (#211): band-limited interpolation, a sinc
 * under a Lanczos window, so the few samples of a high note's cycle draw as
 * the curve they stand for and not as straight segments. `position` is in
 * samples, fractional; outside the array reads as silence.
 */
export function sampleBetween(samples: ArrayLike<number>, position: number): number {
  const base = Math.floor(position)
  const offset = position - base
  if (offset === 0) return (samples[base] as number | undefined) ?? 0
  let sum = 0
  for (let k = -SINC_REACH + 1; k <= SINC_REACH; k++) {
    const sample = samples[base + k] as number | undefined
    if (sample === undefined) continue
    const x = Math.PI * (offset - k)
    sum += sample * ((Math.sin(x) / x) * (Math.sin(x / SINC_REACH) / (x / SINC_REACH)))
  }
  return sum
}

/** The note a pitch is nearest, and how far off it is: "A3 +4 ct" (A4 = 440 Hz). */
export function tunerLabel(hz: number): string {
  const midi = 69 + 12 * Math.log2(hz / 440)
  const note = Math.round(midi)
  const cents = Math.round((midi - note) * 100)
  const off = cents === 0 ? '±0' : cents > 0 ? `+${cents}` : `−${-cents}`
  return `${noteName(note)} ${off} ct`
}

/** Where on the spectrum's log axis `x` of `width` pixels sits, in Hz. */
export function spectrumHzAt(x: number, width: number): number {
  return SPECTRUM_MIN_HZ * Math.exp((Math.min(1, Math.max(0, x / width)) || 0) * LOG_SPAN)
}

/** How long a column's highest level stands on the spectrum, and how fast it falls after. */
export const SPECTRUM_PEAK_HOLD_MS = 1500
export const SPECTRUM_PEAK_FALL_DB_PER_S = 24

/** A spectrum's held peaks: per column, the level and when it was reached. */
export interface SpectrumPeaks {
  readonly levels: Float32Array
  readonly at: Float64Array
}

/**
 * The peak line (#211): each column keeps its highest level for
 * SPECTRUM_PEAK_HOLD_MS, then falls at SPECTRUM_PEAK_FALL_DB_PER_S until the
 * spectrum meets it again. A new size starts over.
 */
export function holdSpectrumPeaks(
  peaks: SpectrumPeaks | null,
  columns: ArrayLike<number>,
  now: number,
  elapsedMs: number,
): SpectrumPeaks {
  const count = columns.length
  const held =
    peaks && peaks.levels.length === count
      ? peaks
      : { levels: new Float32Array(count).fill(SPECTRUM_BOTTOM_DB), at: new Float64Array(count) }
  const fall = (SPECTRUM_PEAK_FALL_DB_PER_S * Math.max(0, elapsedMs)) / 1000
  for (let i = 0; i < count; i++) {
    const level = columns[i] as number
    if (level >= (held.levels[i] as number)) {
      held.levels[i] = level
      held.at[i] = now
    } else if (now - (held.at[i] as number) > SPECTRUM_PEAK_HOLD_MS) {
      held.levels[i] = Math.max(level, (held.levels[i] as number) - fall)
    }
  }
  return held
}

/** The locked trace's part of the label: how much it shows and of what pitch. */
export function lockLabel(hz: number): string {
  return `${LOCK_CYCLES} cycles · ${hzLabel(hz)} · ${tunerLabel(hz)}`
}

/** A frequency as the scope's labels show it: whole Hz, or kHz to two decimals. */
export function hzLabel(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`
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
export function createDrawPacer(intervalMs = DRAW_INTERVAL_MS): DrawPacer {
  let last = Number.NEGATIVE_INFINITY
  const interval = (reduced: boolean) =>
    reduced ? Math.max(intervalMs, REDUCED_MOTION_INTERVAL_MS) : intervalMs
  return {
    due: (now, reduced) => now - last >= interval(reduced),
    wait: (now, reduced) => Math.max(0, last + interval(reduced) - now),
    drew: (now) => {
      last = now
    },
  }
}
