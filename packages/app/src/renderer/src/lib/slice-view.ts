/**
 * What the sample module shows of the Sampler's slices (#132), from main's
 * state alone: a line on the overview where each slice starts, flagged with
 * its note, one line that sums the kit up, and whether the slices were cut
 * from another sample than the one loaded. Pure, so every case is unit-tested;
 * the components add only the drag in hand.
 */
import {
  SLICE_MAX,
  type SliceBlock,
  sliceIsKit,
  sliceNote,
  sliceStale,
} from '@usyn/sc-core/engines'
import { noteName } from './param-display.js'
import { boundMarker } from './waveform.js'

/**
 * Two slice points stay this far apart under a drag, of the overview's width,
 * and the last this far from its end: wider than the rack's own floor
 * (SLICE_MIN_GAP), so a drag never makes a slice the rack would drop.
 */
export const SLICE_DRAG_GAP = 0.005
/** A dragged point is kept to a ten-thousandth of the sample. */
const POINT_STEP = 10_000

export interface SliceLine {
  /** Where the slice starts, 0–1 across the overview. */
  readonly at: number
  /** The note that plays it. */
  readonly label: string
}

export interface SliceView {
  /** The Sampler has slices: the overview shows them in place of Start and End. */
  readonly kit: boolean
  readonly lines: readonly SliceLine[]
  /** The slices were cut from a sample of another length than the one loaded. */
  readonly stale: boolean
  /** How many slices, on which notes; null without any. */
  readonly summary: string | null
}

const NO_SLICES: SliceView = { kit: false, lines: [], stale: false, summary: null }

/** `frames`: the loaded sample's length (undefined while none is loaded). */
export function sliceView(slices: SliceBlock | undefined, frames: number | undefined): SliceView {
  if (!slices || !sliceIsKit(slices)) return NO_SLICES
  const lines = slices.points.map((at, index) => ({ at, label: noteName(sliceNote(index)) }))
  const first = lines[0]?.label
  const last = lines[lines.length - 1]?.label
  return {
    kit: true,
    lines,
    stale: sliceStale(slices, frames),
    summary:
      lines.length === 1 ? `1 slice on ${first}` : `${lines.length} slices, ${first} to ${last}`,
  }
}

/**
 * The points after a drag asked point `index` to go to `at` (0–1 across the
 * overview): it stops SLICE_DRAG_GAP short of its neighbours and of the
 * sample's end, so the slices keep their order and their count.
 */
export function sliceDragged(points: readonly number[], index: number, at: number): number[] {
  const bounded = Math.min(boundMarker(index, at, points, SLICE_DRAG_GAP), 1 - SLICE_DRAG_GAP)
  const next = [...points]
  next[index] = Math.round(bounded * POINT_STEP) / POINT_STEP
  return next
}

/** The count an equal division is asked for, one step up or down, within 1 to 16. */
export function sliceCountStep(count: number, by: number): number {
  return Math.min(SLICE_MAX, Math.max(1, count + by))
}
