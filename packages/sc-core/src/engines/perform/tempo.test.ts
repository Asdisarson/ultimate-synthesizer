import { describe, expect, it } from 'vitest'
import {
  BPM_MAX,
  BPM_MIN,
  beatAtTime,
  msPerBeat,
  normalizeBpm,
  TAP_COUNT,
  TAP_RESET_MS,
  type TapState,
  tapTempo,
  timeAtBeat,
} from './tempo.js'

describe('internal tempo', () => {
  it('runs 20-300 BPM', () => {
    expect(BPM_MIN).toBe(20)
    expect(BPM_MAX).toBe(300)
  })

  it('rounds to 0.1 BPM and clamps into range', () => {
    expect(normalizeBpm(120)).toBe(120)
    expect(normalizeBpm(120.04)).toBe(120)
    expect(normalizeBpm(120.06)).toBe(120.1)
    expect(normalizeBpm(97.36)).toBe(97.4)
    expect(normalizeBpm(5)).toBe(20)
    expect(normalizeBpm(1000)).toBe(300)
  })

  it('has no float dust after rounding', () => {
    for (let tenth = 200; tenth <= 3000; tenth += 7) {
      const bpm = normalizeBpm(tenth / 10 + 0.01)
      expect(bpm * 10).toBe(Math.round(bpm * 10))
    }
  })
})

describe('beat and time', () => {
  const line = { anchorMs: 10_000, anchorBeat: 4, bpm: 120 }

  it('a beat at 120 BPM is 500 ms', () => {
    expect(msPerBeat(120)).toBe(500)
    expect(msPerBeat(60)).toBe(1000)
  })

  it('counts beats from the anchor at the tempo', () => {
    expect(beatAtTime(line, 10_000)).toBe(4)
    expect(beatAtTime(line, 10_500)).toBe(5)
    expect(beatAtTime(line, 10_250)).toBe(4.5)
    expect(beatAtTime(line, 9_000)).toBe(2)
  })

  it('timeAtBeat is beatAtTime inverted', () => {
    for (const beat of [-3, 0, 4, 4.125, 17.5, 1000]) {
      expect(beatAtTime(line, timeAtBeat(line, beat))).toBeCloseTo(beat, 9)
    }
    expect(timeAtBeat({ ...line, bpm: 90 }, 5)).toBeCloseTo(10_000 + 60_000 / 90, 9)
  })
})

describe('tap tempo', () => {
  const tapAll = (times: readonly number[]): TapState => {
    let state: TapState = { taps: [], bpm: null }
    for (const time of times) state = tapTempo(state.taps, time)
    return state
  }

  it('one tap gives no tempo yet; two give the interval between them', () => {
    expect(tapAll([1000]).bpm).toBeNull()
    expect(tapAll([1000, 1500]).bpm).toBe(120)
    // a doubled event at the same instant is ignored, not read as 300 BPM
    expect(tapAll([1000, 1000]).bpm).toBeNull()
    expect(tapAll([1000, 1500, 1500]).bpm).toBe(120)
  })

  it('averages over the last 4 taps', () => {
    expect(TAP_COUNT).toBe(4)
    // Intervals 500, 600, 400: mean 500 → 120 BPM.
    expect(tapAll([0, 500, 1100, 1500]).bpm).toBe(120)
    // A fifth tap drops the first: intervals 600, 400, 600 → mean 533.3 → 112.5.
    expect(tapAll([0, 500, 1100, 1500, 2100]).bpm).toBe(112.5)
    expect(tapAll([0, 500, 1100, 1500, 2100]).taps).toEqual([500, 1100, 1500, 2100])
  })

  it('starts over after 2 s without a tap', () => {
    expect(TAP_RESET_MS).toBe(2000)
    const state = tapAll([0, 500, 1000, 3001])
    expect(state.taps).toEqual([3001])
    expect(state.bpm).toBeNull()
    // Exactly 2 s still counts as the same run.
    expect(tapAll([0, 2000]).bpm).toBe(30)
  })

  it('a tap that goes back in time starts over', () => {
    expect(tapAll([1000, 1500, 1200]).taps).toEqual([1200])
  })

  it('clamps and rounds what it measures', () => {
    expect(tapAll([0, 100]).bpm).toBe(300)
    expect(tapAll([0, 457]).bpm).toBe(131.3)
  })
})
