import { describe, expect, it } from 'vitest'
import { adsrAreaPath, adsrLinePath, adsrPoints } from './envelope.js'

const box = { width: 240, height: 80, inset: 4 }

describe('adsrPoints', () => {
  const env = { attack: 0.01, decay: 0.3, sustain: 0.7, release: 0.4 }
  const points = adsrPoints(env, box)

  it('returns start, peak, decay end, sustain end and release end', () => {
    expect(points).toHaveLength(5)
  })

  it('starts bottom-left and ends bottom-right inside the inset box', () => {
    const [first] = points
    const last = points.at(-1)
    expect(first).toEqual({ x: 4, y: 76 })
    expect(last).toEqual({ x: 236, y: 76 })
  })

  it('peaks at the top and holds the sustain level', () => {
    expect(points[1]?.y).toBe(4)
    const sustainY = 76 - 0.7 * 72
    expect(points[2]?.y).toBeCloseTo(sustainY)
    expect(points[3]?.y).toBeCloseTo(sustainY)
  })

  it('has monotonic x and stays in bounds', () => {
    for (let i = 1; i < points.length; i++) {
      expect(points[i]?.x).toBeGreaterThanOrEqual(points[i - 1]?.x ?? 0)
    }
    for (const point of points) {
      expect(point.x).toBeGreaterThanOrEqual(4)
      expect(point.x).toBeLessThanOrEqual(236)
      expect(point.y).toBeGreaterThanOrEqual(4)
      expect(point.y).toBeLessThanOrEqual(76)
    }
  })

  it('gives a longer stage a wider segment', () => {
    const slow = adsrPoints({ ...env, attack: 2 }, box)
    const fast = adsrPoints({ ...env, attack: 0.001 }, box)
    const width = (p: typeof points) => (p[1]?.x ?? 0) - (p[0]?.x ?? 0)
    expect(width(slow)).toBeGreaterThan(width(fast))
  })

  it('never produces NaN, even with every time at zero', () => {
    const zero = adsrPoints({ attack: 0, decay: 0, sustain: 0, release: 0 }, box)
    for (const point of zero) {
      expect(Number.isFinite(point.x)).toBe(true)
      expect(Number.isFinite(point.y)).toBe(true)
    }
  })

  it('reads a non-finite stage time as zero, so one bad value cannot blank the drawing', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const stage of ['attack', 'decay', 'release'] as const) {
        const drawn = adsrPoints({ ...env, [stage]: bad }, box)
        expect(drawn).toEqual(adsrPoints({ ...env, [stage]: 0 }, box))
      }
    }
  })

  it('stays in bounds with monotonic x across the whole knob range', () => {
    // Every stage at the catalog's extremes (1 ms … 20 s), sustain 0..1.
    const times = [0, 0.001, 0.01, 0.1, 1, 10, 20]
    for (const attack of times) {
      for (const decay of times) {
        for (const release of times) {
          for (const sustain of [0, 0.5, 1]) {
            const drawn = adsrPoints({ attack, decay, sustain, release }, box)
            for (let i = 1; i < drawn.length; i++) {
              expect(drawn[i]?.x).toBeGreaterThanOrEqual(drawn[i - 1]?.x ?? Number.NaN)
            }
            for (const point of drawn) {
              expect(point.x).toBeGreaterThanOrEqual(4)
              expect(point.x).toBeLessThanOrEqual(236)
              expect(point.y).toBeGreaterThanOrEqual(4)
              expect(point.y).toBeLessThanOrEqual(76)
            }
          }
        }
      }
    }
  })

  it('clamps sustain to 0..1', () => {
    const loud = adsrPoints({ ...env, sustain: 3 }, box)
    expect(loud[2]?.y).toBe(4)
  })
})

describe('adsr paths', () => {
  const points = adsrPoints({ attack: 0.1, decay: 0.2, sustain: 0.5, release: 0.3 }, box)

  it('draws the line through every point', () => {
    const d = adsrLinePath(points)
    expect(d.startsWith('M4 76')).toBe(true)
    expect(d.match(/L/g)).toHaveLength(4)
  })

  it('closes the area along the baseline', () => {
    expect(adsrAreaPath(points).endsWith('Z')).toBe(true)
  })
})
