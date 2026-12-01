/**
 * The live display's DSP (#38): what the scope tap reads from scsynth, and
 * the per-frame spectrum the window draws. Pure TypeScript with no imports
 * beyond the FFT, so the renderer loads it too (`@usyn/sc-core/dsp`).
 *
 * The tap (`usyn-scope-tap`, lang/bootstrap.ts) writes the post-master mono
 * mix into a ring of SCOPE_FRAMES samples, and the index of the newest sample
 * it wrote into one extra frame after the ring. One `/b_getn` of the whole
 * buffer runs between two of scsynth's blocks, so ring and phase are read at
 * one instant and the ring unrolls without a seam.
 */
import { fft } from './fft.js'

/** Samples in the tap's ring — one frame the window shows (≈ 43 ms at 48 kHz). */
export const SCOPE_FRAMES = 2048

/** The lowest level a spectrum reports, in dBFS: silence reads this, never −Infinity. */
export const SPECTRUM_FLOOR_DB = -200

/** A frame of the post-master signal, oldest sample first. */
export interface ScopeFrame {
  readonly samples: Float32Array
  readonly sampleRate: number
  /**
   * The two sides, where the tap reads in stereo (the Scope view's stereo
   * picture): `samples` is then their mean, and all three are half a frame
   * long (SCOPE_STEREO_FRAMES).
   */
  readonly left?: Float32Array
  readonly right?: Float32Array
}

/** Samples per side of a stereo frame: the two sides share the ring a mono frame fills. */
export const SCOPE_STEREO_FRAMES = SCOPE_FRAMES / 2

/**
 * The stereo tap's buffer as two frames, oldest first: the ring's first half
 * is the left side, its second the right, and the last slot the index of the
 * newest sample of each. Throws on a reply that can't be one.
 */
export function unrollStereo(
  raw: ArrayLike<number>,
  frames: number = SCOPE_STEREO_FRAMES,
): { left: Float32Array; right: Float32Array; mono: Float32Array } {
  if (raw.length !== frames * 2 + 1) {
    throw new RangeError(`scope ring: expected length ${frames * 2 + 1}, got ${raw.length}`)
  }
  const newest = raw[frames * 2] as number
  if (!Number.isInteger(newest) || newest < 0 || newest >= frames) {
    throw new RangeError(`scope ring: phase slot ${newest} names no index of ${frames}`)
  }
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  const mono = new Float32Array(frames)
  const start = newest + 1
  for (let k = 0; k < frames; k++) {
    const at = (start + k) % frames
    const l = raw[at] as number
    const r = raw[frames + at] as number
    left[k] = l
    right[k] = r
    mono[k] = (l + r) / 2
  }
  return { left, right, mono }
}

export interface FrameSpectrum {
  /** Bin k's level in dBFS (a full-scale sine reads 0 dB), k < N/2. */
  readonly db: Float32Array
  /** Bin spacing: sampleRate / N. */
  readonly binHz: number
}

/**
 * The tap's buffer (`frames` ring samples + the newest sample's index) as one
 * continuous frame, oldest first. Throws on a reply that can't be one.
 */
export function unrollRing(raw: ArrayLike<number>, frames: number = SCOPE_FRAMES): Float32Array {
  if (raw.length !== frames + 1) {
    throw new RangeError(`scope ring: expected length ${frames + 1}, got ${raw.length}`)
  }
  const newest = raw[frames] as number
  if (!Number.isInteger(newest) || newest < 0 || newest >= frames) {
    throw new RangeError(`scope ring: phase slot ${newest} names no index of ${frames}`)
  }
  const out = new Float32Array(frames)
  const start = newest + 1
  for (let k = 0; k < frames; k++) {
    out[k] = raw[(start + k) % frames] as number
  }
  return out
}

const hannBySize = new Map<number, Float64Array>()

/** Periodic Hann window of `n` points. */
function hann(n: number): Float64Array {
  const cached = hannBySize.get(n)
  if (cached) return cached
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n))
  hannBySize.set(n, w)
  return w
}

/**
 * One Hann-windowed FFT of the frame, as dBFS per bin. Scaled by the window's
 * coherent gain, so a full-scale sine centred on a bin reads 0 dB.
 */
export function frameSpectrum(samples: ArrayLike<number>, sampleRate: number): FrameSpectrum {
  const n = samples.length
  if (n < 2 || (n & (n - 1)) !== 0) {
    throw new RangeError(`frameSpectrum: length ${n} is not a power of two`)
  }
  const window = hann(n)
  const re = new Float64Array(n)
  const im = new Float64Array(n)
  for (let i = 0; i < n; i++) re[i] = (samples[i] as number) * (window[i] as number)
  fft(re, im)
  // Σw = n/2 for a periodic Hann; a sine of amplitude A peaks at A·Σw/2.
  const scale = 4 / n
  const half = n / 2
  const db = new Float32Array(half)
  for (let k = 0; k < half; k++) {
    const magnitude = Math.hypot(re[k] as number, im[k] as number) * scale
    db[k] =
      magnitude > 0 ? Math.max(SPECTRUM_FLOOR_DB, 20 * Math.log10(magnitude)) : SPECTRUM_FLOOR_DB
  }
  return { db, binHz: sampleRate / n }
}

/**
 * The strongest component above DC, its frequency refined by a parabola
 * through the peak bin and its neighbours (in dB). Null for a silent frame.
 */
export function peakFrequency(spectrum: FrameSpectrum): { hz: number; db: number } | null {
  const { db, binHz } = spectrum
  let best = -1
  let bestDb = SPECTRUM_FLOOR_DB
  for (let k = 1; k < db.length - 1; k++) {
    const level = db[k] as number
    if (level > bestDb) {
      best = k
      bestDb = level
    }
  }
  if (best < 0) return null
  const left = db[best - 1] as number
  const right = db[best + 1] as number
  const curve = left - 2 * bestDb + right
  const offset = curve < 0 ? (0.5 * (left - right)) / curve : 0
  return {
    hz: (best + Math.max(-0.5, Math.min(0.5, offset))) * binHz,
    db: bestDb - 0.25 * (left - right) * offset,
  }
}

/** The frame's RMS level, linear. */
export function frameRms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] as number
    sum += v * v
  }
  return Math.sqrt(sum / samples.length)
}
