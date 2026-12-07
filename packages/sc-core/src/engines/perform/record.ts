/**
 * Step entry, live record and Keep (#130; decisions 74.6-74.7): the pure
 * parts. Where a live note lands on a track's grid, how it is quantised, how a
 * step takes it, and the rolling buffer of the last eight bars. The runtime
 * that taps the note pipeline and writes the pattern is
 * `sc-core/src/perform/recorder.ts`. Browser-safe: no clock, no timers.
 *
 * Quantising: a note's beat, measured in steps of its track from the grid's
 * origin, goes to the nearest step; the remainder is the step's nudge (the
 * model's range, so never past half a step). A note exactly half way goes to
 * the earlier step, with a nudge of +0.5: the same time either way.
 *
 * A chord played slightly spread (map #120's fog item): notes whose onsets are
 * within `RECORD_CHORD_WINDOW_MS` of the FIRST onset of their group are one
 * chord. All of them go to the step nearest the group's first onset and keep
 * that first note's nudge, so a chord that straddles a step boundary never
 * splits across two steps. The window is measured from the first onset, never
 * chained: onsets at 0, 25 and 50 ms make a chord of the first two and a new
 * chord at the third. A step holds one nudge: an empty step takes the chord's,
 * a step that holds notes keeps its own (the timing of what is added to it is
 * the step's).
 *
 * A note the step already holds (the same pitch) is skipped, never replaced:
 * recording a pass and then keeping it does not double every note.
 */
import { BEATS_PER_BAR } from './clock-schema.js'
import {
  NUDGE_MAX,
  STEP_GATE_MAX,
  STEP_GATE_MIN,
  STEP_NOTES_MAX,
  type Step,
  type StepNote,
  stepAt,
  type Track,
  withStep,
} from './pattern.js'
import { msPerBeat } from './tempo.js'

/** Onsets this close to a chord's first onset (ms, inclusive) are the same chord. */
export const RECORD_CHORD_WINDOW_MS = 30
/** How much live play the rolling buffer holds, in bars (74.6). */
export const KEEP_BARS = 8
/** The most notes the rolling buffer holds: the oldest go first. A bound on memory, not on play. */
export const KEEP_BUFFER_MAX = 2048
/** The gate of a note written by hand or just recorded, in steps of its track, until its release is known. */
export const RECORD_GATE_DEFAULT = 0.5

/** A tie or a float's dust this close to half a step is on the half. */
const SNAP_EPSILON = 1e-9

/**
 * The grid a track steps on, as quantising needs it: the grid number `n`
 * (steps of `stepBeats` from `originBeat`, negative before it) is the track's
 * step `(firstIndex + n) mod length`.
 */
export interface RecordGrid {
  readonly originBeat: number
  readonly stepBeats: number
  /** The track's length in steps, 1-64. */
  readonly length: number
  /** The index of the step at grid number 0 (any whole number: it wraps). */
  readonly firstIndex: number
}

export interface RecordSnap {
  /** The grid number of the step the beat went to. */
  readonly n: number
  /** That step's place in the track, 0 to length − 1. */
  readonly index: number
  /** −0.5 to 0.5 of a step: how far the beat is from the step's place. */
  readonly nudge: number
}

function wrap(value: number, length: number): number {
  return ((value % length) + length) % length
}

/** `beat` on `grid`: the nearest step, ties to the earlier, and the remainder as a nudge; null for a beat that is not a number. */
export function recordSnap(beat: number, grid: RecordGrid): RecordSnap | null {
  const steps = (beat - grid.originBeat) / grid.stepBeats
  if (!Number.isFinite(steps)) return null
  const n = Math.ceil(steps - 0.5 - SNAP_EPSILON)
  const remainder = steps - n
  const nudge = Math.abs(remainder) < SNAP_EPSILON ? 0 : remainder
  return {
    n,
    index: wrap(grid.firstIndex + n, grid.length),
    // + 0 turns a −0 into 0.
    nudge: Math.min(NUDGE_MAX, Math.max(-NUDGE_MAX, nudge)) + 0,
  }
}

/**
 * A note held for `heldBeats` as a gate, in steps of its track: at least the
 * model's smallest gate, at most one loop of the track (a note still held when
 * the track comes round to its step ends there) and the model's largest.
 */
export function recordGate(
  heldBeats: number,
  grid: Pick<RecordGrid, 'stepBeats' | 'length'>,
): number {
  if (!Number.isFinite(heldBeats)) return RECORD_GATE_DEFAULT
  const steps = heldBeats / grid.stepBeats
  return Math.min(Math.min(STEP_GATE_MAX, grid.length), Math.max(STEP_GATE_MIN, steps))
}

/** Whether a note at `atMs` joins the chord whose first onset was `firstMs`. */
export function recordJoinsChord(firstMs: number, atMs: number): boolean {
  return atMs >= firstMs && atMs - firstMs <= RECORD_CHORD_WINDOW_MS
}

/** `notes` by onset, split into chords: each starts at a note no earlier group's first onset reaches. */
export function recordChordGroups<T extends { readonly onMs: number }>(notes: readonly T[]): T[][] {
  const sorted = [...notes].sort((a, b) => a.onMs - b.onMs)
  const groups: T[][] = []
  let first = Number.NEGATIVE_INFINITY
  for (const note of sorted) {
    const group = groups[groups.length - 1]
    if (group && recordJoinsChord(first, note.onMs)) {
      group.push(note)
    } else {
      groups.push([note])
      first = note.onMs
    }
  }
  return groups
}

export interface RecordOverdub {
  readonly step: Step
  /** The pitches added, in order. */
  readonly added: readonly number[]
  /** Notes left out because the step already held eight. */
  readonly dropped: number
}

/**
 * `step` with `notes` added: a pitch the step holds is skipped, and past eight
 * notes the rest are dropped. An empty step takes `nudge`; one that holds
 * notes keeps its own. Nothing added is the same step back.
 */
export function recordOverdub(
  step: Step,
  notes: readonly StepNote[],
  nudge: number,
): RecordOverdub {
  const held = [...step.notes]
  const added: number[] = []
  let dropped = 0
  for (const note of notes) {
    if (held.some((have) => have.note === note.note)) continue
    if (held.length >= STEP_NOTES_MAX) {
      dropped += 1
      continue
    }
    held.push(note)
    added.push(note.note)
  }
  if (added.length === 0) return { step, added, dropped }
  return {
    step: { ...step, notes: held, nudge: step.notes.length === 0 ? nudge : step.nudge },
    added,
    dropped,
  }
}

/**
 * Step entry's press: if the step holds every one of `pitches`, they come out
 * of it (a second press of a note removes it); otherwise the ones it lacks go
 * in, at `velocity` and `gate`, up to eight. A step's probability, nudge and
 * locks stay as they are.
 */
export function recordToggle(
  step: Step,
  pitches: readonly number[],
  velocity: number,
  gate: number,
): Step {
  if (pitches.length === 0) return step
  const held = new Set(step.notes.map((note) => note.note))
  if (pitches.every((pitch) => held.has(pitch))) {
    const gone = new Set(pitches)
    return { ...step, notes: step.notes.filter((note) => !gone.has(note.note)) }
  }
  const missing = pitches
    .filter((pitch) => !held.has(pitch))
    .map((note): StepNote => ({ note, velocity, gate }))
  return recordOverdub(step, missing, step.nudge).step
}

/** A live note as the rolling buffer keeps it: when it started and, once let go, when it ended. */
export interface KeepNote {
  readonly engine: string
  readonly note: number
  readonly velocity: number
  /** Wall-clock ms (the clock's time base). */
  readonly onMs: number
  /** Null while the key is down. */
  offMs: number | null
}

/** The span the buffer keeps at `bpm`: eight bars. */
export function keepSpanMs(bpm: number): number {
  return KEEP_BARS * BEATS_PER_BAR * msPerBeat(bpm)
}

/**
 * The last eight bars of live notes, bounded in time (`prune`) and in count
 * (`max`: past it the oldest go first). Positions are kept as wall-clock ms,
 * and read off the clock's grid when they are used (Keep): so a tempo change
 * or a re-anchor between the note and its Keep moves the note with the grid.
 */
export class KeepBuffer {
  readonly #max: number
  #notes: KeepNote[] = []

  constructor(max: number = KEEP_BUFFER_MAX) {
    this.#max = Math.max(1, Math.floor(max))
  }

  get size(): number {
    return this.#notes.length
  }

  /** What is held, oldest first. */
  get notes(): readonly KeepNote[] {
    return this.#notes
  }

  push(engine: string, note: number, velocity: number, onMs: number): KeepNote {
    const kept: KeepNote = { engine, note, velocity, onMs, offMs: null }
    this.#notes.push(kept)
    if (this.#notes.length > this.#max) this.#notes.splice(0, this.#notes.length - this.#max)
    return kept
  }

  release(note: KeepNote, offMs: number): void {
    if (note.offMs === null) note.offMs = offMs
  }

  /** Drop what ended before `cutoffMs`; a note still down stays while it is. */
  prune(cutoffMs: number): void {
    this.#notes = this.#notes.filter((kept) => (kept.offMs ?? Number.POSITIVE_INFINITY) >= cutoffMs)
  }

  clear(): void {
    this.#notes = []
  }
}

export interface KeepPlaced {
  readonly track: Track
  /** Notes put on the track. */
  readonly written: number
  /** Notes left out: a step already held eight. */
  readonly dropped: number
}

/**
 * Lay `notes` (one engine's, as `KeepBuffer` holds them) over `track`: each
 * chord (`recordChordGroups`) snaps by its first onset on `grid`, which wraps
 * the position modulo the track's length, and its notes are added to that
 * step (`recordOverdub`), their gates from how long each was held (a note
 * still down is held until `nowMs`). `toBeat` reads a time off the clock's grid.
 */
export function keepPlace(
  track: Track,
  notes: readonly KeepNote[],
  grid: RecordGrid,
  toBeat: (ms: number) => number,
  nowMs: number,
): KeepPlaced {
  let placed = track
  let written = 0
  let dropped = 0
  for (const group of recordChordGroups(notes)) {
    const first = group[0] as KeepNote
    const snap = recordSnap(toBeat(first.onMs), grid)
    if (!snap) continue
    const added = group.map(
      (kept): StepNote => ({
        note: kept.note,
        velocity: Math.min(127, Math.max(1, Math.round(kept.velocity))),
        gate: recordGate(toBeat(kept.offMs ?? nowMs) - toBeat(kept.onMs), grid),
      }),
    )
    const result = recordOverdub(stepAt(placed, snap.index), added, snap.nudge)
    written += result.added.length
    dropped += result.dropped
    if (result.added.length > 0) placed = withStep(placed, snap.index, result.step)
  }
  return { track: placed, written, dropped }
}
