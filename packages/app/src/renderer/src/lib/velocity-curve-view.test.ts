import { VELOCITY_CURVES } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { fixedVelocityFrom, VELOCITY_CURVE_LABELS } from './velocity-curve-view.js'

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
