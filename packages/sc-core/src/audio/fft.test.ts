import { describe, expect, it } from 'vitest'
import { fft } from './fft.js'

/** O(N²) reference transform: X[k] = Σ x[n]·e^(−2πi·kn/N). */
function naiveDft(re: Float64Array, im: Float64Array): { re: Float64Array; im: Float64Array } {
  const n = re.length
  const outRe = new Float64Array(n)
  const outIm = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    let sumRe = 0
    let sumIm = 0
    for (let t = 0; t < n; t++) {
      const angle = (-2 * Math.PI * k * t) / n
      const xr = re[t] as number
      const xi = im[t] as number
      sumRe += xr * Math.cos(angle) - xi * Math.sin(angle)
      sumIm += xr * Math.sin(angle) + xi * Math.cos(angle)
    }
    outRe[k] = sumRe
    outIm[k] = sumIm
  }
  return { re: outRe, im: outIm }
}

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('fft', () => {
  it.each([2, 8, 64, 1024])('matches a naive DFT on random complex input (N=%i)', (n) => {
    const random = seeded(n)
    const re = Float64Array.from({ length: n }, () => random() * 2 - 1)
    const im = Float64Array.from({ length: n }, () => random() * 2 - 1)
    const expected = naiveDft(re, im)
    fft(re, im)
    for (let k = 0; k < n; k++) {
      expect(re[k]).toBeCloseTo(expected.re[k] as number, 9)
      expect(im[k]).toBeCloseTo(expected.im[k] as number, 9)
    }
  })

  it('puts a bin-centred cosine into bins k and N−k only', () => {
    const n = 256
    const bin = 10
    const re = Float64Array.from({ length: n }, (_, t) => Math.cos((2 * Math.PI * bin * t) / n))
    const im = new Float64Array(n)
    fft(re, im)
    for (let k = 0; k < n; k++) {
      const magnitude = Math.hypot(re[k] as number, im[k] as number)
      expect(magnitude).toBeCloseTo(k === bin || k === n - bin ? n / 2 : 0, 9)
    }
  })

  it('gives the same answer on repeated calls of one size (cached tables)', () => {
    const make = () => Float64Array.from({ length: 512 }, (_, t) => Math.sin(t * 0.37))
    const firstRe = make()
    const firstIm = new Float64Array(512)
    fft(firstRe, firstIm)
    const secondRe = make()
    const secondIm = new Float64Array(512)
    fft(secondRe, secondIm)
    expect(Array.from(secondRe)).toEqual(Array.from(firstRe))
    expect(Array.from(secondIm)).toEqual(Array.from(firstIm))
  })

  it('rejects lengths that are not a power of two', () => {
    expect(() => fft(new Float64Array(12), new Float64Array(12))).toThrow(/power of two/)
    expect(() => fft(new Float64Array(0), new Float64Array(0))).toThrow(/power of two/)
  })

  it('rejects mismatched real/imaginary lengths', () => {
    expect(() => fft(new Float64Array(8), new Float64Array(4))).toThrow(/length/)
  })
})
