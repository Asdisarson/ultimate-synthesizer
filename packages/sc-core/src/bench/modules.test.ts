import { describe, expect, it } from 'vitest'
import {
  BENCH_MODULES,
  BENCH_RESERVED_CONTROLS,
  clampParam,
  defaultParams,
  MODULATOR_TYPES,
  moduleSpec,
  PROCESSOR_TYPES,
  paramSpec,
} from './modules.js'

describe('the Bench module catalog', () => {
  it('has eight processors and three modulators', () => {
    expect(PROCESSOR_TYPES).toEqual(['gen', 'play', 'band', 'pitch', 'time', 'gain', 'viz', 'comb'])
    expect(MODULATOR_TYPES).toEqual(['agitate', 'lever', 'peak'])
    expect(Object.keys(BENCH_MODULES).sort()).toEqual(
      [...PROCESSOR_TYPES, ...MODULATOR_TYPES].sort(),
    )
  })

  it('gives every param a range its default sits in, and an id that is a plain control name', () => {
    for (const spec of Object.values(BENCH_MODULES)) {
      const ids = spec.params.map((p) => p.id)
      expect(new Set(ids).size, spec.type).toBe(ids.length)
      for (const p of spec.params) {
        expect(p.id, `${spec.type}.${p.id}`).toMatch(/^[a-z][A-Za-z]*$/)
        expect(BENCH_RESERVED_CONTROLS, `${spec.type}.${p.id}`).not.toContain(p.id)
        expect(p.min, `${spec.type}.${p.id}`).toBeLessThan(p.max)
        expect(p.default).toBeGreaterThanOrEqual(p.min)
        expect(p.default).toBeLessThanOrEqual(p.max)
        if (p.curve === 'exp') expect(p.min, `${spec.type}.${p.id}`).toBeGreaterThan(0)
      }
    }
  })

  it('reads defaults, one spec and one param; an unknown one throws', () => {
    expect(defaultParams('comb')).toEqual(
      Object.fromEntries(moduleSpec('comb').params.map((p) => [p.id, p.default])),
    )
    expect(paramSpec('gen', 'freq').id).toBe('freq')
    expect(() => paramSpec('gen', 'nope')).toThrow(/gen has no param nope/)
    expect(() => moduleSpec('nope' as never)).toThrow(/unknown module/)
  })

  it('clamps a value into its param’s range and refuses a non-number', () => {
    const freq = paramSpec('gen', 'freq')
    expect(clampParam(freq, 1e9)).toBe(freq.max)
    expect(clampParam(freq, -5)).toBe(freq.min)
    expect(() => clampParam(freq, Number.NaN)).toThrow(/finite/)
  })

  it('the visualizer has no params, and only the player and the visualizer take a buffer', () => {
    expect(moduleSpec('viz').params).toEqual([])
    expect(
      Object.values(BENCH_MODULES)
        .filter((m) => m.buffer)
        .map((m) => m.type),
    ).toEqual(['play', 'viz'])
  })
})
