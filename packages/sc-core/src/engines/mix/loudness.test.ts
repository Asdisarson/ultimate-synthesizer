import { describe, expect, it } from 'vitest'
import { formatLoudness, LOUDNESS_QUIET, LOUDNESS_UNIT } from './loudness.js'

describe('the loudness readout (#184)', () => {
  it('says LUFS: the reference check landed within 0.5 dB', () => {
    expect(LOUDNESS_UNIT).toBe('LUFS')
  })

  it('words a figure with one decimal and a typographic minus', () => {
    expect(formatLoudness(-23.04)).toBe('−23.0')
    expect(formatLoudness(-9.28)).toBe('−9.3')
    expect(formatLoudness(-0.04)).toBe('0.0')
    expect(formatLoudness(1.26)).toBe('+1.3')
  })

  it('shows a dash for silence, for no reading and for a reading that is not a number', () => {
    expect(formatLoudness(LOUDNESS_QUIET - 0.1)).toBe('–')
    expect(formatLoudness(-100.691)).toBe('–')
    expect(formatLoudness(undefined)).toBe('–')
    expect(formatLoudness(Number.NaN)).toBe('–')
    expect(formatLoudness(LOUDNESS_QUIET)).toBe('−70.0')
  })
})
