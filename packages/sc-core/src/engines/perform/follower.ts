/**
 * The MIDI clock follower (#46, 46.2 and 46.10): turns timing-clock ticks
 * (F8, 24 a beat) and Start / Continue / Stop into a tempo, a phase and a
 * transport, by a least-squares line of tick time against tick index over the
 * last FIT_WINDOW ticks — #45 measured σ ≈ 8 ms of stamp jitter, too much to
 * step on single ticks. Pure and browser-safe: the renderer runs it on Web
 * MIDI's `event.timeStamp` (CoreMIDI's receive time) and sends main what it
 * reports. It keeps no timers: the caller asks `lossDeadline()` and calls
 * `expire()` when that time comes.
 *
 * Phase is reported as `phaseAtMs`, the time beat 0 falls at on the fitted
 * line (beat 0 = the first tick after Start or Continue, or the first tick
 * heard), so beat(t) = (t − phaseAtMs) · bpm / 60000 near now.
 */

/** MIDI timing clock: 24 ticks a quarter note. */
export const TICKS_PER_BEAT = 24

/** The fit's window, in ticks (46.10: 24-48). #59 tunes it with the Logic probe. */
export const FIT_WINDOW = 24
/** Ticks needed before the follower locks: half a beat, so a Start locks quickly. */
export const MIN_LOCK_TICKS = 12
/** Loss of clock (46.2): no tick for max(LOSS_FLOOR_MS, LOSS_TICKS ticks at the last tempo). */
export const LOSS_FLOOR_MS = 100
export const LOSS_TICKS = 2.5

/** One tick at `bpm`, in ms. */
export function tickMs(bpm: number): number {
  return 60_000 / (bpm * TICKS_PER_BEAT)
}

/** How long without a tick before the clock is lost, at the last tempo. */
export function lossTimeoutMs(bpm: number): number {
  return Math.max(LOSS_FLOOR_MS, LOSS_TICKS * tickMs(bpm))
}

export interface TickSample {
  readonly index: number
  readonly timeMs: number
}

export interface TickFit {
  readonly bpm: number
  readonly msPerTick: number
  /** The fitted time of tick `index`. */
  timeAt(index: number): number
  /** The (fractional) tick index the line puts at `timeMs`. */
  indexAt(timeMs: number): number
}

/** The least-squares line through the samples, or null without two distinct ones. */
export function fitTicks(samples: readonly TickSample[]): TickFit | null {
  const n = samples.length
  if (n < 2) return null
  // Centred sums: stamps are large (ms since the page loaded), their spread is small.
  let meanIndex = 0
  let meanTime = 0
  for (const sample of samples) {
    meanIndex += sample.index / n
    meanTime += sample.timeMs / n
  }
  let sxx = 0
  let sxy = 0
  for (const sample of samples) {
    const dx = sample.index - meanIndex
    sxx += dx * dx
    sxy += dx * (sample.timeMs - meanTime)
  }
  const msPerTick = sxy / sxx
  if (!(sxx > 0) || !(msPerTick > 0)) return null
  return {
    bpm: 60_000 / (msPerTick * TICKS_PER_BEAT),
    msPerTick,
    timeAt: (index) => meanTime + (index - meanIndex) * msPerTick,
    indexAt: (timeMs) => meanIndex + (timeMs - meanTime) / msPerTick,
  }
}

/**
 * waiting: no tempo yet (too few ticks) · locked: following the ticks ·
 * lost: the ticks stopped; the last tempo is held, and it re-locks when they return.
 */
export type ClockSync = 'waiting' | 'locked' | 'lost'

export interface FollowerState {
  readonly sync: ClockSync
  /** The fitted tempo (unrounded); null until the first lock. */
  readonly bpm: number | null
  /** When beat 0 falls on the fitted line, in the stamps' time base; null until the first lock. */
  readonly phaseAtMs: number | null
  /** Start / Continue run it and Stop stops it; a clock joined mid-stream runs once it locks. */
  readonly running: boolean
}

export interface FollowerOptions {
  readonly window?: number
  readonly minLockTicks?: number
}

export class MidiClockFollower {
  readonly #window: number
  readonly #minLockTicks: number
  #samples: TickSample[] = []
  #sync: ClockSync = 'waiting'
  /** The line reported: the last fit while locked, held through a loss. */
  #line: TickFit | null = null
  #nextIndex = 0
  #zeroIndex = 0
  /** The next tick is beat 0: the first tick heard, or the first after Start / Continue. */
  #zeroOnNextTick = true
  #transport: 'unknown' | 'running' | 'stopped' = 'unknown'

  constructor(opts: FollowerOptions = {}) {
    this.#window = Math.max(2, opts.window ?? FIT_WINDOW)
    this.#minLockTicks = Math.min(this.#window, Math.max(2, opts.minLockTicks ?? MIN_LOCK_TICKS))
  }

  state(): FollowerState {
    const line = this.#sync === 'waiting' ? null : this.#line
    return {
      sync: this.#sync,
      bpm: line ? line.bpm : null,
      phaseAtMs: line ? line.timeAt(this.#zeroIndex) : null,
      running:
        this.#transport === 'unknown' ? this.#sync !== 'waiting' : this.#transport === 'running',
    }
  }

  /** A timing clock (F8) stamped `timeMs`. */
  tick(timeMs: number): void {
    const last = this.#samples.at(-1)
    const tempo = this.#line ?? fitTicks(this.#samples)
    if (last && tempo && timeMs - last.timeMs >= lossTimeoutMs(tempo.bpm)) {
      // A gap no expire() caught: whatever came before can't share a fit with this.
      this.#lose()
    }
    let index = this.#nextIndex
    if (this.#sync === 'lost' && this.#samples.length === 0 && this.#line) {
      // Back from a loss: carry on the grid that was held, ticks missed and all.
      index = Math.max(index, Math.round(this.#line.indexAt(timeMs)))
    }
    if (this.#zeroOnNextTick) {
      this.#zeroOnNextTick = false
      this.#zeroIndex = index
    }
    this.#nextIndex = index + 1
    this.#samples.push({ index, timeMs })
    if (this.#samples.length > this.#window) this.#samples.shift()
    if (this.#samples.length >= this.#minLockTicks) {
      const fit = fitTicks(this.#samples)
      if (fit) {
        this.#line = fit
        this.#sync = 'locked'
      }
    }
  }

  /** Start (FA): beat 0 on the next tick, running. */
  start(_timeMs: number): void {
    this.#zeroOnNextTick = true
    this.#transport = 'running'
  }

  /** Continue (FB): with no song position read, the same as Start (46.4). */
  resume(timeMs: number): void {
    this.start(timeMs)
  }

  /** Stop (FC): not running; the tempo is still followed while ticks flow. */
  stop(_timeMs: number): void {
    this.#transport = 'stopped'
  }

  /** When the clock is lost if no tick comes first; null unless locked. */
  lossDeadline(): number | null {
    const last = this.#samples.at(-1)
    if (this.#sync !== 'locked' || !last || !this.#line) return null
    return last.timeMs + lossTimeoutMs(this.#line.bpm)
  }

  /** Declare the clock lost if its deadline has passed by `nowMs`; true if it just was. */
  expire(nowMs: number): boolean {
    const deadline = this.lossDeadline()
    if (deadline === null || nowMs < deadline) return false
    this.#lose()
    return true
  }

  #lose(): void {
    this.#samples = []
    if (this.#sync === 'locked') this.#sync = 'lost'
  }
}
