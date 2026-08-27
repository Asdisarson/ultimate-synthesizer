import { readFile } from 'node:fs/promises'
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
}

const SILENCE_RMS = 1e-4 // ≈ -80 dBFS
const CLIP_THRESHOLD = 0.999

export function analyzeWavData(data: WavData): WavAnalysis {
  const { samples, sampleRate, channels, frames } = data
  let peak = 0
  let sumSquares = 0
  for (let i = 0; i < samples.length; i++) {
    const value = Math.abs(samples[i] as number)
    if (value > peak) peak = value
    sumSquares += value * value
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0

  return {
    durationSeconds: frames / sampleRate,
    sampleRate,
    channels,
    peak,
    peakDb: toDb(peak),
    rms,
    rmsDb: toDb(rms),
    clipped: peak >= CLIP_THRESHOLD,
    silent: rms < SILENCE_RMS,
    f0Hz: rms < SILENCE_RMS ? null : estimateF0(data),
  }
}

export async function analyzeWavFile(path: string): Promise<WavAnalysis> {
  const buf = await readFile(path)
  return analyzeWavData(decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)))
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
