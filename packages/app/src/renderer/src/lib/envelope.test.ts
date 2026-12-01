import { describe, expect, it } from 'vitest'
import {
  adsrAreaPath,
  adsrLinePath,
  adsrLivePoint,
  adsrPoints,
  dragAdsr,
  adsrPoints as livePoints,
  nearestNode,
  PLATEAU_CROSS_MS,
} from './envelope.js'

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

describe('dragAdsr', () => {
  const env = { attack: 0.05, decay: 0.3, sustain: 0.7, release: 0.4 }
  const at = (next: Partial<typeof env>, node: number) =>
    adsrPoints({ ...env, ...next }, box)[node + 1]

  it('puts the peak under the pointer by changing attack only', () => {
    const next = dragAdsr('peak', env, { x: 60, y: 40 }, box)
    expect(Object.keys(next)).toEqual(['attack'])
    expect(at(next, 0)?.x).toBeCloseTo(60, 6)
    expect(next.attack).toBeGreaterThan(env.attack)
  })

  it('puts the decay end under the pointer: decay sideways, sustain up and down', () => {
    const next = dragAdsr('decayEnd', env, { x: 120, y: 30 }, box)
    expect(Object.keys(next).sort()).toEqual(['decay', 'sustain'])
    expect(at(next, 1)?.x).toBeCloseTo(120, 6)
    expect(at(next, 1)?.y).toBeCloseTo(30, 6)
  })

  it('puts the sustain end under the pointer: release sideways, sustain up and down', () => {
    const next = dragAdsr('sustainEnd', env, { x: 150, y: 50 }, box)
    expect(Object.keys(next).sort()).toEqual(['release', 'sustain'])
    expect(at(next, 2)?.x).toBeCloseTo(150, 6)
    expect(at(next, 2)?.y).toBeCloseTo(50, 6)
  })

  it('lengthens the release as the sustain end moves left', () => {
    const left = dragAdsr('sustainEnd', env, { x: 110, y: 50 }, box)
    const right = dragAdsr('sustainEnd', env, { x: 170, y: 50 }, box)
    expect(left.release ?? 0).toBeGreaterThan(right.release ?? 0)
  })

  it('stays finite and non-negative for a pointer anywhere, in or out of the box', () => {
    for (const node of ['peak', 'decayEnd', 'sustainEnd'] as const) {
      for (const x of [-500, 0, 4, 120, 236, 240, 900]) {
        for (const y of [-500, 0, 40, 80, 900]) {
          for (const value of Object.values(dragAdsr(node, env, { x, y }, box))) {
            expect(Number.isFinite(value)).toBe(true)
            expect(value).toBeGreaterThanOrEqual(0)
          }
        }
      }
    }
  })

  it('keeps sustain between 0 and 1', () => {
    expect(dragAdsr('decayEnd', env, { x: 100, y: -50 }, box).sustain).toBe(1)
    expect(dragAdsr('decayEnd', env, { x: 100, y: 500 }, box).sustain).toBe(0)
  })

  it('stays finite from an all-zero envelope (no param goes that low)', () => {
    const zero = { attack: 0, decay: 0, sustain: 0, release: 0 }
    for (const node of ['peak', 'decayEnd', 'sustainEnd'] as const) {
      for (const value of Object.values(dragAdsr(node, zero, { x: 60, y: 40 }, box))) {
        expect(Number.isFinite(value)).toBe(true)
      }
    }
  })

  it('follows the pointer from the shortest times the params allow', () => {
    const shortest = { attack: 0.001, decay: 0.001, sustain: 0.5, release: 0.001 }
    const next = dragAdsr('peak', shortest, { x: 100, y: 40 }, box)
    expect(adsrPoints({ ...shortest, ...next }, box)[1]?.x).toBeCloseTo(100, 6)
  })
})

describe('nearestNode', () => {
  const points = adsrPoints({ attack: 0.05, decay: 0.3, sustain: 0.7, release: 0.4 }, box)

  it('takes the dot nearest the press, not the one drawn last', () => {
    const [, peak, decayEnd, sustainEnd] = points
    expect(nearestNode(points, { x: (peak?.x ?? 0) + 3, y: (peak?.y ?? 0) + 3 })).toBe('peak')
    expect(nearestNode(points, { x: (decayEnd?.x ?? 0) - 4, y: decayEnd?.y ?? 0 })).toBe('decayEnd')
    expect(nearestNode(points, { x: (sustainEnd?.x ?? 0) + 4, y: sustainEnd?.y ?? 0 })).toBe(
      'sustainEnd',
    )
  })

  it('splits two dots on one spot by the side the press lands on', () => {
    // A full sustain and the shortest decay: the peak and the decay end coincide.
    const stacked = adsrPoints({ attack: 0.3, decay: 0, sustain: 1, release: 0.4 }, box)
    const spot = stacked[1] ?? { x: 0, y: 0 }
    expect(nearestNode(stacked, { x: spot.x - 3, y: spot.y })).toBe('peak')
    expect(nearestNode(stacked, { x: spot.x + 3, y: spot.y })).toBe('decayEnd')
  })
})

describe('adsrLivePoint (where a held note is on the drawing, #216)', () => {
  const env = { attack: 0.1, decay: 0.2, sustain: 0.5, release: 0.4 }
  const box = { width: 240, height: 88, inset: 5 }
  const [start, peak, decayEnd, sustainEnd, end] = livePoints(env, box) as [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
  ]

  it('climbs the attack, falls the decay, crosses the plateau and waits at its end', () => {
    expect(adsrLivePoint(env, box, 0, null)).toEqual(start)
    const midAttack = adsrLivePoint(env, box, 50, null)
    expect(midAttack?.x).toBeCloseTo((start.x + peak.x) / 2, 5)
    expect(midAttack?.y).toBeCloseTo((start.y + peak.y) / 2, 5)
    expect(adsrLivePoint(env, box, 200, null)?.y).toBeCloseTo((peak.y + decayEnd.y) / 2, 5)
    expect(adsrLivePoint(env, box, 300 + PLATEAU_CROSS_MS / 2, null)?.x).toBeCloseTo(
      (decayEnd.x + sustainEnd.x) / 2,
      5,
    )
    expect(adsrLivePoint(env, box, 60_000, null)).toEqual(sustainEnd)
  })

  it('once let go, runs down the release and is gone when it is over', () => {
    expect(adsrLivePoint(env, box, 5000, 0)).toEqual(sustainEnd)
    expect(adsrLivePoint(env, box, 5000, 200)?.x).toBeCloseTo((sustainEnd.x + end.x) / 2, 5)
    expect(adsrLivePoint(env, box, 5000, 400)).toBeNull()
    expect(adsrLivePoint(env, box, 5000, 9999)).toBeNull()
  })

  it('a zero or broken time never divides by nothing', () => {
    const instant = { attack: 0, decay: 0, sustain: 1, release: Number.NaN }
    const point = adsrLivePoint(instant, box, 0.5, null)
    expect(Number.isFinite(point?.x)).toBe(true)
    expect(adsrLivePoint(instant, box, 10, 2)).toBeNull()
  })
})
