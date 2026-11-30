import { VELOCITY_CURVES } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  fixedVelocityFrom,
  softDepthOptions,
  VELOCITY_CURVE_LABELS,
} from './velocity-curve-view.js'

describe('the velocity curve pick (#168)', () => {
  it('names every curve, in the pick’s order', () => {
    expect(Object.keys(VELOCITY_CURVE_LABELS)).toEqual([...VELOCITY_CURVES])
    expect(VELOCITY_CURVE_LABELS.linear).toBe('Linear')
  })

  it('reads the fixed velocity field: a whole velocity, clamped into 1–127; anything else is none', () => {
    expect(fixedVelocityFrom('90')).toBe(90)
    expect(fixedVelocityFrom(' 63.6 ')).toBe(64)
    expect(fixedVelocityFrom('0')).toBe(1)
    expect(fixedVelocityFrom('500')).toBe(127)
    expect(fixedVelocityFrom('')).toBeNull()
    expect(fixedVelocityFrom('loud')).toBeNull()
  })
})

describe('the soft pedal depth pick (#169)', () => {
  it('offers 10% to 100% in tens, the default 60% among them', () => {
    const options = softDepthOptions(0.6)
    expect(options.map((o) => o.label)).toEqual([
      '10%',
      '20%',
      '30%',
      '40%',
      '50%',
      '60%',
      '70%',
      '80%',
      '90%',
      '100%',
    ])
    expect(options[5]).toEqual({ value: '0.6', depth: 0.6, label: '60%' })
  })

  it('a depth off the grid (a hand-edited file) is listed too, in its place', () => {
    const options = softDepthOptions(0.65)
    expect(options.map((o) => o.label)).toContain('65%')
    expect(options.findIndex((o) => o.depth === 0.65)).toBe(6)
    expect(options).toHaveLength(11)
  })
})
