import { describe, expect, it } from 'vitest'
import {
  faderFill,
  formatDb,
  heldPeak,
  MASTER_MAX_DB,
  MASTER_MIN_DB,
  meterPosition,
  PEAK_HOLD_MS,
} from './meter.js'

describe('the master fader', () => {
  it('spans main’s master range, −90…+6 dB', () => {
    expect([MASTER_MIN_DB, MASTER_MAX_DB]).toEqual([-90, 6])
  })

  it('faderFill: how much of the track the fader fills, 0..1, clamped', () => {
    expect(faderFill(-90)).toBe(0)
    expect(faderFill(6)).toBe(1)
    expect(faderFill(-42)).toBe(0.5)
    expect(faderFill(-200)).toBe(0)
    expect(faderFill(20)).toBe(1)
  })
})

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

describe("heldPeak (the header's peak tick, #209)", () => {
  it('keeps the highest reading for the hold, then shows the current one', () => {
    const hold = { value: 0, at: 0 }
    expect(heldPeak(hold, 0.8, 1000)).toBe(0.8)
    expect(heldPeak(hold, 0.3, 1000 + PEAK_HOLD_MS)).toBe(0.8)
    expect(heldPeak(hold, 0.3, 1001 + PEAK_HOLD_MS)).toBe(0.3)
  })

  it('a higher reading replaces the held one at once and starts its own hold', () => {
    const hold = { value: 0, at: 0 }
    heldPeak(hold, 0.5, 0)
    expect(heldPeak(hold, 0.9, 400)).toBe(0.9)
    expect(heldPeak(hold, 0.1, 400 + PEAK_HOLD_MS)).toBe(0.9)
  })
})
