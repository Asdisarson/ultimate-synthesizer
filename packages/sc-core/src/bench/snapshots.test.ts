import { describe, expect, it } from 'vitest'
import { defaultParams, moduleSpec } from './modules.js'
import { randomized, recalled, SNAPSHOT_SLOTS } from './snapshots.js'

const seq = (values: number[]) => {
  let i = 0
  return () => values[i++ % values.length] as number
}

describe('Bench snapshots', () => {
  it('has eight slots', () => {
    expect(SNAPSHOT_SLOTS).toBe(8)
  })

  it('a recall takes the stored values, but not a locked param’s, and ignores one the module lacks', () => {
    const current = { ...defaultParams('comb'), pitch: 50, mix: 0.2 }
    const next = recalled('comb', current, { pitch: 60, mix: 1, gone: 3, decay: 1e9 }, ['mix'])
    expect(next.pitch).toBe(60)
    expect(next.mix).toBe(0.2)
    expect(next).not.toHaveProperty('gone')
    expect(next.decay).toBe(20)
    expect(next.ratio).toBe(current.ratio)
  })

  it('a roll moves every free param inside its range and leaves locked and steady ones', () => {
    const current = defaultParams('gen')
    const next = randomized('gen', current, ['freq'], seq([0, 1, 0.5]))
    expect(next.freq).toBe(current.freq)
    expect(next.level).toBe(current.level)
    for (const spec of moduleSpec('gen').params) {
      expect(next[spec.id]).toBeGreaterThanOrEqual(spec.min)
      expect(next[spec.id]).toBeLessThanOrEqual(spec.max)
    }
    expect(next.ratio).toBe(1)
    expect(next.count).toBe(8)
  })

  it('an exp param rolls along its curve: the middle of the roll is the geometric middle', () => {
    const next = randomized('comb', defaultParams('comb'), [], () => 0.5)
    expect(next.decay).toBeCloseTo(Math.sqrt(0.05 * 20), 6)
    expect(next.pitch).toBe(60)
  })

  it('an amount under 1 stays that close to where the param was', () => {
    const current = defaultParams('pitch')
    const next = randomized('pitch', current, [], () => 1, 0.25)
    expect(next.shift).toBeCloseTo(
      (current.shift as number) + 0.25 * (24 - (current.shift as number)),
      6,
    )
  })
})
