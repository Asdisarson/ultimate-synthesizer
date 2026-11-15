import { describe, expect, it } from 'vitest'
import { levelTrack, peakTrack, pitchTrack } from './tracks.js'
import type { WavData } from './wav.js'

const RATE = 48_000

/** A mono WavData from a per-sample (frequency, amplitude) at time t. */
function synth(seconds: number, at: (t: number) => { hz: number; amp: number }): WavData {
  const frames = Math.round(seconds * RATE)
  const samples = new Float32Array(frames)
  let phase = 0
  for (let i = 0; i < frames; i++) {
    const { hz, amp } = at(i / RATE)
    samples[i] = amp * Math.sin(phase)
    phase += (2 * Math.PI * hz) / RATE
  }
  return { sampleRate: RATE, channels: 1, frames, samples }
}

const near = (track: { t: number }[], t: number) =>
  track.reduce((best, point) => (Math.abs(point.t - t) < Math.abs(best.t - t) ? point : best))

describe('pitchTrack', () => {
  it('follows a steady tone, to well under a semitone', () => {
    const track = pitchTrack(synth(0.5, () => ({ hz: 261.63, amp: 0.2 })))
    expect(track.length).toBeGreaterThan(50)
    for (const point of track)
      expect(Math.abs((point.hz as number) / 261.63 - 1)).toBeLessThan(0.01)
  })

  it('follows a glide over time, frame by frame', () => {
    // C4 → E4, linear in semitones from 0.2 s to 0.7 s.
    const midi = (t: number) => 60 + 4 * Math.min(1, Math.max(0, (t - 0.2) / 0.5))
    const track = pitchTrack(synth(1, (t) => ({ hz: 440 * 2 ** ((midi(t) - 69) / 12), amp: 0.2 })))
    for (const t of [0.1, 0.45, 0.9]) {
      const point = near(track, t)
      const expected = 440 * 2 ** ((midi(point.t) - 69) / 12)
      expect(Math.abs((point.hz as number) / expected - 1), `t ${point.t}`).toBeLessThan(0.015)
    }
  })

  it('reads null where the clip is silent', () => {
    const track = pitchTrack(synth(0.3, (t) => ({ hz: 300, amp: t < 0.15 ? 0 : 0.2 })))
    expect(near(track, 0.02).hz).toBeNull()
    expect(near(track, 0.25).hz).not.toBeNull()
  })
})

describe('levelTrack', () => {
  it('is the RMS of each 10 ms frame in dBFS: a dip shows, a steady tone is flat', () => {
    // −20 dBFS-ish tone with a 40 ms hole at 0.3 s.
    const data = synth(0.6, (t) => ({ hz: 300, amp: t >= 0.3 && t < 0.34 ? 0 : 0.1 }))
    const track = levelTrack(data)
    expect(track).toHaveLength(60)
    expect(track[5]?.t).toBeCloseTo(0.055, 6) // frame centres
    expect(track[10]?.db).toBeCloseTo(20 * Math.log10(0.1 / Math.SQRT2), 0)
    expect(near(track, 0.31).db).toBe(Number.NEGATIVE_INFINITY)
    expect(near(track, 0.5).db).toBeCloseTo(track[10]?.db as number, 0)
  })
})

describe('peakTrack (#91: a click is one frame far above its neighbours)', () => {
  it('gives each 2 ms frame’s loudest sample, centred in time', () => {
    const sampleRate = 48000
    const frames = sampleRate / 10
    const samples = new Float32Array(frames).fill(0.1)
    samples[Math.round(sampleRate * 0.05)] = 0.9
    const track = peakTrack({ sampleRate, channels: 1, frames, samples })
    expect(track).toHaveLength(50)
    const spike = track.find((point) => point.peak > 0.5)
    expect(spike?.t).toBeCloseTo(0.051, 2)
    expect(track.filter((point) => point.peak > 0.5)).toHaveLength(1)
  })
})
