import { SLICE_NONE, sliceEqualPoints } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { SLICE_DRAG_GAP, sliceCountStep, sliceDragged, sliceView } from './slice-view.js'

describe('sliceView', () => {
  it('shows nothing for a Sampler without slices, or before main has said', () => {
    for (const slices of [undefined, SLICE_NONE]) {
      expect(sliceView(slices, 1000)).toEqual({
        kit: false,
        lines: [],
        stale: false,
        summary: null,
      })
    }
  })

  it('draws a line where each slice starts, flagged with its note from C1', () => {
    const view = sliceView({ points: [0, 0.25, 0.5, 0.75], frames: null }, 1000)
    expect(view.kit).toBe(true)
    expect(view.lines).toEqual([
      { at: 0, label: 'C1' },
      { at: 0.25, label: 'C♯1' },
      { at: 0.5, label: 'D1' },
      { at: 0.75, label: 'D♯1' },
    ])
  })

  it('sums the kit up in the glossary’s words: how many slices, on which notes', () => {
    expect(sliceView({ points: [0.1], frames: null }, undefined).summary).toBe('1 slice on C1')
    expect(sliceView({ points: [0, 0.5], frames: null }, undefined).summary).toBe(
      '2 slices, C1 to C♯1',
    )
    expect(sliceView({ points: sliceEqualPoints(16), frames: null }, undefined).summary).toBe(
      '16 slices, C1 to D♯2',
    )
  })

  it('is stale when the slices were cut from a sample of another length than the one loaded', () => {
    const cut = { points: [0, 0.3], frames: 1000 }
    expect(sliceView(cut, 1000).stale).toBe(false)
    expect(sliceView(cut, 2000).stale).toBe(true)
    // Nothing loaded (SC off): nothing to compare with.
    expect(sliceView(cut, undefined).stale).toBe(false)
    // An equal division fits any sample.
    expect(sliceView({ points: [0, 0.5], frames: null }, 2000).stale).toBe(false)
  })
})

describe('sliceDragged', () => {
  const points = [0, 0.25, 0.5, 0.75]

  it('puts the dragged point where it was asked, and leaves the others', () => {
    expect(sliceDragged(points, 1, 0.3)).toEqual([0, 0.3, 0.5, 0.75])
    expect(sliceDragged(points, 0, 0.1)).toEqual([0.1, 0.25, 0.5, 0.75])
  })

  it('stops short of its neighbours: slices keep their order and never close up', () => {
    expect(sliceDragged(points, 1, 0.9)[1]).toBeCloseTo(0.5 - SLICE_DRAG_GAP, 10)
    expect(sliceDragged(points, 2, 0)[2]).toBeCloseTo(0.25 + SLICE_DRAG_GAP, 10)
    expect(sliceDragged(points, 0, -1)[0]).toBe(0)
  })

  it('keeps the last slice from starting at the end of the sample', () => {
    expect(sliceDragged(points, 3, 1)[3]).toBeCloseTo(1 - SLICE_DRAG_GAP, 10)
  })

  it('rounds to a ten-thousandth of the sample: a drag sends no float noise', () => {
    expect(sliceDragged(points, 1, 0.33333333)).toEqual([0, 0.3333, 0.5, 0.75])
  })
})

describe('sliceCountStep', () => {
  it('steps the count of an equal division between 1 and 16', () => {
    expect(sliceCountStep(8, 1)).toBe(9)
    expect(sliceCountStep(8, -1)).toBe(7)
    expect(sliceCountStep(16, 1)).toBe(16)
    expect(sliceCountStep(1, -1)).toBe(1)
  })
})
