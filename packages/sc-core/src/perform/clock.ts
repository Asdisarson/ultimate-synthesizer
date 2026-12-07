/**
 * The clock (#46, #55): the one tempo source the arp — and later the P3
 * sequencer — steps on. Internal (a tempo of its own, 20-300 BPM at 0.1) or
 * MIDI clock in, which the renderer's follower (engines/perform/follower.ts)
 * fits from Web MIDI's tick stamps and sends here; main converts its phase
 * onto its own time base with the page's clock-offset handshake.
 *
 * Time base: `performance.timeOrigin + performance.now()` (mainClockNow), the
 * same ms the scheduler turns into NTP timetags.
 *
 * Transport (46.4): the internal clock always runs — the arp starts its first
 * note after silence at once and re-anchors beat 0 there (`anchor`). MIDI
 * runs from Start / Continue (beat 0 where the follower puts it) to Stop,
 * which pauses it; a lost clock holds its last tempo and keeps running.
 *
 * Events (46.7): `onBeat` at each beat boundary while it runs, `onChange` on
 * any change of tempo, source, lock or transport, or a jump of the beat. Both
 * carry the same `ClockState` the window's `clock` event does.
 */
import {
  BEATS_PER_BAR,
  type ClockFollowUpdate,
  type ClockHandshake,
  type ClockOutGrid,
  type ClockSettings,
  type ClockSettingsPatch,
  type ClockSource,
  type ClockState,
  clockOutGridToPageTime,
  DEFAULT_CLOCK_SETTINGS,
  type Division,
  normalizeBpm,
  stepBeat,
  stepIndexAfter,
  type TempoLine,
  tapTempo,
  beatAtTime as tempoBeatAt,
  timeAtBeat as tempoTimeAt,
} from '../engines/index.js'
import { wallClockMs } from './scheduler.js'

/**
 * Main's time base: ms on `performance.timeOrigin + performance.now()` — the
 * scheduler's `wallClockMs` itself, so a step time the clock gives is a time
 * the scheduler turns into a timetag, with nothing to convert (#56).
 */
export const mainClockNow: () => number = wallClockMs

/** One step of the grid: its index from beat 0, its beat (swing applied) and when it falls. */
export interface ClockStep {
  readonly index: number
  readonly beat: number
  readonly timeMs: number
}

/** What the arp (and the P3 sequencer) read from the clock (46.8). */
export interface Clock {
  /** Now, on the clock's time base: the one step times are on, and the one the scheduler takes. */
  now(): number
  readonly bpm: number
  readonly source: ClockSource
  /** Steps are due: false while MIDI clock waits for ticks or is stopped. */
  readonly running: boolean
  readonly locked: boolean
  /** The beat at `timeMs` (fractional); while stopped, the beat it stopped on. */
  beatAt(timeMs: number): number
  /** When `beat` falls, on the current tempo line. */
  timeAt(beat: number): number
  /** The first step of `division` strictly after `afterMs`, swung; null while not running. */
  nextStep(division: Division, swing: number, afterMs: number): ClockStep | null
  /**
   * The first note after silence (46.4): the internal grid restarts at beat 0
   * there; MIDI clock ignores it. Beyond 46.8's list: the arp and the P3
   * sequencer need it through the seam.
   */
  anchor(timeMs: number): void
  onBeat(listener: (state: ClockState) => void): () => void
  onChange(listener: (state: ClockState) => void): () => void
}

/** The timers the clock uses for its beat events (tests pass their own). */
export interface ClockTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const NODE_TIMERS: ClockTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    // A beat event never keeps a process alive on its own.
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export interface PerformanceClockOptions {
  /** Default: internal, 120 BPM. */
  readonly settings?: ClockSettings
  /** Main's time base (default mainClockNow). */
  readonly now?: () => number
  readonly timers?: ClockTimers
}

/** Float slack when reading which whole beat a time falls on. */
const BEAT_SLACK = 1e-9

type Sync = ClockState['sync']

export class PerformanceClock implements Clock {
  readonly #now: () => number
  readonly #timers: ClockTimers
  #settings: ClockSettings
  /** The grid: beat `anchorBeat` at `anchorMs`, at `bpm` (internal tempo or MIDI's fitted one). */
  #line: TempoLine
  #running: boolean
  #sync: Sync
  /** The beat a stopped (or waiting) clock holds. */
  #heldBeat = 0
  #taps: readonly number[] = []
  /** Renderer `performance.now()` → main's time base, from the page's handshake; null without one. */
  #pageOffset: number | null = null
  #pageOrigin: number | null = null
  /** Restarts of beat 0 on the internal grid (`anchor`): MIDI clock out sends a new Start for each (#134). */
  #epoch = 0
  #beatTimer: unknown = null
  /** The beat event last emitted, and when its beat fell: a timer that fires early must not emit it twice. */
  #lastBeat: { readonly beat: number; readonly atMs: number } | null = null
  #disposed = false
  readonly #beatListeners = new Set<(state: ClockState) => void>()
  readonly #changeListeners = new Set<(state: ClockState) => void>()

  constructor(opts: PerformanceClockOptions = {}) {
    this.#now = opts.now ?? mainClockNow
    this.#timers = opts.timers ?? NODE_TIMERS
    const settings = opts.settings ?? DEFAULT_CLOCK_SETTINGS
    this.#settings = { bpm: normalizeBpm(settings.bpm), source: settings.source }
    this.#line = { anchorMs: this.#now(), anchorBeat: 0, bpm: this.#settings.bpm }
    const internal = this.#settings.source === 'internal'
    this.#sync = internal ? 'internal' : 'waiting'
    this.#running = internal
    this.#scheduleBeat()
  }

  now(): number {
    return this.#now()
  }

  get settings(): ClockSettings {
    return this.#settings
  }

  get bpm(): number {
    return this.#line.bpm
  }

  get source(): ClockSource {
    return this.#settings.source
  }

  get running(): boolean {
    return this.#running
  }

  get locked(): boolean {
    return this.#sync === 'internal' || this.#sync === 'locked'
  }

  beatAt(timeMs: number): number {
    return this.#running ? tempoBeatAt(this.#line, timeMs) : this.#heldBeat
  }

  timeAt(beat: number): number {
    return tempoTimeAt(this.#line, beat)
  }

  nextStep(division: Division, swing: number, afterMs: number): ClockStep | null {
    if (!this.#running) return null
    // The beat is only a first guess: at epoch-ms times the timeAt/beatAt
    // round trip is off by ~1e-7 beats at a tempo whose ms per beat is not an
    // integer, so a step time handed back in may read as just before its own
    // step. Settle it in time, the same timeAt that made the step's time, so
    // the step returned is always strictly after `afterMs` and never the one
    // before it was passed back (#56 review).
    const stepAt = (index: number) => this.timeAt(stepBeat(index, division, swing))
    let index = stepIndexAfter(this.beatAt(afterMs), division, swing)
    // The guess is off by at most the one step either side of `afterMs`.
    if (stepAt(index) <= afterMs) index += 1
    else if (stepAt(index - 1) > afterMs) index -= 1
    const beat = stepBeat(index, division, swing)
    return { index, beat, timeMs: this.timeAt(beat) }
  }

  state(): ClockState {
    const beat = Math.floor(this.beatAt(this.#now()) + BEAT_SLACK)
    return {
      bpm: this.#line.bpm,
      source: this.#settings.source,
      locked: this.locked,
      running: this.#running,
      sync: this.#sync,
      beat,
      beatAtMs: this.timeAt(beat),
      beatsPerBar: BEATS_PER_BAR,
    }
  }

  onBeat(listener: (state: ClockState) => void): () => void {
    this.#beatListeners.add(listener)
    return () => {
      this.#beatListeners.delete(listener)
    }
  }

  onChange(listener: (state: ClockState) => void): () => void {
    this.#changeListeners.add(listener)
    return () => {
      this.#changeListeners.delete(listener)
    }
  }

  /** Change the settings (validated by the caller: clockSettingsPatchSchema). The tempo is normalized. */
  set(patch: ClockSettingsPatch): ClockState {
    this.#change(() => {
      const now = this.#now()
      if (patch.bpm !== undefined) {
        const bpm = normalizeBpm(patch.bpm)
        this.#settings = { ...this.#settings, bpm }
        if (this.#sync === 'internal') this.#rebase(now, bpm)
      }
      if (patch.source !== undefined && patch.source !== this.#settings.source) {
        this.#settings = { ...this.#settings, source: patch.source }
        if (patch.source === 'internal') {
          this.#rebase(now, this.#settings.bpm)
          this.#sync = 'internal'
          this.#running = true
        } else {
          this.#hold(now)
          this.#sync = 'waiting'
        }
      }
    })
    return this.state()
  }

  /** A tap of tap tempo (46.3): the internal tempo is set once a run gives one. */
  tap(atMs: number = this.#now()): ClockState {
    const run = tapTempo(this.#taps, atMs)
    this.#taps = run.taps
    if (run.bpm !== null) this.set({ bpm: run.bpm })
    return this.state()
  }

  /** The first note after silence (46.4): the internal grid restarts there, at beat 0. MIDI ignores it. */
  anchor(timeMs: number): void {
    if (this.#sync !== 'internal') return
    this.#change(() => {
      this.#line = { anchorMs: timeMs, anchorBeat: 0, bpm: this.#line.bpm }
      this.#epoch += 1
    }, true)
  }

  /**
   * The grid MIDI clock out pulses on (#134), on main's time base: the tempo
   * line while the source is internal and running, else `running: false`.
   */
  clockOutGrid(): ClockOutGrid {
    return {
      running: this.#settings.source === 'internal' && this.#running,
      bpm: this.#line.bpm,
      anchorMs: this.#line.anchorMs,
      anchorBeat: this.#line.anchorBeat,
      epoch: this.#epoch,
    }
  }

  /**
   * The same grid on the page's `performance.now()` base (what Web MIDI's send
   * stamps take), through the handshake's offset; null until the page has handshaken.
   */
  clockOutGridForPage(): ClockOutGrid | null {
    return this.#pageOffset === null
      ? null
      : clockOutGridToPageTime(this.clockOutGrid(), this.#pageOffset)
  }

  /**
   * The page's clock (46.10): `now` is its `performance.now()` when it sent this,
   * read here at `receivedAtMs`. The difference is the offset plus the IPC delay,
   * so the smallest of a page's handshakes is the best; another `timeOrigin` is a
   * new page, and starts over.
   */
  handshake(page: ClockHandshake, receivedAtMs: number = this.#now()): void {
    const offset = receivedAtMs - page.now
    if (this.#pageOrigin !== page.timeOrigin || this.#pageOffset === null) {
      this.#pageOrigin = page.timeOrigin
      this.#pageOffset = offset
    } else {
      this.#pageOffset = Math.min(this.#pageOffset, offset)
    }
  }

  /** The follower's state, from the page (validated by the caller: clockFollowSchema). */
  follow(update: ClockFollowUpdate): void {
    const offset = this.#pageOffset
    if (this.#settings.source !== 'midi' || offset === null || this.#disposed) return
    this.#change(() => {
      const now = this.#now()
      if (update.sync === 'waiting' || update.bpm === null || update.phaseAtMs === null) {
        this.#hold(now)
        this.#sync = 'waiting'
        return
      }
      const wasRunning = this.#running
      const held = this.beatAt(now)
      this.#line = { anchorMs: update.phaseAtMs + offset, anchorBeat: 0, bpm: update.bpm }
      this.#sync = update.sync
      this.#running = update.running
      // Stopped: the beat holds where the stop found it.
      if (!update.running) this.#heldBeat = wasRunning ? held : this.#heldBeat
    })
  }

  /** The page that followed MIDI clock is gone (crashed, reloaded): the clock is lost, tempo held. */
  externalGone(): void {
    this.#pageOffset = null
    this.#pageOrigin = null
    if (this.#sync !== 'locked') return
    this.#change(() => {
      this.#sync = 'lost'
    })
  }

  dispose(): void {
    this.#disposed = true
    this.#clearBeat()
    this.#beatListeners.clear()
    this.#changeListeners.clear()
  }

  /** Keep the beat continuous at `now` and go on at `bpm`. */
  #rebase(now: number, bpm: number): void {
    this.#line = { anchorMs: now, anchorBeat: this.beatAt(now), bpm }
  }

  /** Stop running, holding the beat it is on. */
  #hold(now: number): void {
    if (this.#running) this.#heldBeat = this.beatAt(now)
    this.#running = false
  }

  /** Run `apply`; tell the listeners if what the window shows changed (or always, when `force`). */
  #change(apply: () => void, force = false): void {
    if (this.#disposed) return
    const before = this.state()
    apply()
    const after = this.state()
    const changed =
      force ||
      before.bpm !== after.bpm ||
      before.source !== after.source ||
      before.sync !== after.sync ||
      before.running !== after.running ||
      before.beat !== after.beat
    if (before.source !== after.source) {
      console.error(`[usyn] clock: source ${before.source} -> ${after.source}`)
    }
    if (before.sync !== after.sync && (after.sync === 'locked' || after.sync === 'lost')) {
      console.error(`[usyn] MIDI clock: ${after.sync}`)
    }
    this.#scheduleBeat()
    if (!changed) return
    // Each listener on its own: one that throws must not cost the others the change.
    for (const listener of [...this.#changeListeners]) {
      try {
        listener(after)
      } catch (err) {
        console.error(`[usyn] clock listener failed: ${errorText(err)}`)
      }
    }
  }

  #clearBeat(): void {
    if (this.#beatTimer !== null) this.#timers.clearTimeout(this.#beatTimer)
    this.#beatTimer = null
  }

  /** Arm the timer for the next beat boundary (only while running). */
  #scheduleBeat(): void {
    this.#clearBeat()
    if (this.#disposed || !this.#running) return
    const now = this.#now()
    let target = Math.floor(this.beatAt(now) + BEAT_SLACK) + 1
    // A Node timer can fire up to ~1 ms before a fractional deadline, while
    // beatAt(now) still reads just under the beat it emitted: that beat is
    // done. (A restart's beat 1 falls a whole beat on, so it is not skipped.)
    const last = this.#lastBeat
    if (
      last !== null &&
      target === last.beat &&
      Math.abs(this.timeAt(target) - last.atMs) < 30_000 / this.#line.bpm
    ) {
      target += 1
    }
    this.#beatTimer = this.#timers.setTimeout(
      () => this.#onBeatTimer(target),
      this.timeAt(target) - now,
    )
  }

  #onBeatTimer(target: number): void {
    this.#beatTimer = null
    if (this.#disposed || !this.#running) return
    const state: ClockState = { ...this.state(), beat: target, beatAtMs: this.timeAt(target) }
    this.#lastBeat = { beat: target, atMs: state.beatAtMs }
    for (const listener of [...this.#beatListeners]) listener(state)
    this.#scheduleBeat()
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
