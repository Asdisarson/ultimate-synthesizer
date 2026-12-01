import { FM4_ALGORITHMS } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { decayPath, fm4Places } from './EnginePictures.js'

describe("FM 4's diagram (#216)", () => {
  const rowsOf = (index: number) => {
    const places = fm4Places(FM4_ALGORITHMS[index] as (typeof FM4_ALGORITHMS)[number])
    return Object.fromEntries(places.map((place) => [place.op, place.row]))
  }

  it('puts every carrier on the bottom row and a modulator above all it feeds, in all eight', () => {
    FM4_ALGORITHMS.forEach((algorithm, index) => {
      const rows = rowsOf(index)
      for (const carrier of algorithm.carriers) expect(rows[carrier]).toBe(0)
      algorithm.mods.forEach((mods, target) => {
        for (const mod of mods) expect(rows[mod]).toBeGreaterThan(rows[target + 1] as number)
      })
    })
  })

  it('a chain stands four high, four plain sines stand side by side', () => {
    expect(rowsOf(0)).toEqual({ 1: 0, 2: 1, 3: 2, 4: 3 })
    const flat = fm4Places(FM4_ALGORITHMS[7] as (typeof FM4_ALGORITHMS)[number])
    expect(flat.map((place) => place.row)).toEqual([0, 0, 0, 0])
    expect(flat.map((place) => place.column)).toEqual([0, 1, 2, 3])
  })

  it('no two operators share a place', () => {
    FM4_ALGORITHMS.forEach((_, index) => {
      const places = fm4Places(FM4_ALGORITHMS[index] as (typeof FM4_ALGORITHMS)[number])
      expect(new Set(places.map((place) => `${place.row}:${place.column}`)).size).toBe(4)
    })
  })
})

describe("the Drum's decays (#216)", () => {
  const xs = (path: string) =>
    [...path.matchAll(/[ML](-?[\d.]+) /g)].map((match) => Number(match[1]))

  it('the longest decay spans its slot, a shorter one its share, and none vanishes', () => {
    expect(Math.max(...xs(decayPath(2, 2, 10, 30, 0, 80)))).toBeCloseTo(40, 1)
    expect(Math.max(...xs(decayPath(1, 2, 10, 30, 0, 80)))).toBeCloseTo(25, 1)
    expect(Math.max(...xs(decayPath(0, 2, 10, 30, 0, 80)))).toBeGreaterThan(10)
    expect(decayPath(1, 0, 10, 30, 0, 80)).not.toContain('NaN')
  })
})
