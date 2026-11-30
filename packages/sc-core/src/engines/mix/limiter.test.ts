import { describe, expect, it } from 'vitest'
import { LIMITER_CEILING, limiterWork } from './limiter.js'

const strip = (peak: number) => ({ peaks: [peak, peak * 0.9], rms: [0, 0] })

describe('limiterWork (#183)', () => {
  it('a quiet mix lights nothing and marks nothing', () => {
    const frame = { peaks: [0.3], rms: [0.1], prePeaks: [0.3, 0.2], strips: [strip(0.3)] }
    expect(limiterWork(frame, 1)).toEqual({ limiting: false, loudest: [] })
    // Exactly at the ceiling the limiter has nothing to take off.
    expect(limiterWork({ prePeaks: [LIMITER_CEILING] }, 1).limiting).toBe(false)
  })

  it('no frame, or a frame without the tap before the limiter, is not limiting', () => {
    expect(limiterWork(null, 7).limiting).toBe(false)
    expect(limiterWork({ strips: [strip(2)] }, 7).limiting).toBe(false)
  })

  it('a reading that is not a number is not limiting', () => {
    expect(limiterWork({ prePeaks: [Number.NaN, 0.2] }, 1).limiting).toBe(false)
  })

  it('a peak over the ceiling before the limiter lights it, on either channel', () => {
    expect(limiterWork({ prePeaks: [0.2, 1.4] }, 0)).toEqual({ limiting: true, loudest: [] })
  })

  it('marks the loudest engine strip, and any within 3 dB of it; never a return', () => {
    const frame = {
      prePeaks: [1.5, 1.5],
      // Seven engines, then the two returns: the delay return is loud but is no engine.
      strips: [0.1, 1.2, 0.2, 0.9, 0.5, 0, 0, 0.05, 3].map(strip),
    }
    // 0.9 is 2.5 dB under 1.2; 0.5 is 7.6 dB under.
    expect(limiterWork(frame, 7)).toEqual({ limiting: true, loudest: [1, 3] })
  })

  it('limiting with silent strips (the returns alone) marks none', () => {
    expect(limiterWork({ prePeaks: [1.2], strips: [strip(0), strip(0)] }, 2).loudest).toEqual([])
  })
})
