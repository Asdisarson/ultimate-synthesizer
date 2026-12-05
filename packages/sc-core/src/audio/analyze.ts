import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { analyzeSpectrum, type SpectralSummary, type SpectrumOptions } from './spectrum.js'
import { decodeWav, type WavData } from './wav.js'

export interface WavAnalysis {
  readonly durationSeconds: number
  readonly sampleRate: number
  readonly channels: number
  readonly peak: number
  readonly peakDb: number
  readonly rms: number
  readonly rmsDb: number
  readonly clipped: boolean
  readonly silent: boolean
  /** Rough fundamental estimate via autocorrelation; null when no stable pitch found. */
  readonly f0Hz: number | null
  /** Spectral + envelope summary (see spectrum.ts); omitted for silent audio, like the pitch. */
  readonly spectrum?: SpectralSummary
}

/** `f0Hz` is the known note fundamental — it enables the spectral harmonicity metrics. */
export type AnalyzeOptions = SpectrumOptions

/** A minute of 16-channel 32-bit audio at 192 kHz is under this; nothing the tools record is near it. */
export const MAX_ANALYZE_BYTES = 1024 * 1024 * 1024

const SILENCE_RMS = 1e-4 // ≈ -80 dBFS
const CLIP_THRESHOLD = 0.999

export function analyzeWavData(data: WavData, opts: AnalyzeOptions = {}): WavAnalysis {
  const { samples, sampleRate, channels, frames } = data
  let peak = 0
  let sumSquares = 0
  for (let i = 0; i < samples.length; i++) {
    const value = Math.abs(samples[i] as number)
    if (value > peak) peak = value
    sumSquares += value * value
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0
  const silent = rms < SILENCE_RMS

  return {
    durationSeconds: frames / sampleRate,
    sampleRate,
    channels,
    peak,
    peakDb: toDb(peak),
    rms,
    rmsDb: toDb(rms),
    clipped: peak >= CLIP_THRESHOLD,
    silent,
    f0Hz: silent ? null : estimateF0(data),
    ...(silent ? {} : { spectrum: analyzeSpectrum(data, opts) }),
  }
}

export async function analyzeWavFile(
  path: string,
  opts: AnalyzeOptions = {},
): Promise<WavAnalysis> {
  // Checked on the open handle, so the file measured is the file read: a FIFO or a
  // device would never end, and a huge file would be buffered whole.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  let buf: Buffer
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error(`${path} is not a regular file`)
    if (info.size > MAX_ANALYZE_BYTES) {
      throw new Error(`${path} is too large to analyze (over ${MAX_ANALYZE_BYTES / 1024 ** 2} MB)`)
    }
    buf = await file.readFile()
  } finally {
    await file.close()
  }
  return analyzeWavData(decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)), opts)
}

/** Each channel's RMS in dB (−Infinity for a silent one): a pan shows as a left/right difference. */
export function channelRmsDb(data: WavData): number[] {
  const { samples, channels, frames } = data
  const sums = new Array<number>(channels).fill(0)
  for (let i = 0; i < frames * channels; i++) {
    const value = samples[i] as number
    sums[i % channels] = (sums[i % channels] as number) + value * value
  }
  return sums.map((sum) => toDb(frames > 0 ? Math.sqrt(sum / frames) : 0))
}

function toDb(value: number): number {
  return value <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(value)
}

const F0_MIN_HZ = 30
const F0_MAX_HZ = 2000
const F0_WINDOW = 16384
const F0_CONFIDENCE = 0.5

function estimateF0(data: WavData): number | null {
  const { samples, sampleRate, channels, frames } = data
  const windowFrames = Math.min(F0_WINDOW, frames)
  if (windowFrames < 256) return null
  const startFrame = Math.floor((frames - windowFrames) / 2)

  // Mono mixdown of the analysis window.
  const mono = new Float32Array(windowFrames)
  for (let i = 0; i < windowFrames; i++) {
    let sum = 0
    const base = (startFrame + i) * channels
    for (let c = 0; c < channels; c++) sum += samples[base + c] as number
    mono[i] = sum / channels
  }

  let energy = 0
  for (let i = 0; i < windowFrames; i++) energy += (mono[i] as number) ** 2
  if (energy === 0) return null

  const minLag = Math.max(2, Math.floor(sampleRate / F0_MAX_HZ))
  const maxLag = Math.min(windowFrames - 2, Math.ceil(sampleRate / F0_MIN_HZ))
  let bestLag = -1
  let bestScore = 0
  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0
    for (let i = 0; i < windowFrames - lag; i++) {
      corr += (mono[i] as number) * (mono[i + lag] as number)
    }
    const score = corr / energy
    if (score > bestScore) {
      bestScore = score
      bestLag = lag
    }
  }
  if (bestLag < 0 || bestScore < F0_CONFIDENCE) return null
  return sampleRate / bestLag
}
