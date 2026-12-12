/**
 * Tempo maths for the clock (#46, 46.3): the internal tempo's range and
 * resolution, beat ↔ time on a straight tempo line, and tap tempo. Pure and
 * browser-safe; times are in ms on whatever time base the caller uses.
 */

/** The internal tempo's range (46.3). External MIDI clock may run outside it. */
export const BPM_MIN = 20
export const BPM_MAX = 300
/** The internal tempo's resolution: 0.1 BPM. */
export const BPM_STEP = 0.1

/** A tempo for the internal clock: clamped into 20-300 and rounded to 0.1 BPM. */
export function normalizeBpm(bpm: number): number {
  const clamped = Math.min(BPM_MAX, Math.max(BPM_MIN, bpm))
  return Math.round(clamped * 10) / 10
}

/** One beat (a quarter note) at `bpm`, in ms. */
export function msPerBeat(bpm: number): number {
  return 60_000 / bpm
}

/** A straight tempo line: beat `anchorBeat` falls at `anchorMs`, and beats run at `bpm`. */
export interface TempoLine {
  readonly anchorMs: number
  readonly anchorBeat: number
  readonly bpm: number
}

export function beatAtTime(line: TempoLine, timeMs: number): number {
  return line.anchorBeat + (timeMs - line.anchorMs) / msPerBeat(line.bpm)
}

export function timeAtBeat(line: TempoLine, beat: number): number {
  return line.anchorMs + (beat - line.anchorBeat) * msPerBeat(line.bpm)
}

/** Tap tempo averages the intervals between the last this-many taps. */
export const TAP_COUNT = 4
/** A tap more than this long after the last one starts a new run. */
export const TAP_RESET_MS = 2000

export interface TapState {
  /** The current run's taps, oldest first, at most TAP_COUNT. */
  readonly taps: readonly number[]
  /** The tempo they give (normalized), or null before a second tap. */
  readonly bpm: number | null
}

/** Add a tap at `atMs` to a run: the new run, and the tempo it gives. */
export function tapTempo(taps: readonly number[], atMs: number): TapState {
  const last = taps.at(-1)
  // A tap at the very instant of the last (a doubled event) adds no interval: ignore it.
  if (last !== undefined && atMs === last) return tapState(taps)
  const sameRun = last !== undefined && atMs >= last && atMs - last <= TAP_RESET_MS
  return tapState(sameRun ? [...taps, atMs].slice(-TAP_COUNT) : [atMs])
}

function tapState(run: readonly number[]): TapState {
  if (run.length < 2) return { taps: run, bpm: null }
  const meanInterval = ((run.at(-1) as number) - (run[0] as number)) / (run.length - 1)
  return { taps: run, bpm: normalizeBpm(60_000 / meanInterval) }
}
