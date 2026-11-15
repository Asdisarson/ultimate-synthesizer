import { describe, expect, it } from 'vitest'
import { waveFraction, waveformPath } from './waveform.js'

/** Every "x y" pair in a path, in order. */
function points(path: string): Array<[number, number]> {
  return [...path.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])])
}

describe('waveformPath', () => {
  const box = { width: 100, height: 40 }

  it('is one closed, mirrored outline: the top edge out, the bottom edge back', () => {
    const path = waveformPath([0.5, 1, 0.25], box)
    expect(path.startsWith('M')).toBe(true)
    expect(path.endsWith('Z')).toBe(true)
    const pts = points(path)
    expect(pts).toHaveLength(6)
    const top = pts.slice(0, 3)
    const bottom = pts.slice(3).reverse()
    for (const [i, [x, y]] of top.entries()) {
      expect(bottom[i]?.[0]).toBeCloseTo(x)
      expect(20 - y).toBeCloseTo((bottom[i]?.[1] ?? 0) - 20) // mirrored about the axis
    }
    expect(top.map(([x]) => x)).toEqual([0, 50, 100]) // spans the full width
  })

  it('normalizes to the loudest peak, so the clip fills the box', () => {
    const quiet = points(waveformPath([0.1, 0.2, 0.05], box))
    const loud = points(waveformPath([0.5, 1, 0.25], box))
    expect(quiet).toEqual(loud) // same shape, whatever the clip's level
    expect(Math.min(...loud.map(([, y]) => y))).toBe(0) // loudest peak touches the top
    expect(Math.max(...loud.map(([, y]) => y))).toBe(40) // and the bottom
  })

  it('lays silence flat on the axis — no minimum bar height', () => {
    const pts = points(waveformPath([1, 0, 1], box))
    expect(pts[1]).toEqual([50, 20])
    expect(pts[4]).toEqual([50, 20])
  })

  it('draws an all-silent or empty clip as a flat line, never NaN', () => {
    for (const peaks of [[0, 0, 0], [], [Number.NaN, -1]]) {
      const path = waveformPath(peaks, box)
      expect(path).not.toContain('NaN')
      for (const [, y] of points(path)) expect(y).toBe(20)
    }
  })

  it('handles a single slice by spanning the width with it', () => {
    const pts = points(waveformPath([0.4], box))
    expect(pts.map(([x]) => x)).toEqual([0, 100, 100, 0])
  })
})

describe('waveFraction', () => {
  it('is how far across the overview the pointer is', () => {
    expect(waveFraction(100, 100, 400)).toBe(0)
    expect(waveFraction(300, 100, 400)).toBe(0.5)
    expect(waveFraction(500, 100, 400)).toBe(1)
  })

  it('stops at the ends when the pointer leaves the overview', () => {
    expect(waveFraction(-50, 100, 400)).toBe(0)
    expect(waveFraction(9000, 100, 400)).toBe(1)
  })

  it('is 0 for an overview with no width, or a pointer that is no number', () => {
    expect(waveFraction(300, 100, 0)).toBe(0)
    expect(waveFraction(Number.NaN, 100, 400)).toBe(0)
  })
})
