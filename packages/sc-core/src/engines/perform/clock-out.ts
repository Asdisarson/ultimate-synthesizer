/**
 * MIDI clock out (#134): the pure pulse maths. Main owns the pulse grid on its
 * own time base (the internal clock's tempo line: `wallClockMs()`); the
 * renderer is only the port writer. A `ClockOutGrid` is that line, moved onto
 * the page's `performance.now()` base (the base Web MIDI's `send(data,
 * timestamp)` takes), and a `ClockOutPlanner` turns it into the timestamped
 * bytes to queue: 24 timing clocks (0xF8) to the quarter note, Start (0xFA) and
 * Stop (0xFC) — never Continue or Song Position. Browser-safe, no timers: the
 * renderer's pump asks `take(now)` every few ms and sends what it returns.
 *
 * Why a planner and not a formula: a message already sent with a future stamp
 * cannot be recalled (Chromium has no `MIDIOutput.clear()`), so the planner
 * queues at most `CLOCK_OUT_HORIZON_MS` ahead and keeps one thing — the index
 * of the next pulse never queued. A tempo change rebases the line at a
 * continuous beat, so that index still names the next pulse: pulses already
 * queued stay, later ones follow the new tempo, and none is repeated or
 * dropped across pump windows.
 */
import { beatAtTime, timeAtBeat } from './tempo.js'

/** MIDI clock's resolution: pulses to the quarter note. */
export const CLOCK_OUT_PPQN = 24
/** How far ahead of now a message is queued: a tempo change or a stop takes effect within it. */
export const CLOCK_OUT_HORIZON_MS = 100
/** The renderer pump's period (a few per horizon, so a pulse is never queued late). */
export const CLOCK_OUT_PUMP_MS = 10
/** Two messages are never stamped closer than this: a tempo jump may not stack pulses on one time. */
export const CLOCK_OUT_MIN_GAP_MS = 1
/**
 * A pulse this far behind now is not sent late in a burst (a throttled page, a
 * stalled pump): the clock restarts on the next whole beat with a new Start.
 */
export const CLOCK_OUT_RESYNC_MS = 250

export const CLOCK_OUT_TIMING = 0xf8
export const CLOCK_OUT_START = 0xfa
export const CLOCK_OUT_STOP = 0xfc

export type ClockOutStatus =
  | typeof CLOCK_OUT_TIMING
  | typeof CLOCK_OUT_START
  | typeof CLOCK_OUT_STOP

/**
 * The internal clock's grid as clock out reads it: beat `anchorBeat` falls at
 * `anchorMs` and beats run at `bpm`, in ms on one time base (main's, or the
 * page's once converted). `running` is false unless the clock source is
 * internal and the clock runs. `epoch` counts restarts of beat 0 (the first note after
 * silence re-anchors the grid there): a new epoch is a new Start.
 */
export interface ClockOutGrid {
  readonly running: boolean
  readonly bpm: number
  readonly anchorMs: number
  readonly anchorBeat: number
  readonly epoch: number
}

/** One message to queue: its status byte and when it falls (the grid's time base). */
export interface ClockOutMessage {
  readonly status: ClockOutStatus
  readonly atMs: number
}

/** When pulse `pulse` falls (pulse 24 is beat 1 of the grid). */
export function pulseTimeMs(grid: ClockOutGrid, pulse: number): number {
  return timeAtBeat(grid, pulse / CLOCK_OUT_PPQN)
}

/** The grid on the page's time base: main's phase minus the page's clock offset (`ClockHandshake`). */
export function clockOutGridToPageTime(grid: ClockOutGrid, pageOffsetMs: number): ClockOutGrid {
  return { ...grid, anchorMs: grid.anchorMs - pageOffsetMs }
}

/** Float slack when reading which whole beat a time falls on. */
const BEAT_SLACK = 1e-9
/** A pump that never returns this many messages in one call is broken: stop rather than flood. */
const MAX_BATCH = 512

export class ClockOutPlanner {
  #grid: ClockOutGrid | null = null
  #enabled = false
  /** A Start went out and no Stop since. */
  #sounding = false
  /** The epoch the pulses in flight follow. */
  #epoch = 0
  /** The index of the next pulse never queued (24 to the beat from the grid's beat 0). */
  #next = 0
  /** The earliest time the next message may be stamped. */
  #floor = Number.NEGATIVE_INFINITY

  constructor(
    private readonly horizonMs: number = CLOCK_OUT_HORIZON_MS,
    private readonly resyncMs: number = CLOCK_OUT_RESYNC_MS,
  ) {}

  /** A Start has gone out and no Stop since: the device is running on this planner's pulses. */
  get sounding(): boolean {
    return this.#sounding
  }

  /** The grid now (null: none known). The next `take` reads it. */
  setGrid(grid: ClockOutGrid | null): void {
    this.#grid = grid
  }

  /** Whether an output is chosen and connected. Off while sounding gives a Stop on the next `take`. */
  setEnabled(enabled: boolean): void {
    this.#enabled = enabled
  }

  /** What to queue now: every message that falls by `nowMs` + the horizon and was not queued before. */
  take(nowMs: number): ClockOutMessage[] {
    const grid = this.#grid
    const out: ClockOutMessage[] = []
    if (!this.#enabled || !grid?.running) {
      if (this.#sounding) {
        this.#sounding = false
        // After everything queued: the queue cannot be recalled, so the pulses ahead still sound.
        const atMs = Math.max(nowMs, this.#floor)
        out.push({ status: CLOCK_OUT_STOP, atMs })
        this.#floor = atMs + CLOCK_OUT_MIN_GAP_MS
      }
      return out
    }
    const limit = nowMs + this.horizonMs
    if (this.#sounding && grid.epoch !== this.#epoch) this.#sounding = false
    if (this.#sounding && pulseTimeMs(grid, this.#next) < nowMs - this.resyncMs) {
      this.#sounding = false
    }
    if (!this.#sounding) {
      // From the grid's whole beats, so the device's beat is ours (a Start is beat 1 there).
      const beat = Math.max(0, Math.ceil(beatAtTime(grid, nowMs) - BEAT_SLACK))
      const pulse = beat * CLOCK_OUT_PPQN
      const atMs = Math.max(pulseTimeMs(grid, pulse), this.#floor)
      if (atMs > limit) return out
      this.#sounding = true
      this.#epoch = grid.epoch
      this.#next = pulse
      // The first pulse falls with the Start itself.
      this.#floor = atMs
      out.push({ status: CLOCK_OUT_START, atMs })
    }
    while (out.length < MAX_BATCH) {
      const atMs = Math.max(pulseTimeMs(grid, this.#next), this.#floor)
      if (atMs > limit) break
      out.push({ status: CLOCK_OUT_TIMING, atMs })
      this.#next += 1
      this.#floor = atMs + CLOCK_OUT_MIN_GAP_MS
    }
    return out
  }
}
