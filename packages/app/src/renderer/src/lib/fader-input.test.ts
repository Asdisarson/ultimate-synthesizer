import { describe, expect, it } from 'vitest'
import { FaderTracker, faderKeyValue, snapFader } from './fader-input.js'

const LEVEL = { min: -90, max: 6, step: 0.5 }
const key = (
  name: string,
  mods: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {},
) => ({
  key: name,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...mods,
})

describe('snapFader', () => {
  it('lands on the step grid and inside the range', () => {
    expect(snapFader(LEVEL, -12.3)).toBe(-12.5)
    expect(snapFader(LEVEL, -12.2)).toBe(-12)
    expect(snapFader(LEVEL, 99)).toBe(6)
    expect(snapFader(LEVEL, -200)).toBe(-90)
  })

  it('keeps a decimal step free of binary noise', () => {
    expect(snapFader({ min: 0, max: 1, step: 0.1 }, 0.30000000000000004)).toBe(0.3)
  })
})

describe('FaderTracker', () => {
  it('moves a share of the range from the value it is given', () => {
    const tracker = new FaderTracker(LEVEL)
    // 96 dB of range: a tenth of the travel is 9.6 dB, snapped to 9.5.
    expect(tracker.move(-48, 0.1)).toBe(-38.5)
    // Clamped at the top end.
    expect(tracker.move(0, 0.1)).toBe(6)
  })

  it('adds up moves smaller than a step instead of rounding each back', () => {
    const tracker = new FaderTracker(LEVEL)
    let value = -20
    for (let i = 0; i < 10; i++) value = tracker.move(value, 0.001)
    // 10 × 0.096 dB ≈ 0.96 dB → 1 dB on the 0.5 grid.
    expect(value).toBe(-19)
  })

  it('starts again from a value that changed elsewhere', () => {
    const tracker = new FaderTracker(LEVEL)
    let value = tracker.move(-20, 0.001)
    value = tracker.move(0, 0.0052) // a reset to 0 dB, then more
    expect(value).toBe(0.5)
  })

  it('stops at the ends and does not wind up beyond them', () => {
    const tracker = new FaderTracker(LEVEL)
    expect(tracker.move(0, 0.5)).toBe(6)
    // Coming back is immediate: no hidden excess to travel through first.
    expect(tracker.move(6, -0.1)).toBe(-3.5)
    expect(tracker.move(-90, -0.5)).toBe(-90)
    expect(tracker.move(-90, 0.1)).toBe(-80.5)
  })
})

describe('faderKeyValue', () => {
  it('moves a step per arrow and ten per page key, to the ends on Home and End', () => {
    expect(faderKeyValue(LEVEL, -12, key('ArrowUp'))).toBe(-11.5)
    expect(faderKeyValue(LEVEL, -12, key('ArrowRight'))).toBe(-11.5)
    expect(faderKeyValue(LEVEL, -12, key('ArrowDown'))).toBe(-12.5)
    expect(faderKeyValue(LEVEL, -12, key('ArrowLeft'))).toBe(-12.5)
    expect(faderKeyValue(LEVEL, -12, key('PageUp'))).toBe(-7)
    expect(faderKeyValue(LEVEL, -12, key('PageDown'))).toBe(-17)
    expect(faderKeyValue(LEVEL, -12, key('Home'))).toBe(-90)
    expect(faderKeyValue(LEVEL, -12, key('End'))).toBe(6)
  })

  it('stops at the ends and leaves other keys and chords to the page', () => {
    expect(faderKeyValue(LEVEL, 6, key('ArrowUp'))).toBe(6)
    expect(faderKeyValue(LEVEL, -12, key('a'))).toBeNull()
    expect(faderKeyValue(LEVEL, -12, key('ArrowUp', { metaKey: true }))).toBeNull()
    expect(faderKeyValue(LEVEL, -12, key('ArrowUp', { ctrlKey: true }))).toBeNull()
  })
})
