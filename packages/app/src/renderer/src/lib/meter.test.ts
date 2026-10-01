import { describe, expect, it } from 'vitest'
import { formatDb, meterPosition } from './meter.js'

describe('meterPosition', () => {
  it('maps −60…+6 dBFS onto 0..1', () => {
    expect(meterPosition(1)).toBeCloseTo(60 / 66) // 0 dBFS
    expect(meterPosition(10 ** (-60 / 20))).toBeCloseTo(0)
    expect(meterPosition(10 ** (6 / 20))).toBeCloseTo(1)
  })

  it('is 0 for silence and junk, and clamps above +6 dB', () => {
    expect(meterPosition(0)).toBe(0)
    expect(meterPosition(-1)).toBe(0)
    expect(meterPosition(Number.NaN)).toBe(0)
    expect(meterPosition(100)).toBe(1)
  })
})

describe('formatDb', () => {
  it('signs with a true minus and never shows −0.0', () => {
    expect(formatDb(0)).toBe('0.0 dB')
    expect(formatDb(-0.01)).toBe('0.0 dB')
    expect(formatDb(-12)).toBe('−12.0 dB')
    expect(formatDb(3.5)).toBe('+3.5 dB')
  })
})
