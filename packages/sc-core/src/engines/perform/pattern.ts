/**
 * The sequencer's pattern (#127; decisions 74.1-74.4, 74.7): seven tracks, one
 * per engine, each with its own length and division, looping on its own. A
 * step holds up to eight notes, each with its velocity and gate, a
 * probability, a nudge and up to eight param locks (#128). Pure and
 * browser-safe (zod and the catalog); the runtime that
 * steps it on the clock is `sc-core/src/perform/sequencer.ts`.
 *
 * A track's grid is its division's steps, one after another from where the
 * transport started it; tracks have no swing (map #120 leaves it open), so a
 * step leaves the grid by its nudge alone. A nudge and a gate are measured in
 * steps of their own track.
 *
 * A step may also carry param locks (#128): up to eight of its track's
 * engine's params, each with the value the voices that step starts get. A
 * lock is checked against the engine where the whole pattern is (`patternSchema`,
 * `assertStepLocks`): the step alone does not know its engine. A lock never
 * names a reserved control, and never a note-on param — those pick the
 * voice's SynthDef (unison, model, algorithm, the Drum's map and piece) from
 * the engine's params, before any lock could reach the voice. A lock on a
 * slice control (Start, End, Root) is valid: a kit ignores it at the voice,
 * as it ignores the knob (the rack, #132), since slices may be cut after the
 * pattern is set. How a lock reaches a voice is the rack's (`#send`).
 */
import { z } from 'zod'
import { ENGINE_IDS, type EngineId, getEngine, RESERVED_CONTROLS } from '../catalog.js'
import { DIVISIONS, type Division, divisionBeats } from './divisions.js'

/** A track's length, in steps (74.3). */
export const TRACK_LENGTH_MIN = 1
export const TRACK_LENGTH_MAX = 64
/** The notes one step holds (74.2). */
export const STEP_NOTES_MAX = 8
/** The param locks one step holds (#128). */
export const STEP_LOCKS_MAX = 8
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

/** A param value for the voices one step starts, and nothing else (#128). */
export interface StepLock {
  /** One of the track's engine's params (its SynthDef control name). */
  readonly param: string
  /** Inside the param's range; a whole-step param is rounded as a knob is. */
  readonly value: number
}

export interface Step {
  /** Up to eight; none is a rest. */
  readonly notes: readonly StepNote[]
  /** The chance the step plays each time round, 0-1. */
  readonly probability: number
  /** −0.5 to 0.5 of a step: before or after its place on the grid. */
  readonly nudge: number
  /** Up to eight param locks, one per param; absent is none (#128). */
  readonly locks?: readonly StepLock[]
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
  /**
   * How many bars the pattern lasts, 1-64 (74.3): what a queued switch and the
   * chain count in. It is the pattern's own and apart from its tracks' lengths,
   * which loop on their own. Absent is one bar (`patternBars`).
   */
  readonly bars?: number
}

/** A pattern's length in bars (74.3), at least one, whole. */
export const PATTERN_BARS_MIN = 1
export const PATTERN_BARS_MAX = 64
export const PATTERN_BARS_DEFAULT = 1

/** `pattern`'s length in bars: one if it never said. */
export function patternBars(pattern: Pattern): number {
  return pattern.bars ?? PATTERN_BARS_DEFAULT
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

export const stepNoteSchema = z.object({
  note: z.int().min(0).max(127),
  velocity: z.int().min(1).max(127),
  gate: z.number().min(STEP_GATE_MIN).max(STEP_GATE_MAX),
})

const RESERVED: ReadonlySet<string> = new Set(RESERVED_CONTROLS)

export const stepLockSchema = z.object({
  param: z.string().refine((param) => !RESERVED.has(param), {
    message: 'a reserved control is the rack’s, never a lock',
  }),
  value: z.number(),
})

export const stepSchema = z.object({
  notes: z.array(stepNoteSchema).max(STEP_NOTES_MAX),
  probability: z.number().min(0).max(1),
  nudge: z.number().min(-NUDGE_MAX).max(NUDGE_MAX),
  locks: z
    .array(stepLockSchema)
    .max(STEP_LOCKS_MAX)
    .refine((locks) => new Set(locks.map((lock) => lock.param)).size === locks.length, {
      message: 'one lock per param',
    })
    .optional(),
})

export const trackSchema = z.object({
  length: z.int().min(TRACK_LENGTH_MIN).max(TRACK_LENGTH_MAX),
  // An enum, not a custom check: the MCP tool's input schema is built from this one (#136).
  division: z.enum(DIVISIONS as [Division, ...Division[]]),
  steps: z.array(stepSchema).max(TRACK_LENGTH_MAX),
})

/**
 * What is wrong with `lock` on `engine`'s track, or null: not a reserved
 * control, a param the engine has, not a note-on one, its value inside the
 * param's range. One lock per param and at most eight are the step's
 * (`stepSchema`, `assertStepLocks`).
 */
export function stepLockProblem(engine: EngineId, lock: StepLock): string | null {
  if (RESERVED.has(lock.param))
    return `'${lock.param}' is the rack's on every voice: it can't be locked`
  const param = getEngine(engine).params.find((candidate) => candidate.id === lock.param)
  if (!param) return `engine '${engine}' has no param '${lock.param}'`
  if (param.scope === 'noteOn') {
    return `'${engine}.${lock.param}' picks the voice's SynthDef: it can't be locked`
  }
  if (!(lock.value >= param.min && lock.value <= param.max)) {
    return `lock '${engine}.${lock.param}' ${lock.value} is outside ${param.min}–${param.max}`
  }
  return null
}

/** Throw unless `locks` are a step's valid locks on `engine`'s track (#128). */
export function assertStepLocks(engine: EngineId, locks: readonly StepLock[]): void {
  if (locks.length > STEP_LOCKS_MAX) {
    throw new RangeError(`a step holds at most ${STEP_LOCKS_MAX} param locks, not ${locks.length}`)
  }
  const seen = new Set<string>()
  for (const lock of locks) {
    if (!Number.isFinite(lock.value)) {
      throw new RangeError(`lock '${engine}.${lock.param}' must be a finite number`)
    }
    if (seen.has(lock.param)) throw new RangeError(`'${lock.param}' is locked twice in one step`)
    seen.add(lock.param)
    const problem = stepLockProblem(engine, lock)
    if (problem) throw new RangeError(problem)
  }
}

/** `engine`'s track: the shape, then every step's locks against the engine's catalog. */
function engineTrackSchema(engine: EngineId) {
  return trackSchema.superRefine((track, ctx) => {
    track.steps.forEach((step, index) => {
      for (const lock of step.locks ?? []) {
        const problem = stepLockProblem(engine, lock)
        if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['steps', index] })
      }
    })
  })
}

/** A whole pattern: every engine's track, each checked, its locks against its engine. */
export const patternSchema = z.object({
  bars: z.int().min(PATTERN_BARS_MIN).max(PATTERN_BARS_MAX).optional(),
  tracks: z.object(
    // Sound: the keys are exactly ENGINE_IDS.
    Object.fromEntries(ENGINE_IDS.map((engine) => [engine, engineTrackSchema(engine)])) as Record<
      EngineId,
      ReturnType<typeof engineTrackSchema>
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
