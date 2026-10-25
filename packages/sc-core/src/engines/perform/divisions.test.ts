import { describe, expect, it } from 'vitest'
import {
  DIVISIONS,
  type Division,
  divisionBeats,
  isDivision,
  SWING_MAX,
  SWING_MIN,
  stepBeat,
  stepIndexAfter,
} from './divisions.js'

const BASES = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32'] as const

describe('divisions', () => {
  it('lists the 18 divisions: 1/1..1/32, each straight, triplet and dotted', () => {
    expect(DIVISIONS).toHaveLength(18)
    expect(new Set(DIVISIONS).size).toBe(18)
    for (const base of BASES) {
      expect(DIVISIONS).toEqual(expect.arrayContaining([base, `${base}t`, `${base}d`]))
    }
  })

  it('measures a step in beats (a beat is a quarter note)', () => {
    const cases: [Division, number][] = [
      ['1/1', 4],
      ['1/2', 2],
      ['1/4', 1],
      ['1/8', 0.5],
      ['1/16', 0.25],
      ['1/32', 0.125],
      ['1/4t', 2 / 3],
      ['1/8t', 1 / 3],
      ['1/16t', 1 / 6],
      ['1/1t', 8 / 3],
      ['1/4d', 1.5],
      ['1/8d', 0.75],
      ['1/32d', 0.1875],
    ]
    for (const [division, beats] of cases) expect(divisionBeats(division)).toBeCloseTo(beats, 12)
  })

  it('three triplet steps fill two straight ones, and a dotted step is one and a half', () => {
    for (const base of BASES) {
      const straight = divisionBeats(base)
      expect(3 * divisionBeats(`${base}t`)).toBeCloseTo(2 * straight, 12)
      expect(divisionBeats(`${base}d`)).toBeCloseTo(1.5 * straight, 12)
    }
  })

  it('knows its own ids and nothing else', () => {
    expect(isDivision('1/16t')).toBe(true)
    expect(isDivision('1/64')).toBe(false)
    expect(isDivision('constructor')).toBe(false)
    expect(isDivision(4)).toBe(false)
  })
})

describe('swing', () => {
  it('runs from 50 % (straight) to 75 %', () => {
    expect(SWING_MIN).toBe(0.5)
    expect(SWING_MAX).toBe(0.75)
  })

  it('at 50 % every step sits on the straight grid', () => {
    for (let index = 0; index < 8; index += 1) {
      expect(stepBeat(index, '1/16', 0.5)).toBeCloseTo(index * 0.25, 12)
    }
  })

  it('delays every second step only: at 75 % it lands three quarters into its pair', () => {
    // 1/8 steps: pairs of one beat; the off step moves from 0.5 to 0.75 into the pair.
    expect(stepBeat(0, '1/8', 0.75)).toBeCloseTo(0, 12)
    expect(stepBeat(1, '1/8', 0.75)).toBeCloseTo(0.75, 12)
    expect(stepBeat(2, '1/8', 0.75)).toBeCloseTo(1, 12)
    expect(stepBeat(3, '1/8', 0.75)).toBeCloseTo(1.75, 12)
    expect(stepBeat(5, '1/8', 0.6)).toBeCloseTo(2 + 0.6, 12)
    // Negative indices keep the parity: step -1 is an off step of the pair before 0.
    expect(stepBeat(-1, '1/8', 0.75)).toBeCloseTo(-0.25, 12)
    expect(stepBeat(-2, '1/8', 0.75)).toBeCloseTo(-1, 12)
  })

  it('clamps swing into 50-75 %', () => {
    expect(stepBeat(1, '1/8', 0.9)).toBeCloseTo(stepBeat(1, '1/8', 0.75), 12)
    expect(stepBeat(1, '1/8', 0.1)).toBeCloseTo(0.5, 12)
    expect(stepBeat(1, '1/8', Number.NaN)).toBeCloseTo(0.5, 12)
  })
})

describe('stepIndexAfter', () => {
  it('is the first step strictly after a beat, straight or swung', () => {
    expect(stepIndexAfter(0, '1/16', 0.5)).toBe(1)
    expect(stepIndexAfter(-0.01, '1/16', 0.5)).toBe(0)
    expect(stepIndexAfter(0.24, '1/16', 0.5)).toBe(1)
    expect(stepIndexAfter(0.25, '1/16', 0.5)).toBe(2)
    // Swung 1/8 at 75 %: steps at 0, 0.75, 1, 1.75 …
    expect(stepIndexAfter(0.5, '1/8', 0.75)).toBe(1)
    expect(stepIndexAfter(0.75, '1/8', 0.75)).toBe(2)
    expect(stepIndexAfter(0.8, '1/8', 0.75)).toBe(2)
    expect(stepIndexAfter(1, '1/8', 0.75)).toBe(3)
  })

  it('never returns a step at or before the beat, nor skips one, over a sweep', () => {
    for (const division of DIVISIONS) {
      for (const swing of [0.5, 0.62, 0.75]) {
        for (let beat = -3; beat < 9; beat += 0.037) {
          const index = stepIndexAfter(beat, division, swing)
          expect(stepBeat(index, division, swing)).toBeGreaterThan(beat)
          expect(stepBeat(index - 1, division, swing)).toBeLessThanOrEqual(beat + 1e-9)
        }
      }
    }
  })
})
