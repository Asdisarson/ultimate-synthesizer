/**
 * The sequencer's pattern (#127; decisions 74.1-74.4, 74.7): seven tracks, one
 * per engine, each with its own length and division, looping on its own. A
 * step holds up to eight notes, each with its velocity and gate, plus a
 * probability and a nudge. Pure and browser-safe (zod only); the runtime that
 * steps it on the clock is `sc-core/src/perform/sequencer.ts`.
 *
 * A track's grid is its division's steps, one after another from where the
 * transport started it; tracks have no swing (map #120 leaves it open), so a
 * step leaves the grid by its nudge alone. A nudge and a gate are measured in
 * steps of their own track.
 *
 * A step's other data (its param locks, #128) is added to `Step` beside the
 * probability and the nudge; nothing here reads a field it doesn't know.
 */
import { z } from 'zod'
import { ENGINE_IDS, type EngineId } from '../catalog.js'
import { type Division, divisionBeats, isDivision } from './divisions.js'

/** A track's length, in steps (74.3). */
export const TRACK_LENGTH_MIN = 1
export const TRACK_LENGTH_MAX = 64
/** The notes one step holds (74.2). */
export const STEP_NOTES_MAX = 8
/** How far a step leaves the grid, as a part of its own step, either way (74.4). */
export const NUDGE_MAX = 0.5
/** A note's gate, in steps of its track: from a blip to a note held over the longest track. */
export const STEP_GATE_MIN = 0.05
export const STEP_GATE_MAX = TRACK_LENGTH_MAX

export interface StepNote {
  /** MIDI 0-127, played as written (74.7). */
  readonly note: number
  /** 1-127. */
  readonly velocity: number
  /** How long the note is held, in steps of its track. */
  readonly gate: number
}

export interface Step {
  /** Up to eight; none is a rest. */
  readonly notes: readonly StepNote[]
  /** The chance the step plays each time round, 0-1. */
  readonly probability: number
  /** −0.5 to 0.5 of a step: before or after its place on the grid. */
  readonly nudge: number
}

export interface Track {
  /** How many steps play before the track loops, 1-64. */
  readonly length: number
  readonly division: Division
  /**
   * The steps by position. One never written (past the array's end) is empty;
   * one past `length` is kept and does not play.
   */
  readonly steps: readonly Step[]
}

export interface Pattern {
  readonly tracks: Readonly<Record<EngineId, Track>>
}

export const EMPTY_STEP: Step = { notes: [], probability: 1, nudge: 0 }

export function emptyTrack(): Track {
  return { length: 16, division: '1/16', steps: [] }
}

export function emptyPattern(): Pattern {
  return {
    // Sound: the keys are exactly ENGINE_IDS.
    tracks: Object.fromEntries(ENGINE_IDS.map((engine) => [engine, emptyTrack()])) as Record<
      EngineId,
      Track
    >,
  }
}

const stepNoteSchema = z.object({
  note: z.int().min(0).max(127),
  velocity: z.int().min(1).max(127),
  gate: z.number().min(STEP_GATE_MIN).max(STEP_GATE_MAX),
})

export const stepSchema = z.object({
  notes: z.array(stepNoteSchema).max(STEP_NOTES_MAX),
  probability: z.number().min(0).max(1),
  nudge: z.number().min(-NUDGE_MAX).max(NUDGE_MAX),
})

export const trackSchema = z.object({
  length: z.int().min(TRACK_LENGTH_MIN).max(TRACK_LENGTH_MAX),
  division: z.custom<Division>(isDivision, { message: 'not one of the 18 divisions' }),
  steps: z.array(stepSchema).max(TRACK_LENGTH_MAX),
})

/** A whole pattern: every engine's track, each checked. */
export const patternSchema = z.object({
  tracks: z.object(
    // Sound: the keys are exactly ENGINE_IDS.
    Object.fromEntries(ENGINE_IDS.map((engine) => [engine, trackSchema])) as Record<
      EngineId,
      typeof trackSchema
    >,
  ),
})

/** The step at `index`; one never written is empty. */
export function stepAt(track: Track, index: number): Step {
  return track.steps[index] ?? EMPTY_STEP
}

/** `track` with `step` at `index` (0-63), the steps before it filled in as empty. */
export function withStep(track: Track, index: number, step: Step): Track {
  if (!Number.isInteger(index) || index < 0 || index >= TRACK_LENGTH_MAX) {
    throw new RangeError(`step ${index} is outside 0–${TRACK_LENGTH_MAX - 1}`)
  }
  const steps = Array.from({ length: Math.max(track.steps.length, index + 1) }, (_, at) =>
    stepAt(track, at),
  )
  steps[index] = step
  return { ...track, steps }
}

/** Whether the step plays this time round. A certain step (0 or 1) takes no draw. */
export function stepPlays(step: Step, random: () => number): boolean {
  if (step.probability >= 1) return true
  if (step.probability <= 0) return false
  return random() < step.probability
}

/** How far the step sounds from its place on the grid, in beats (negative: before it). */
export function nudgeBeats(step: Step, division: Division): number {
  return step.nudge * divisionBeats(division)
}

/** How long the note is held, in beats. */
export function gateBeats(note: StepNote, division: Division): number {
  return note.gate * divisionBeats(division)
}
