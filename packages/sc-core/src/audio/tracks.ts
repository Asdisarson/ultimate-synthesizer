import { frameSpectrum, peakFrequency } from './scope-dsp.js'
import { ACTIVE_RMS, ENVELOPE_SECONDS, frameRms, mixdown } from './spectrum.js'
import type { WavData } from './wav.js'

/**
 * Time tracks of a recording, for tests that watch a sound change: the pitch
 * of a glide (#53), the level dip of a retrigger. Both on a mono mixdown; `t`
 * is each frame's centre, in seconds from the start of the clip.
 */

export interface PitchPoint {
  readonly t: number
  /** The strongest component's frequency; null in a frame below −60 dBFS. */
  readonly hz: number | null
}

export interface LevelPoint {
  readonly t: number
  /** RMS in dBFS; −Infinity for digital silence. */
  readonly db: number
}

export interface PitchTrackOptions {
  /** Frame length in samples, a power of two. Default 2048 (≈ 43 ms at 48 kHz). */
  readonly frame?: number
  /** Hop in samples. Default 256. */
  readonly hop?: number
}

/**
 * The peak frequency of each Hann frame (parabolic refinement, scope-dsp.ts):
 * the fundamental of a tone whose fundamental is its strongest partial — a
 * sine, or a saw through a low-pass. Not an f0 estimator for any sound.
 */
export function pitchTrack(data: WavData, opts: PitchTrackOptions = {}): PitchPoint[] {
  const frame = opts.frame ?? 2048
  const hop = opts.hop ?? 256
  const mono = mixdown(data)
  const points: PitchPoint[] = []
  for (let start = 0; start + frame <= mono.length; start += hop) {
    const t = (start + frame / 2) / data.sampleRate
    if (frameRms(mono, start, start + frame) <= ACTIVE_RMS) {
      points.push({ t, hz: null })
      continue
    }
    const slice = mono.subarray(start, start + frame)
    points.push({ t, hz: peakFrequency(frameSpectrum(slice, data.sampleRate))?.hz ?? null })
  }
  return points
}

/** The RMS level of each non-overlapping frame (default 10 ms), in dBFS. */
export function levelTrack(data: WavData, frameSeconds = ENVELOPE_SECONDS): LevelPoint[] {
  const mono = mixdown(data)
  const hop = Math.max(1, Math.round(data.sampleRate * frameSeconds))
  const points: LevelPoint[] = []
  for (let start = 0; start + hop <= mono.length; start += hop) {
    const level = frameRms(mono, start, start + hop)
    points.push({
      t: (start + hop / 2) / data.sampleRate,
      db: level > 0 ? 20 * Math.log10(level) : Number.NEGATIVE_INFINITY,
    })
  }
  return points
}

/** The loudest sample of each `frameSeconds` frame of the mono mixdown: a click shows as one frame far above its neighbours. */
export function peakTrack(data: WavData, frameSeconds = 0.002): { t: number; peak: number }[] {
  const mono = mixdown(data)
  const hop = Math.max(1, Math.round(data.sampleRate * frameSeconds))
  const points: { t: number; peak: number }[] = []
  for (let start = 0; start + hop <= mono.length; start += hop) {
    let peak = 0
    for (let i = start; i < start + hop; i++) {
      const value = Math.abs(mono[i] as number)
      if (value > peak) peak = value
    }
    points.push({ t: (start + hop / 2) / data.sampleRate, peak })
  }
  return points
}
