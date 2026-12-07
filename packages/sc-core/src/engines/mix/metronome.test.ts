import { describe, expect, it } from 'vitest'
import {
  CLICK_ACCENT_HZ,
  CLICK_AMP_CEILING,
  CLICK_BEAT_HZ,
  clickVoice,
  DEFAULT_METRONOME,
  isDefaultMetronome,
  metronomePatchSchema,
  normalizeMetronome,
} from './metronome.js'

describe('the metronome setting (#133)', () => {
  it('is off and modest by default', () => {
    expect(DEFAULT_METRONOME).toEqual({ on: false, level: -12 })
    expect(isDefaultMetronome(DEFAULT_METRONOME)).toBe(true)
    expect(isDefaultMetronome({ on: true, level: -12 })).toBe(false)
  })

  it('reads a file tolerantly, each field on its own', () => {
    expect(normalizeMetronome(undefined)).toEqual(DEFAULT_METRONOME)
    expect(normalizeMetronome({ on: true })).toEqual({ on: true, level: -12 })
    expect(normalizeMetronome({ level: -30, on: 1 })).toEqual({ on: false, level: -30 })
    expect(normalizeMetronome({ level: 12 }).level).toBe(0)
    expect(normalizeMetronome({ level: Number.NaN }).level).toBe(-12)
  })

  it('a patch is strict and keeps what it leaves out', () => {
    expect(metronomePatchSchema.parse({})).toEqual({})
    expect(metronomePatchSchema.parse({ on: true })).toEqual({ on: true })
    expect(() => metronomePatchSchema.parse({ level: 1 })).toThrow()
    expect(() => metronomePatchSchema.parse({ level: -49 })).toThrow()
    expect(() => metronomePatchSchema.parse({ volume: 1 })).toThrow()
  })

  it('the accent is higher and louder, and no click is louder than full scale', () => {
    const accent = clickVoice(-12, true)
    const beat = clickVoice(-12, false)
    expect(accent.freq).toBe(CLICK_ACCENT_HZ)
    expect(beat.freq).toBe(CLICK_BEAT_HZ)
    expect(accent.freq).toBeGreaterThan(beat.freq)
    expect(accent.amp).toBeCloseTo(0.5 * 10 ** (-12 / 20), 9)
    expect(beat.amp).toBeLessThan(accent.amp)
    expect(clickVoice(30, true).amp).toBe(CLICK_AMP_CEILING)
  })

  it('0 dB is exactly the def ceiling and every step below it is quieter', () => {
    expect(clickVoice(0, true).amp).toBe(CLICK_AMP_CEILING)
    expect(clickVoice(0, true).amp).toBe(0.5)
    expect(clickVoice(-3, true).amp).toBeGreaterThan(clickVoice(-6, true).amp)
    expect(clickVoice(-12, true).amp).toBeCloseTo(0.125, 2)
  })
})
