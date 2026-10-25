import { describe, expect, it } from 'vitest'
import { angleFor, arcPath, KNOB_SWEEP_DEG, polar } from './knob-arc.js'

describe('angleFor', () => {
  it('sweeps 270° from lower-left through the top to lower-right', () => {
    expect(KNOB_SWEEP_DEG).toBe(270)
    expect(angleFor(0)).toBe(-135)
    expect(angleFor(0.5)).toBe(0)
    expect(angleFor(1)).toBe(135)
  })

  it('clamps the normalized value', () => {
    expect(angleFor(-1)).toBe(-135)
    expect(angleFor(2)).toBe(135)
  })
})

describe('polar', () => {
  it('measures angles clockwise from 12 o’clock', () => {
    const top = polar(20, 20, 10, 0)
    expect(top.x).toBeCloseTo(20)
    expect(top.y).toBeCloseTo(10)
    const right = polar(20, 20, 10, 90)
    expect(right.x).toBeCloseTo(30)
    expect(right.y).toBeCloseTo(20)
  })
})

describe('arcPath', () => {
  it('draws a clockwise arc between two angles', () => {
    const d = arcPath(20, 20, 10, -90, 0)
    expect(d).toMatch(/^M10 20 A10 10 0 0 1 20 10$/)
  })

  it('uses the large-arc flag beyond 180°', () => {
    expect(arcPath(20, 20, 10, -135, 135)).toContain(' 0 1 1 ')
  })

  it('accepts reversed angles (a bipolar arc below zero)', () => {
    expect(arcPath(20, 20, 10, 0, -90)).toBe(arcPath(20, 20, 10, -90, 0))
  })

  it('is empty for a zero-length arc', () => {
    expect(arcPath(20, 20, 10, 30, 30)).toBe('')
  })
})
