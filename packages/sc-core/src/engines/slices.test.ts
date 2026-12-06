import { describe, expect, it } from 'vitest'
import {
  SLICE_BASE_NOTE,
  SLICE_MAX,
  SLICE_MIN_GAP,
  SLICE_NONE,
  sliceBlockFrom,
  sliceEqualPoints,
  sliceIsKit,
  sliceNote,
  sliceOfNote,
  slicePoints,
  sliceSame,
  sliceSpans,
  sliceStale,
} from './slices.js'

describe('equal division', () => {
  it('cuts the sample into N slices of one length, the first at its start', () => {
    expect(sliceEqualPoints(1)).toEqual([0])
    expect(sliceEqualPoints(4)).toEqual([0, 0.25, 0.5, 0.75])
    expect(sliceEqualPoints(SLICE_MAX)).toHaveLength(16)
    expect(sliceEqualPoints(SLICE_MAX)[15]).toBe(15 / 16)
  })

  it('refuses a count that is not a whole number from 1 to 16', () => {
    for (const count of [0, 17, -1, 2.5, Number.NaN]) {
      expect(() => sliceEqualPoints(count)).toThrow(RangeError)
    }
  })
})

describe('slice points', () => {
  it('come out in order, whatever order they went in', () => {
    expect(slicePoints([0.5, 0, 0.25])).toEqual([0, 0.25, 0.5])
  })

  it('drop what is not a finite number, and pull a point before the sample to its start', () => {
    expect(slicePoints([0.5, 'x', Number.NaN, null, Number.POSITIVE_INFINITY, -0.2])).toEqual([
      0, 0.5,
    ])
  })

  it('keep a slice from being shorter than the gap: a point too close to the one before goes', () => {
    expect(slicePoints([0.2, 0.2, 0.2 + SLICE_MIN_GAP / 2, 0.4])).toEqual([0.2, 0.4])
  })

  it('drop a point at the very end of the sample: nothing would play from there', () => {
    expect(slicePoints([0, 0.5, 1, 1.5])).toEqual([0, 0.5])
    expect(slicePoints([0, 1 - SLICE_MIN_GAP / 2])).toEqual([0])
  })

  it('keep the first sixteen', () => {
    const many = Array.from({ length: 40 }, (_, i) => i / 40)
    expect(slicePoints(many)).toEqual(many.slice(0, SLICE_MAX))
  })

  it('are none for anything that is not a list', () => {
    for (const raw of [undefined, null, 'points', 3, { 0: 0.5 }])
      expect(slicePoints(raw)).toEqual([])
  })
})

describe('the note to slice lookup', () => {
  const kit = sliceBlockFrom({ points: [0, 0.25, 0.5, 0.75] })

  it('gives C1 the first slice and each next note the next one', () => {
    expect(SLICE_BASE_NOTE).toBe(24)
    expect(sliceOfNote(kit, 24)).toEqual({ start: 0, end: 0.25 })
    expect(sliceOfNote(kit, 25)).toEqual({ start: 0.25, end: 0.5 })
    expect(sliceNote(0)).toBe(24)
    expect(sliceNote(3)).toBe(27)
  })

  it('ends the last slice at the end of the sample', () => {
    expect(sliceOfNote(kit, 27)).toEqual({ start: 0.75, end: 1 })
  })

  it('has no slice for a note outside the kit', () => {
    expect(sliceOfNote(kit, 23)).toBeNull()
    expect(sliceOfNote(kit, 28)).toBeNull()
    expect(sliceOfNote(kit, 60)).toBeNull()
  })

  it('has no slice at all without slices', () => {
    expect(sliceOfNote(SLICE_NONE, 24)).toBeNull()
  })

  it('lists every slice from its point to the next', () => {
    expect(sliceSpans(sliceBlockFrom({ points: [0.1, 0.6] }))).toEqual([
      { start: 0.1, end: 0.6 },
      { start: 0.6, end: 1 },
    ])
    expect(sliceSpans(SLICE_NONE)).toEqual([])
  })
})

describe('the slices block', () => {
  it('is no slices for a file that holds none, or holds something else there', () => {
    for (const raw of [undefined, null, 7, 'kit', [], { points: 'x' }, { frames: 100 }]) {
      expect(sliceBlockFrom(raw)).toEqual(SLICE_NONE)
    }
  })

  it('reads its points as slice points and its frame count as a whole positive number', () => {
    expect(sliceBlockFrom({ points: [0.5, 0, 'x'], frames: 44_100 })).toEqual({
      points: [0, 0.5],
      frames: 44_100,
    })
    for (const frames of [0, -4, 1.5, 'many', null, undefined]) {
      expect(sliceBlockFrom({ points: [0], frames }).frames).toBeNull()
    }
  })

  it('is a kit once it holds a slice', () => {
    expect(sliceIsKit(SLICE_NONE)).toBe(false)
    expect(sliceIsKit(sliceBlockFrom({ points: [0] }))).toBe(true)
  })

  it('is the same as another with the same points and frame count', () => {
    const a = sliceBlockFrom({ points: [0, 0.5], frames: 100 })
    expect(sliceSame(a, sliceBlockFrom({ points: [0.5, 0], frames: 100 }))).toBe(true)
    expect(sliceSame(a, sliceBlockFrom({ points: [0, 0.6], frames: 100 }))).toBe(false)
    expect(sliceSame(a, sliceBlockFrom({ points: [0, 0.5], frames: 200 }))).toBe(false)
    expect(sliceSame(a, sliceBlockFrom({ points: [0], frames: 100 }))).toBe(false)
    expect(sliceSame(SLICE_NONE, sliceBlockFrom({}))).toBe(true)
  })
})

describe('stale slices', () => {
  it('are slices cut from a sample of another length than the one loaded', () => {
    const cut = sliceBlockFrom({ points: [0, 0.3], frames: 1000 })
    expect(sliceStale(cut, 1000)).toBe(false)
    expect(sliceStale(cut, 2000)).toBe(true)
  })

  it('are never an equal division (it fits any sample), nor anything while no sample is loaded', () => {
    expect(sliceStale(sliceBlockFrom({ points: [0, 0.5] }), 2000)).toBe(false)
    expect(sliceStale(sliceBlockFrom({ points: [0, 0.3], frames: 1000 }), undefined)).toBe(false)
    expect(sliceStale(SLICE_NONE, 2000)).toBe(false)
  })
})
