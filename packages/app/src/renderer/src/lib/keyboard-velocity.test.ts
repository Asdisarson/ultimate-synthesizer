import { describe, expect, it } from 'vitest'
import { PRESS_VELOCITY_MAX, PRESS_VELOCITY_MIN, pressVelocity } from './keyboard.js'

// Its own file: keyboard.test.ts is another ticket's at the same time (#167).
describe('pressVelocity (#167)', () => {
  const box = { top: 100, height: 80 }

  it('is 127 at the bottom of the key and 20 at its top', () => {
    expect(PRESS_VELOCITY_MAX).toBe(127)
    expect(PRESS_VELOCITY_MIN).toBe(20)
    expect(pressVelocity(180, box)).toBe(127)
    expect(pressVelocity(100, box)).toBe(20)
  })

  it('is linear in between, rounded', () => {
    // Halfway: 20 + 107 / 2 = 73.5, rounded up.
    expect(pressVelocity(140, box)).toBe(74)
    // A quarter down: 20 + 26.75.
    expect(pressVelocity(120, box)).toBe(47)
    expect(pressVelocity(160, box)).toBe(100)
  })

  it('uses the pressed key’s own box: the same height on a shorter black key is louder', () => {
    const black = { top: 100, height: 48 }
    expect(pressVelocity(140, black)).toBeGreaterThan(pressVelocity(140, box))
    expect(pressVelocity(148, black)).toBe(127)
  })

  it('clamps a pointer past either edge (a captured drag can leave the key)', () => {
    expect(pressVelocity(400, box)).toBe(127)
    expect(pressVelocity(-50, box)).toBe(20)
  })

  it('a key with no height plays at the loudest, never NaN', () => {
    expect(pressVelocity(100, { top: 100, height: 0 })).toBe(127)
  })
})
