import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SLICE_MAX } from '../engines/slices.js'
import {
  SLICE_DECODE_MAX_BYTES,
  sliceDecodeFile,
  sliceOnsetPoints,
  sliceWavePeaks,
} from './onsets.js'
import { decodeWav, encodeWav16, sineWav, type WavData } from './wav.js'

const RATE = 44_100

/** A deterministic noise source (mulberry32), so every run cuts the same clip. */
function noise(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1
  }
}

interface Hit {
  /** Seconds from the start of the clip. */
  readonly at: number
  readonly amp?: number
  /** A decaying tone at this frequency; without one, a noise burst. */
  readonly freq?: number
  /** Seconds for the hit to fall by 60 dB. */
  readonly decay?: number
}

/** A mono clip of drum-like hits: each a sharp attack and an exponential decay. */
function hits(seconds: number, list: readonly Hit[], rate = RATE): WavData {
  const samples = new Float32Array(Math.round(seconds * rate))
  const random = noise(7)
  for (const { at, amp = 0.8, freq, decay = 0.12 } of list) {
    const from = Math.round(at * rate)
    const length = Math.round(decay * rate)
    for (let i = 0; i < length && from + i < samples.length; i++) {
      const env = 10 ** ((-3 * i) / length)
      const wave = freq === undefined ? random() : Math.sin((2 * Math.PI * freq * i) / rate)
      samples[from + i] = (samples[from + i] as number) + amp * env * wave
    }
  }
  return decodeWav(encodeWav16(samples, rate))
}

/** Each point within `toleranceSeconds` of its expected time. */
function expectPoints(
  data: WavData,
  points: readonly number[],
  expectedSeconds: readonly number[],
  toleranceSeconds = 0.005,
): void {
  const seconds = points.map((point) => (point * data.frames) / data.sampleRate)
  expect(seconds).toHaveLength(expectedSeconds.length)
  seconds.forEach((second, index) => {
    expect(Math.abs(second - (expectedSeconds[index] as number))).toBeLessThanOrEqual(
      toleranceSeconds,
    )
  })
}

describe('slice points by onsets', () => {
  it('finds each hit of a drum-like clip, the first at its start', () => {
    const data = hits(2, [{ at: 0 }, { at: 0.5, freq: 180 }, { at: 1 }, { at: 1.5, freq: 180 }])
    const points = sliceOnsetPoints(data)
    expectPoints(data, points, [0, 0.5, 1, 1.5])
    expect(points[0]).toBe(0)
  })

  it('starts the first slice where the sound starts: a silent lead-in is in no slice', () => {
    const data = hits(2, [{ at: 0.2 }, { at: 1.2, freq: 180 }])
    expectPoints(data, sliceOnsetPoints(data), [0.2, 1.2])
  })

  it('finds a quiet hit between two loud ones', () => {
    const data = hits(1.5, [
      { at: 0, freq: 60, decay: 0.3 },
      { at: 0.5, amp: 0.05, decay: 0.04 },
      { at: 1, freq: 60, decay: 0.3 },
    ])
    expectPoints(data, sliceOnsetPoints(data), [0, 0.5, 1])
  })

  it('finds where one steady tone gives way to another', () => {
    const half = Math.round(RATE / 2)
    const samples = new Float32Array(half * 2)
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.5 * Math.sin((2 * Math.PI * (i < half ? 220 : 330) * i) / RATE)
    }
    const data = decodeWav(encodeWav16(samples, RATE))
    // No level change to refine on: the frame the spectrum moved in is as close as it gets.
    expectPoints(data, sliceOnsetPoints(data), [0, 0.5], 0.015)
  })

  it('finds nothing to cut at in a steady tone: only where it starts', () => {
    expect(sliceOnsetPoints(decodeWav(sineWav({ freq: 220, seconds: 1 })))).toEqual([0])
  })

  it('finds nothing in silence, or in no audio at all', () => {
    expect(sliceOnsetPoints(decodeWav(encodeWav16(new Float32Array(RATE), RATE)))).toEqual([])
    expect(sliceOnsetPoints(decodeWav(encodeWav16(new Float32Array(0), RATE)))).toEqual([])
  })

  it('keeps the start and the fifteen strongest onsets of a busier clip, in order', () => {
    // 24 hits a tenth of a second apart, every third one loud.
    const list = Array.from({ length: 24 }, (_, i) => ({
      at: i * 0.1,
      amp: i % 3 === 0 ? 0.9 : 0.2,
      decay: 0.05,
    }))
    const data = hits(2.5, list)
    const points = sliceOnsetPoints(data)
    expect(points).toHaveLength(SLICE_MAX)
    expect(points[0]).toBe(0)
    expect([...points].sort((a, b) => a - b)).toEqual(points)
    // Every loud hit made it.
    for (let i = 0; i < 24; i += 3) {
      const at = (i * 0.1 * RATE) / data.frames
      expect(points.some((point) => Math.abs(point - at) < 0.005 * (RATE / data.frames))).toBe(true)
    }
  })

  it('reads channel 0 alone, the one the Sampler plays', () => {
    const left = hits(1, [{ at: 0 }, { at: 0.5 }])
    const stereo = (first: boolean): WavData => {
      const samples = new Float32Array(left.frames * 2)
      for (let i = 0; i < left.frames; i++) samples[i * 2 + (first ? 0 : 1)] = left.samples[i] ?? 0
      return { sampleRate: RATE, channels: 2, frames: left.frames, samples }
    }
    expectPoints(left, sliceOnsetPoints(stereo(true)), [0, 0.5])
    expect(sliceOnsetPoints(stereo(false))).toEqual([])
  })

  it('works at other sample rates', () => {
    const data = hits(1, [{ at: 0 }, { at: 0.5 }], 96_000)
    expectPoints(data, sliceOnsetPoints(data), [0, 0.5])
  })

  it('cuts a ten-second clip in well under a second', () => {
    const list = Array.from({ length: 20 }, (_, i) => ({ at: i * 0.5 }))
    const data = hits(10, list)
    const started = performance.now()
    sliceOnsetPoints(data)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('the overview of a decoded sample', () => {
  it('is the absolute peak of each column of channel 0, to two decimals', () => {
    const samples = new Float32Array(400)
    samples.fill(0.5, 0, 100)
    samples.fill(-0.25, 100, 200)
    samples[350] = 1
    const data = decodeWav(encodeWav16(samples, RATE))
    expect(sliceWavePeaks(data, 4)).toEqual([0.5, 0.25, 0, 1])
  })

  it('has as many columns as asked, even for a clip shorter than that', () => {
    const data = decodeWav(encodeWav16(new Float32Array([0.5, -0.5, 0.25]), RATE))
    const peaks = sliceWavePeaks(data, 8)
    expect(peaks).toHaveLength(8)
    expect(Math.max(...peaks)).toBe(0.5)
    expect(sliceWavePeaks(decodeWav(encodeWav16(new Float32Array(0), RATE)), 4)).toEqual([
      0, 0, 0, 0,
    ])
  })
})

describe('decoding a sample file for its slices', () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usyn-onsets-'))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('decodes a WAV file', async () => {
    const path = join(dir, 'tone.wav')
    await writeFile(path, sineWav({ freq: 220, seconds: 0.1 }))
    const data = await sliceDecodeFile(path)
    expect(data.frames).toBe(4410)
    expect(data.channels).toBe(1)
  })

  it('says only WAV decodes, for a file of another format', async () => {
    const path = join(dir, 'tone.aiff')
    await writeFile(path, Buffer.from('FORM\0\0\0\0AIFFCOMM'))
    await expect(sliceDecodeFile(path)).rejects.toThrow(/only a WAV file/)
  })

  it('refuses a file over the size cap before reading it', async () => {
    const path = join(dir, 'tone.wav')
    await expect(sliceDecodeFile(path, { maxBytes: 100 })).rejects.toThrow(/too big/)
    expect(SLICE_DECODE_MAX_BYTES).toBe(64 * 1024 ** 2)
  })

  it('refuses what is not a regular file', async () => {
    await expect(sliceDecodeFile(dir)).rejects.toThrow(/not a regular file/)
    await expect(sliceDecodeFile(join(dir, 'missing.wav'))).rejects.toThrow(/could not open/)
  })
})
