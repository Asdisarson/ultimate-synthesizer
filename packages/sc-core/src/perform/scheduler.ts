import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'

/**
 * Notes scheduled ahead as NTP-timetagged OSC bundles (#54; decisions 46.6,
 * 46.8, 46.9; docs/research/osc-timetag-scheduling.md on research/osc-timetags).
 *
 * scsynth runs a bundle at its timetag, sample-exact for `/s_new` into
 * `OffsetOut` defs. Its clock is wall time (re-synced to `gettimeofday` every
 * 20 s), so the time base here is wall time too, at sub-millisecond
 * resolution: `performance.timeOrigin + performance.now()` — `Date.now()`
 * quantizes a timetag by up to 1 ms (48 samples at 48 kHz).
 *
 * A bundle cannot be recalled, and a late one still plays — at once, with only
 * a stdout `late` line, which is never a correctness signal here. So callers
 * schedule only within LOOKAHEAD_MS of now (at most a step or two in flight),
 * and a release of a voice whose `/s_new` is still queued must itself be
 * scheduled at or after that start (voice-manager.ts).
 */

/** How far ahead clock-driven notes are scheduled: the measured ~25 ms worst-phase floor plus Node jitter and margin. */
export const LOOKAHEAD_MS = 50

/**
 * The most datagrams this scheduler keeps queued in scsynth at once. scsynth's
 * queue holds 2048 events and drops the rest silently (a dropped release is a
 * stuck note); a 50 ms window needs a handful.
 */
export const MAX_SCHEDULED_BUNDLES = 1024

/** Wall-clock milliseconds since the Unix epoch, sub-millisecond: the scheduler's time base. */
export function wallClockMs(): number {
  return performance.timeOrigin + performance.now()
}

/** Where bundles go — `ScServer.sendBundle` (or a session's): returns the datagrams it sent. */
export interface BundlePort {
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number
}

/** What `at` scheduled. Informational: a scheduled bundle cannot be cancelled. */
export interface ScheduledBundle {
  readonly timeMs: number
  readonly timetag: bigint
  /** Datagrams sent (more than one when the bundle was split; 0 for no messages). */
  readonly datagrams: number
}

export interface SchedulerOptions {
  /** The clock (tests); default `wallClockMs`. */
  readonly now?: () => number
}

/** `at(timeMs, messages)` over a BundlePort — the seam the arp and the clock (and later the P3 sequencer) share (46.8). */
export class Scheduler {
  readonly #port: BundlePort
  readonly #now: () => number
  /** The time of every datagram still queued in scsynth, as far as Node knows. */
  #queued: number[] = []

  constructor(port: BundlePort, opts: SchedulerOptions = {}) {
    this.#port = port
    this.#now = opts.now ?? wallClockMs
  }

  /** Now, on the scheduler's time base. */
  now(): number {
    return this.#now()
  }

  /** Datagrams sent whose time has not come yet. */
  get inFlight(): number {
    const now = this.#now()
    this.#queued = this.#queued.filter((time) => time > now)
    return this.#queued.length
  }

  /**
   * Send `messages` as one bundle (split only past the UDP ceiling) that
   * scsynth runs at `timeMs` (wall-clock ms; a past time plays at once).
   * Throws once MAX_SCHEDULED_BUNDLES datagrams are already queued ahead.
   */
  at(timeMs: number, messages: readonly OscMessage[]): ScheduledBundle {
    if (!Number.isFinite(timeMs)) throw new RangeError(`schedule time ${timeMs} is not finite`)
    const timetag = ntpTimetag(timeMs)
    if (messages.length === 0) return { timeMs, timetag, datagrams: 0 }
    if (this.inFlight >= MAX_SCHEDULED_BUNDLES) {
      throw new Error(
        `${MAX_SCHEDULED_BUNDLES} bundles are already queued in scsynth; schedule closer to now`,
      )
    }
    const datagrams = this.#port.sendBundle(timetag, messages)
    for (let i = 0; i < datagrams; i++) this.#queued.push(timeMs)
    return { timeMs, timetag, datagrams }
  }
}
