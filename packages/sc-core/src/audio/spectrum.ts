import { fft } from './fft.js'
import type { WavData } from './wav.js'

/**
 * Spectral + envelope summary of a recording — how the suite (and sc_record /
 * sc_analyze_wav) proves an engine sounds like its synthesis type: a saw is
 * brighter than a sine, a bar is less harmonic than a string, a sparse grain
 * cloud is mostly silence.
 *
 * Pipeline, on a mono mixdown:
 * - 4096-point Hann STFT, hop 1024. The power spectra of every frame above
 *   −60 dBFS are pooled (summed), which weights each frame by its energy; the
 *   shape metrics are read off that pooled spectrum with the DC bin excluded.
 *   Pooling keeps flatness meaningful — a single periodogram reads white noise
 *   at only ≈0.56 (e^−γ), the pooled one ≈1.
 * - A 10 ms RMS envelope (non-overlapping frames) for the time-domain metrics.
 *
 * Harmonicity is measured against a caller-supplied note f0, never an estimate
 * (the autocorrelation f0 in analyze.ts is too coarse for tuning checks).
 * Every metric that can be undefined is null rather than NaN — JSON would
 * silently turn NaN into null anyway, hiding the bug.
 */

export interface SpectrumOptions {
  /** Known note fundamental in Hz. Enables harmonicity and evenOddRatio. */
  readonly f0Hz?: number
}

export interface SpectralSummary {
  /** Power-weighted mean frequency. */
  readonly centroidHz: number | null
  /** Power-weighted standard deviation around the centroid. */
  readonly spreadHz: number | null
  /** Frequency below which 85% of the power lies. */
  readonly rolloff85Hz: number | null
  /** Geometric / arithmetic mean of the power spectrum: ≈1 for noise, ≈0 for a pure tone. */
  readonly flatness: number | null
  /**
   * Share of power within ±min(2 bins, f0/4) of a harmonic of the known f0 (null without one).
   * The bands cover min(4·binHz/f0, 0.5) of the spectrum, so that is what white noise
   * reads (the chance level): ≈ 0.2 at 220 Hz, but 0.5 from f0 ≈ 94 Hz down at 48 kHz.
   * Unreliable below ~100 Hz at 48 kHz, and true tones under ~55 Hz can read below
   * 0.95 — tests that check harmonicity should play notes at or above ~150 Hz.
   */
  readonly harmonicity: number | null
  /** Power in even harmonics (2f0, 4f0, …) over odd ones (f0, 3f0, …); null without f0. */
  readonly evenOddRatio: number | null
  /** Start of the first 10 ms envelope frame above −60 dBFS. */
  readonly onsetSec: number | null
  /** From the onset to the end of the last frame above −60 dBFS, gaps included. */
  readonly activeDurationSec: number
  /** Least-squares envelope slope (dB/s) from its peak to the last active frame; negative = decaying. */
  readonly decayDbPerSec: number | null
  /** (p90 − p10) / (p90 + p10) of the linear envelope over the active span: 0 steady, → 1 gated. */
  readonly envModDepth: number | null
  /** Share of 10 ms envelope frames at or below −60 dBFS, over the whole clip. */
  readonly silentFrameFraction: number
}

const FFT_SIZE = 4096
const HOP = 1024
/** The envelope's frame: 10 ms, non-overlapping (tracks.ts's level track uses it too). */
export const ENVELOPE_SECONDS = 0.01
/** −60 dBFS as linear RMS: the activity gate of every frame here and in tracks.ts. */
export const ACTIVE_RMS = 10 ** (-60 / 20)
const ROLLOFF_SHARE = 0.85
const HARMONIC_HALF_WIDTH_BINS = 2 // the Hann main lobe spans ±2 bins
const MIN_DECAY_POINTS = 3

export function analyzeSpectrum(data: WavData, opts: SpectrumOptions = {}): SpectralSummary {
  const { f0Hz } = opts
  if (f0Hz !== undefined && !(Number.isFinite(f0Hz) && f0Hz > 0)) {
    throw new RangeError(`f0Hz must be a positive finite frequency (got ${f0Hz})`)
  }
  const mono = mixdown(data)
  return {
    ...shapeMetrics(pooledPowerSpectrum(mono), data.sampleRate, f0Hz),
    ...envelopeMetrics(mono, data.sampleRate),
  }
}

/** Envelope frames at or below −60 dBFS a note must follow to count as a new onset. */
const ONSET_GAP_FRAMES = 2

/**
 * Every note onset in a recording, in seconds from its start, to the sample:
 * each 10 ms envelope frame above −60 dBFS that follows at least 20 ms of
 * frames at or below it (the start of the clip counts as silence), refined to
 * the first sample in it or the frame before whose level passes −60 dBFS. For
 * timing tests (#54): notes that sound alike cross the threshold at the same
 * point of their attack, so the spacing of their onsets is the spacing of
 * their starts.
 */
export function envelopeOnsets(data: WavData): number[] {
  const mono = mixdown(data)
  const hop = Math.max(1, Math.round(data.sampleRate * ENVELOPE_SECONDS))
  const onsets: number[] = []
  let silentRun = ONSET_GAP_FRAMES
  for (let start = 0; start < mono.length; start += hop) {
    const end = Math.min(mono.length, start + hop)
    if (frameRms(mono, start, end) <= ACTIVE_RMS) {
      silentRun++
      continue
    }
    if (silentRun >= ONSET_GAP_FRAMES) {
      for (let i = Math.max(0, start - hop); i < end; i++) {
        if (Math.abs(mono[i] as number) > ACTIVE_RMS) {
          onsets.push(i / data.sampleRate)
          break
        }
      }
    }
    silentRun = 0
  }
  return onsets
}

/** The mean of every channel, frame by frame (a mono clip as it is). */
export function mixdown(data: WavData): Float32Array {
  const { samples, channels, frames } = data
  if (channels === 1) return samples.subarray(0, frames)
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    const base = i * channels
    for (let c = 0; c < channels; c++) sum += samples[base + c] as number
    mono[i] = sum / channels
  }
  return mono
}

/** The RMS of `mono[start, end)`. */
export function frameRms(mono: Float32Array, start: number, end: number): number {
  let sumSquares = 0
  for (let i = start; i < end; i++) sumSquares += (mono[i] as number) ** 2
  return Math.sqrt(sumSquares / (end - start))
}

/** Periodic Hann window. */
function hann(length: number): Float64Array {
  const window = new Float64Array(length)
  for (let i = 0; i < length; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length)
  return window
}

let fullFrameWindow: Float64Array | undefined

/**
 * Sum of |X[k]|² (k = 0…N/2) over every STFT frame above the activity gate, or
 * null when no frame passes. A clip shorter than one frame is analyzed as a
 * single Hann frame of its own length, zero-padded to the FFT size.
 */
function pooledPowerSpectrum(mono: Float32Array): Float64Array | null {
  const frameLength = Math.min(FFT_SIZE, mono.length)
  if (frameLength === 0) return null
  fullFrameWindow ??= hann(FFT_SIZE)
  const window = frameLength === FFT_SIZE ? fullFrameWindow : hann(frameLength)

  const re = new Float64Array(FFT_SIZE)
  const im = new Float64Array(FFT_SIZE)
  const pooled = new Float64Array(FFT_SIZE / 2 + 1)
  let activeFrames = 0
  for (let start = 0; start + frameLength <= mono.length; start += HOP) {
    if (frameRms(mono, start, start + frameLength) <= ACTIVE_RMS) continue

    for (let i = 0; i < frameLength; i++) {
      re[i] = (mono[start + i] as number) * (window[i] as number)
    }
    re.fill(0, frameLength)
    im.fill(0)
    fft(re, im)
    for (let k = 0; k < pooled.length; k++) {
      pooled[k] = (pooled[k] as number) + (re[k] as number) ** 2 + (im[k] as number) ** 2
    }
    activeFrames++
  }
  return activeFrames > 0 ? pooled : null
}

type ShapeMetrics = Pick<
  SpectralSummary,
  'centroidHz' | 'spreadHz' | 'rolloff85Hz' | 'flatness' | 'harmonicity' | 'evenOddRatio'
>

const NO_SHAPE: ShapeMetrics = {
  centroidHz: null,
  spreadHz: null,
  rolloff85Hz: null,
  flatness: null,
  harmonicity: null,
  evenOddRatio: null,
}

function shapeMetrics(
  pooled: Float64Array | null,
  sampleRate: number,
  f0Hz: number | undefined,
): ShapeMetrics {
  if (!pooled) return NO_SHAPE
  const binHz = sampleRate / FFT_SIZE
  const bins = pooled.length - 1 // DC (k = 0) excluded throughout

  let total = 0
  let weightedHz = 0
  let logSum = 0
  for (let k = 1; k <= bins; k++) {
    const power = pooled[k] as number
    total += power
    weightedHz += power * k * binHz
    logSum += Math.log(power) // a zero bin gives −Infinity → flatness 0, never NaN
  }
  if (total <= 0) return NO_SHAPE

  const centroidHz = weightedHz / total
  let spreadSum = 0
  let rolloff85Hz = bins * binHz
  let cumulative = 0
  let rolloffFound = false
  for (let k = 1; k <= bins; k++) {
    const power = pooled[k] as number
    spreadSum += power * (k * binHz - centroidHz) ** 2
    cumulative += power
    if (!rolloffFound && cumulative >= ROLLOFF_SHARE * total) {
      rolloff85Hz = k * binHz
      rolloffFound = true
    }
  }

  let harmonicity: number | null = null
  let evenOddRatio: number | null = null
  if (f0Hz !== undefined) {
    const halfWidthHz = Math.min(HARMONIC_HALF_WIDTH_BINS * binHz, f0Hz / 4)
    let even = 0
    let odd = 0
    for (let k = 1; k <= bins; k++) {
      const freq = k * binHz
      const harmonic = Math.round(freq / f0Hz)
      if (harmonic < 1 || Math.abs(freq - harmonic * f0Hz) > halfWidthHz) continue
      if (harmonic % 2 === 0) even += pooled[k] as number
      else odd += pooled[k] as number
    }
    harmonicity = (even + odd) / total
    evenOddRatio = odd > 0 ? even / odd : null
  }

  return {
    centroidHz,
    spreadHz: Math.sqrt(spreadSum / total),
    rolloff85Hz,
    flatness: Math.exp(logSum / bins) / (total / bins),
    harmonicity,
    evenOddRatio,
  }
}

type EnvelopeMetrics = Pick<
  SpectralSummary,
  'onsetSec' | 'activeDurationSec' | 'decayDbPerSec' | 'envModDepth' | 'silentFrameFraction'
>

function envelopeMetrics(mono: Float32Array, sampleRate: number): EnvelopeMetrics {
  const hop = Math.max(1, Math.round(sampleRate * ENVELOPE_SECONDS))
  const frameSeconds = hop / sampleRate
  const count = Math.ceil(mono.length / hop)
  const rms = new Float64Array(count)
  let first = -1
  let last = -1
  let peak = -1
  let silent = 0
  for (let f = 0; f < count; f++) {
    const start = f * hop
    const end = Math.min(mono.length, start + hop)
    const value = frameRms(mono, start, end)
    rms[f] = value
    if (value <= ACTIVE_RMS) {
      silent++
      continue
    }
    if (first < 0) first = f
    last = f
    if (peak < 0 || value > (rms[peak] as number)) peak = f
  }

  const silentFrameFraction = count > 0 ? silent / count : 1
  if (first < 0) {
    return {
      onsetSec: null,
      activeDurationSec: 0,
      decayDbPerSec: null,
      envModDepth: null,
      silentFrameFraction,
    }
  }

  return {
    onsetSec: first * frameSeconds,
    activeDurationSec: (Math.min(mono.length, (last + 1) * hop) - first * hop) / sampleRate,
    decayDbPerSec: decaySlope(rms, peak, last, frameSeconds),
    envModDepth: modulationDepth(rms.subarray(first, last + 1)),
    silentFrameFraction,
  }
}

/** Least-squares dB/s slope over the active frames from the peak to the last active one. */
function decaySlope(
  rms: Float64Array,
  peak: number,
  last: number,
  frameSeconds: number,
): number | null {
  const xs: number[] = []
  const ys: number[] = []
  for (let f = peak; f <= last; f++) {
    const value = rms[f] as number
    if (value <= ACTIVE_RMS) continue // gaps would put −Infinity dB into the fit
    xs.push((f + 0.5) * frameSeconds)
    ys.push(20 * Math.log10(value))
  }
  if (xs.length < MIN_DECAY_POINTS) return null

  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length
  const meanY = ys.reduce((sum, y) => sum + y, 0) / ys.length
  let covariance = 0
  let variance = 0
  for (let i = 0; i < xs.length; i++) {
    const dx = (xs[i] as number) - meanX
    covariance += dx * ((ys[i] as number) - meanY)
    variance += dx * dx
  }
  return covariance / variance
}

/** (p90 − p10) / (p90 + p10); a span that is mostly digital silence reads as fully modulated. */
function modulationDepth(span: Float64Array): number {
  const sorted = Float64Array.from(span).sort()
  const p10 = percentile(sorted, 0.1)
  const p90 = percentile(sorted, 0.9)
  return p90 + p10 > 0 ? (p90 - p10) / (p90 + p10) : 1
}

/** Linear-interpolated percentile of an ascending array. */
function percentile(sorted: Float64Array, q: number): number {
  const position = q * (sorted.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  const low = sorted[lower] as number
  return low + ((sorted[upper] as number) - low) * (position - lower)
}
