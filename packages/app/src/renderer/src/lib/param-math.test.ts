import { ENGINES, getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { clampValue, fromNorm, type ParamRange, quantize, toNorm } from './param-math.js'

function paramOf(engineId: Parameters<typeof getEngine>[0], id: string): ParamDef {
  const param = getEngine(engineId).params.find((p) => p.id === id)
  if (!param) throw new Error(`no param ${engineId}.${id}`)
  return param
}

/** A synthetic range, so a test can pin behaviour no catalog param shows. */
function range(spec: Partial<ParamRange>): ParamRange {
  return { kind: 'continuous', curve: 'lin', min: 0, max: 1, default: 0, step: 0.001, ...spec }
}

const everyParam = ENGINES.flatMap((engine) =>
  engine.params.map((param) => [`${engine.id}.${param.id}`, param] as const),
)

describe('toNorm', () => {
  it('maps a linear param onto 0..1', () => {
    const sub = paramOf('subtractive', 'sub')
    expect(toNorm(sub, 0)).toBe(0)
    expect(toNorm(sub, 0.25)).toBeCloseTo(0.25)
    expect(toNorm(sub, 1)).toBe(1)
  })

  it('maps an exp param geometrically', () => {
    const cutoff = paramOf('subtractive', 'cutoff') // 30..18000
    expect(toNorm(cutoff, 30)).toBe(0)
    expect(toNorm(cutoff, 18_000)).toBeCloseTo(1)
    // The geometric midpoint sits at the knob's centre.
    expect(toNorm(cutoff, Math.sqrt(30 * 18_000))).toBeCloseTo(0.5)
  })

  it('clamps out-of-range and non-finite values', () => {
    const cutoff = paramOf('subtractive', 'cutoff')
    expect(toNorm(cutoff, 5)).toBe(0)
    expect(toNorm(cutoff, 40_000)).toBe(1)
    expect(toNorm(cutoff, Number.NaN)).toBe(0)
    expect(toNorm(paramOf('subtractive', 'sub'), -3)).toBe(0)
  })
})

describe('fromNorm', () => {
  it('maps 0..1 back onto a linear range', () => {
    const tune = paramOf('sampler', 'tune') // −24..24
    expect(fromNorm(tune, 0)).toBe(-24)
    expect(fromNorm(tune, 0.5)).toBe(0)
    expect(fromNorm(tune, 0.75)).toBe(12)
    expect(fromNorm(tune, 1)).toBe(24)
  })

  it('maps 0..1 back geometrically for an exp param, hitting both ends exactly', () => {
    const cutoff = paramOf('subtractive', 'cutoff')
    expect(fromNorm(cutoff, 0)).toBe(30)
    expect(fromNorm(cutoff, 1)).toBe(18_000)
    expect(fromNorm(cutoff, 0.5)).toBeCloseTo(Math.sqrt(30 * 18_000), 6)
    // Equal knob travel is an equal frequency ratio.
    const ratio = (a: number, b: number) => fromNorm(cutoff, b) / fromNorm(cutoff, a)
    expect(ratio(0.1, 0.2)).toBeCloseTo(ratio(0.7, 0.8), 9)
  })

  it('lands exactly on max even where the float formula overshoots it', () => {
    // 0.3 · (0.7 / 0.3) ** 1 is 0.7000000000000001 in floating point.
    expect(fromNorm(range({ curve: 'exp', min: 0.3, max: 0.7 }), 1)).toBe(0.7)
  })

  it('clamps the position, and reads a non-finite one as the bottom', () => {
    const sub = paramOf('subtractive', 'sub')
    expect(fromNorm(sub, -0.5)).toBe(0)
    expect(fromNorm(sub, 1.5)).toBe(1)
    expect(fromNorm(sub, Number.NaN)).toBe(0)
  })

  it.each(everyParam)('round-trips %s through toNorm', (_, param) => {
    for (let i = 0; i <= 20; i++) {
      const norm = i / 20
      expect(toNorm(param, fromNorm(param, norm))).toBeCloseTo(norm, 9)
    }
    for (const value of [param.min, param.default, param.max]) {
      expect(fromNorm(param, toNorm(param, value))).toBeCloseTo(value, 9)
    }
  })
})

describe('exp params need min > 0', () => {
  const zeroMin = range({ curve: 'exp', min: 0, max: 10 })
  const negativeMin = range({ curve: 'exp', min: -1, max: 10 })

  it('throws instead of mapping a range log() cannot span', () => {
    expect(() => toNorm(zeroMin, 1)).toThrow(/exp.*min > 0/)
    expect(() => fromNorm(zeroMin, 0.5)).toThrow(/exp.*min > 0/)
    expect(() => toNorm(negativeMin, 1)).toThrow(/exp.*min > 0/)
    expect(() => fromNorm(negativeMin, 0.5)).toThrow(/exp.*min > 0/)
  })

  it('throws on an empty or inverted range', () => {
    expect(() => toNorm(range({ min: 1, max: 1 }), 1)).toThrow(/max > min/)
    expect(() => fromNorm(range({ min: 2, max: 1 }), 0.5)).toThrow(/max > min/)
  })

  it('holds for every catalog param', () => {
    for (const [, param] of everyParam) {
      expect(() => fromNorm(param, 0.5)).not.toThrow()
    }
  })
})

describe('clampValue', () => {
  const level = paramOf('subtractive', 'level') // −60..6 dB, default 0

  it('holds a value inside the range', () => {
    expect(clampValue(level, -80)).toBe(-60)
    expect(clampValue(level, 12)).toBe(6)
    expect(clampValue(level, -3.25)).toBe(-3.25)
  })

  it('reads a non-finite value as the default, never NaN', () => {
    const cutoff = paramOf('subtractive', 'cutoff')
    expect(clampValue(cutoff, Number.NaN)).toBe(cutoff.default)
    expect(clampValue(cutoff, Number.POSITIVE_INFINITY)).toBe(cutoff.default)
  })
})

describe('quantize', () => {
  it('snaps to the step grid, without float drift', () => {
    const sub = paramOf('subtractive', 'sub') // step 0.001
    expect(quantize(sub, 0.30000000004)).toBe(0.3)
    expect(quantize(sub, 0.1 + 0.2)).toBe(0.3)
    expect(quantize(sub, 0.12345)).toBe(0.123)
    expect(quantize(paramOf('subtractive', 'cutoff'), 1234.6)).toBe(1235)
    expect(quantize(paramOf('subtractive', 'level'), -3.04)).toBe(-3)
  })

  it('counts steps from min, not from zero', () => {
    const offset = range({ min: 0.3, max: 10, step: 1 })
    expect(quantize(offset, 2.6)).toBe(2.3)
    expect(quantize(offset, 2.9)).toBe(3.3)
  })

  it('keeps max reachable when the grid overshoots it', () => {
    const offset = range({ min: 0.3, max: 10, step: 1 })
    expect(quantize(offset, 10)).toBe(10)
    expect(quantize(offset, 9.9)).toBe(10)
  })

  it('rounds int, toggle and choice params to whole values', () => {
    expect(quantize(paramOf('additive', 'partials'), 16.4)).toBe(16)
    expect(quantize(paramOf('additive', 'partials'), 16.6)).toBe(17)
    expect(quantize(paramOf('sampler', 'loop'), 0.7)).toBe(1)
    expect(quantize(paramOf('physical', 'model'), 1.4)).toBe(1)
  })

  it('clamps first, and reads a non-finite value as the default', () => {
    const partials = paramOf('additive', 'partials') // 1..32, default 16
    expect(quantize(partials, 99)).toBe(32)
    expect(quantize(partials, -4)).toBe(1)
    expect(quantize(partials, Number.NaN)).toBe(16)
  })

  it.each(everyParam)('leaves %s on its own grid at min, default and max', (_, param) => {
    for (const value of [param.min, param.default, param.max]) {
      expect(quantize(param, value)).toBe(value)
    }
  })
})
