import type { EngineId } from './catalog.js'

/**
 * The Sampler's slices (#132, 74.9): its one sample cut into up to sixteen,
 * each given a note from C1 up. A Sampler with slices is a kit.
 *
 * A slice runs from its point to the next one, the last to the end of the
 * sample, so the model is the list of points alone: ascending fractions 0..1
 * of the sample, like the Start and End params, whatever its length or rate.
 * Slice `i` plays on note `SLICE_BASE_NOTE + i`; a note outside the kit plays
 * nothing. The first point need not be the sample's start: what lies before
 * it is in no slice.
 *
 * The block travels with the Sampler's preset and its `state.json` slot, like
 * the performance and effects blocks: additive and tolerant (store.ts), absent
 * = no slices. `frames` is the length of the sample the points were found in
 * or placed on, so slices that outlive their sample can be shown as stale;
 * an equal division fits any sample and carries none.
 *
 * Pure and browser-safe: the store, the rack, the window and the control
 * surface share it. Every export is `Slice…` / `SLICE_…` / `slice…`.
 */

/** A kit holds at most this many slices (74.9). */
export const SLICE_MAX = 16
/** C1: the first slice's note. */
export const SLICE_BASE_NOTE = 24
/** No slice is shorter than this share of the sample: two points never meet. */
export const SLICE_MIN_GAP = 0.001
/** The one engine that has slices: the granular engine plays a sample too, and never as a kit. */
export const SLICE_ENGINE: EngineId = 'sampler'
/**
 * The Sampler controls a slice voice gets from its slice, never from the
 * knobs: where it plays, and at the sample's own speed (`root`).
 */
export const SLICE_CONTROLS: ReadonlySet<string> = new Set(['start', 'end', 'root'])

export interface SliceBlock {
  /** Each slice's start, ascending, 0..1 of the sample. None: the Sampler plays as one pitched sample. */
  readonly points: readonly number[]
  /** The frame count of the sample the points were found in or placed on; null for an equal division. */
  readonly frames: number | null
}

/** No slices: what a file without the block holds, and what Init goes back to. */
export const SLICE_NONE: SliceBlock = { points: [], frames: null }

/** What one slice plays, in the Start and End params' own terms. */
export interface SliceSpan {
  readonly start: number
  readonly end: number
}

/** The points of `count` slices of one length, the first at the sample's start. */
export function sliceEqualPoints(count: number): number[] {
  if (!Number.isInteger(count) || count < 1 || count > SLICE_MAX) {
    throw new RangeError(`a kit has 1 to ${SLICE_MAX} slices (got ${count})`)
  }
  return Array.from({ length: count }, (_, index) => index / count)
}

/**
 * Slice points from anything a file or a sender supplied: the finite numbers
 * of a list, a negative one pulled to the sample's start, in ascending order,
 * each at least SLICE_MIN_GAP after the one before and before the sample's
 * end, the first SLICE_MAX of them.
 */
export function slicePoints(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  const sorted = raw
    .filter((point): point is number => typeof point === 'number' && Number.isFinite(point))
    .map((point) => Math.max(0, point))
    .sort((a, b) => a - b)
  const points: number[] = []
  for (const point of sorted) {
    if (points.length === SLICE_MAX || point > 1 - SLICE_MIN_GAP) break
    const before = points[points.length - 1]
    if (before === undefined || point - before >= SLICE_MIN_GAP) points.push(point)
  }
  return points
}

/** A block from what a file holds: missing, not an object or without points = no slices. */
export function sliceBlockFrom(raw: unknown): SliceBlock {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return SLICE_NONE
  const block = raw as Record<string, unknown>
  const points = slicePoints(block.points)
  if (points.length === 0) return SLICE_NONE
  const frames = block.frames
  return {
    points,
    frames: typeof frames === 'number' && Number.isInteger(frames) && frames > 0 ? frames : null,
  }
}

/** Two blocks that play and show the same. */
export function sliceSame(a: SliceBlock, b: SliceBlock): boolean {
  return (
    a.frames === b.frames &&
    a.points.length === b.points.length &&
    a.points.every((point, index) => point === b.points[index])
  )
}

/** Whether the block holds slices: its Sampler is a kit. */
export function sliceIsKit(block: SliceBlock): boolean {
  return block.points.length > 0
}

/** The note slice `index` (from 0) plays on. */
export function sliceNote(index: number): number {
  return SLICE_BASE_NOTE + index
}

/** Every slice, from its point to the next; the last ends with the sample. */
export function sliceSpans(block: SliceBlock): SliceSpan[] {
  return block.points.map((start, index) => ({ start, end: block.points[index + 1] ?? 1 }))
}

/** The slice `note` plays, or null: a note outside the kit (every note, without slices). */
export function sliceOfNote(block: SliceBlock, note: number): SliceSpan | null {
  const start = block.points[note - SLICE_BASE_NOTE]
  if (start === undefined) return null
  return { start, end: block.points[note - SLICE_BASE_NOTE + 1] ?? 1 }
}

/**
 * Whether the slices were cut from another sample than the one loaded, going
 * by its length (`frames`; undefined: none is loaded, so nothing can be said).
 */
export function sliceStale(block: SliceBlock, frames: number | undefined): boolean {
  return (
    sliceIsKit(block) && block.frames !== null && frames !== undefined && block.frames !== frames
  )
}
