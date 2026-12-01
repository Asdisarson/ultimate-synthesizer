import { describe, expect, it } from 'vitest'
import {
  frameRms,
  frameSpectrum,
  peakFrequency,
  SCOPE_FRAMES,
  SPECTRUM_FLOOR_DB,
  unrollRing,
  unrollStereo,
} from './scope-dsp.js'

const SR = 48_000

function sine(hz: number, amp = 1, frames = SCOPE_FRAMES, phase = 0): Float32Array {
  const out = new Float32Array(frames)
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR + phase)
  return out
}

describe('unrollRing', () => {
  it('reads the ring oldest first, from just after the newest sample (the phase slot)', () => {
    // Ring of 8; newest written index 2: order is 3,4,5,6,7,0,1,2.
    const raw = [10, 11, 12, 3, 4, 5, 6, 7, 2]
    expect([...unrollRing(raw, 8)]).toEqual([3, 4, 5, 6, 7, 10, 11, 12])
  })

  it('treats a newest index at the ring end as "no wrap"', () => {
    expect([...unrollRing([0, 1, 2, 3, 3], 4)]).toEqual([0, 1, 2, 3])
  })

  it('restores a continuous signal that the ring wrapped', () => {
    const signal = sine(440)
    const frames = SCOPE_FRAMES
    const newest = 777
    const raw = new Float32Array(frames + 1)
    // signal[frames-1] is the newest sample, written at ring index `newest`.
    for (let k = 0; k < frames; k++) {
      raw[(newest - (frames - 1 - k) + frames) % frames] = signal[k] as number
    }
    raw[frames] = newest
    expect([...unrollRing(raw, frames)]).toEqual([...signal])
  })

  it('refuses a phase slot that names no ring index (a short or corrupt reply)', () => {
    expect(() => unrollRing([1, 2, 3, 4, 9], 4)).toThrow(/phase/)
    expect(() => unrollRing([1, 2, 3, 4, Number.NaN], 4)).toThrow(/phase/)
    expect(() => unrollRing([1, 2, 3], 4)).toThrow(/length/)
  })
})

describe('frameSpectrum', () => {
  it('puts a bin-centred sine at its bin, at 0 dB for full scale', () => {
    const binHz = SR / SCOPE_FRAMES
    const bin = 43 // 1007.8 Hz
    const spectrum = frameSpectrum(sine(bin * binHz), SR)
    expect(spectrum.binHz).toBeCloseTo(binHz, 9)
    expect(spectrum.db.length).toBe(SCOPE_FRAMES / 2)
    let best = 0
    for (let k = 1; k < spectrum.db.length; k++) {
      if ((spectrum.db[k] as number) > (spectrum.db[best] as number)) best = k
    }
    expect(best).toBe(bin)
    expect(spectrum.db[bin]).toBeCloseTo(0, 1)
    // Hann sidelobes: well down a few bins away.
    expect(spectrum.db[bin + 4] as number).toBeLessThan(-30)
  })

  it('reads a −20 dBFS sine 20 dB down', () => {
    const binHz = SR / SCOPE_FRAMES
    const spectrum = frameSpectrum(sine(100 * binHz, 0.1), SR)
    expect(spectrum.db[100]).toBeCloseTo(-20, 1)
  })

  it('clamps silence to the floor, never −Infinity or NaN', () => {
    const spectrum = frameSpectrum(new Float32Array(SCOPE_FRAMES), SR)
    expect(spectrum.db.every((v) => v === SPECTRUM_FLOOR_DB)).toBe(true)
  })

  it('refuses a frame that is not a power of two', () => {
    expect(() => frameSpectrum(new Float32Array(1000), SR)).toThrow(/power of two/)
  })
})

describe('peakFrequency', () => {
  it('finds an off-bin sine within a fraction of a bin (parabolic interpolation)', () => {
    for (const hz of [220, 440, 1000, 3517]) {
      const peak = peakFrequency(frameSpectrum(sine(hz, 0.5), SR))
      expect(peak).not.toBeNull()
      expect(Math.abs((peak?.hz as number) - hz)).toBeLessThan(2)
      expect(peak?.db as number).toBeGreaterThan(-8)
    }
  })

  it('finds a peak in a very quiet frame (the master at −90 dB)', () => {
    const peak = peakFrequency(frameSpectrum(sine(440, 0.2 * 10 ** (-90 / 20)), SR))
    expect(Math.abs((peak?.hz as number) - 440)).toBeLessThan(2)
  })

  it('is null for silence', () => {
    expect(peakFrequency(frameSpectrum(new Float32Array(SCOPE_FRAMES), SR))).toBeNull()
  })
})

describe('frameRms', () => {
  it('is amp/√2 for a sine and 0 for silence', () => {
    expect(frameRms(sine(1000, 0.5))).toBeCloseTo(0.5 / Math.SQRT2, 2)
    expect(frameRms(new Float32Array(16))).toBe(0)
  })
})

describe("unrollStereo (the stereo tap's ring)", () => {
  it('gives each side oldest first from its half of the ring, and their mean', () => {
    // 4 frames a side, the newest written at index 1: the oldest is index 2.
    const raw = [10, 11, 12, 13, 20, 21, 22, 23, 1]
    const { left, right, mono } = unrollStereo(raw, 4)
    expect([...left]).toEqual([12, 13, 10, 11])
    expect([...right]).toEqual([22, 23, 20, 21])
    expect([...mono]).toEqual([17, 18, 15, 16])
  })

  it('refuses a reply of another length or with a phase outside a side', () => {
    expect(() => unrollStereo([0, 0, 0, 0, 0], 4)).toThrow(RangeError)
    expect(() => unrollStereo([0, 0, 0, 0, 0, 0, 0, 0, 4], 4)).toThrow(RangeError)
    expect(() => unrollStereo([0, 0, 0, 0, 0, 0, 0, 0, 1.5], 4)).toThrow(RangeError)
  })
})
