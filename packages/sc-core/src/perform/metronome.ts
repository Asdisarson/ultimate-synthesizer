/**
 * The metronome at run time (#133; GLOSSARY, Metronome): a click on each beat of
 * the clock, accented on the first beat of the bar, heard at the output and never
 * recorded. This file owns the timing; the click's def and where it sits in the
 * tree are `metronome-def.ts` and `server/layout.ts` (CLICK_GROUP, after the
 * recorder), and the rack's player sends it.
 *
 * Timing: as the sequencer's. A click is handed to the player only once its time is
 * inside now + LOOKAHEAD_MS, as one timetagged bundle that can't be recalled, so a
 * stop, a switch-off or a tempo change takes effect at the next click not yet sent.
 * The next click is kept as a whole beat number, never a time, so a tempo change
 * can't play a beat twice or skip one. Beats a stalled event loop missed by more
 * than the lookahead are skipped, not played in a burst. Every time is the clock's
 * (`Clock.timeAt`), which is the scheduler's time base.
 *
 * When it clicks (the sequencer is asked, `MetronomeSource`): while the transport
 * plays, if the metronome is on; during a count-in always, for its four beats only.
 * A stopped transport never clicks. It follows the clock, internal or MIDI, and is
 * quiet while a MIDI clock is not running. The accent falls on every fourth beat from
 * the bar's first (`barOrigin`: the count-in's first click, else the run's beat 0, else
 * the clock's beat 0). It never anchors the clock: the grid is the sequencer's.
 */
import { BEATS_PER_BAR, msPerBeat } from '../engines/index.js'
import { clickVoice, type MetronomeSettings } from '../engines/mix/metronome.js'
import type { Clock, ClockTimers } from './clock.js'
import { LOOKAHEAD_MS } from './scheduler.js'
import type { CountIn } from './sequencer.js'

/** How often it looks ahead while it clicks: twice per lookahead window, as the sequencer does. */
export const METRONOME_TICK_MS = LOOKAHEAD_MS / 2

/** One click, as the player sends it. */
export interface MetronomeClick {
  /** When it sounds, on the clock's time base. */
  readonly atMs: number
  readonly accent: boolean
  readonly freq: number
  /** Linear peak, at most 1. */
  readonly amp: number
}

/** What the metronome clicks through (the rack): one click at a time. */
export interface MetronomePlayer {
  click(click: MetronomeClick): void
}

/** What the metronome asks of the transport (the sequencer; tests pass a plain object). */
export interface MetronomeSource {
  /** The transport plays (or counts in, or waits for a MIDI clock). */
  readonly playing: boolean
  readonly countIn: CountIn | null
  readonly barOrigin: number | null
}

export interface MetronomeOptions {
  readonly clock: Clock
  readonly player: MetronomePlayer
  readonly source: MetronomeSource
  readonly settings: () => MetronomeSettings
  readonly timers?: ClockTimers
  /** A click the player refused: the metronome clicks on. Default: stderr. */
  readonly onError?: (err: unknown) => void
}

/** A beat that jumps back by more than this is a new place in the song, not the follower's jitter. */
const BEAT_JUMP = 0.5

const NODE_TIMERS: ClockTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export class Metronome {
  readonly #clock: Clock
  readonly #player: MetronomePlayer
  readonly #source: MetronomeSource
  readonly #settings: () => MetronomeSettings
  readonly #timers: ClockTimers
  readonly #onError: (err: unknown) => void
  /** The next beat to click, or null: it is worked out afresh at the next look. */
  #nextBeat: number | null = null
  #seenBeat = Number.NEGATIVE_INFINITY
  #timer: unknown = null
  #disposed = false
  readonly #unsubscribe: () => void

  constructor(opts: MetronomeOptions) {
    this.#clock = opts.clock
    this.#player = opts.player
    this.#source = opts.source
    this.#settings = opts.settings
    this.#timers = opts.timers ?? NODE_TIMERS
    this.#onError =
      opts.onError ??
      ((err) => console.error(`[usyn] a click could not be scheduled: ${text(err)}`))
    this.#unsubscribe = this.#clock.onChange((state) => this.#onClockChange(state.running))
  }

  /** The transport or the setting changed: look again now. */
  refresh(): void {
    this.#pump()
  }

  /**
   * Stop clicking and forget the place (a Panic, a CmdPeriod, a generation's end):
   * what is queued in scsynth is the lookahead's last click at most. It starts again
   * at the next `refresh`, when the transport plays.
   */
  stop(): void {
    this.#nextBeat = null
    this.#clearTimer()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#nextBeat = null
    this.#clearTimer()
  }

  /** The beats it may click: up to (not including) `end`; null when the metronome is quiet. */
  #window(): { readonly end: number } | null {
    const countIn = this.#source.countIn
    if (countIn) return { end: countIn.endBeat }
    if (this.#source.playing && this.#settings().on) return { end: Number.POSITIVE_INFINITY }
    return null
  }

  #onClockChange(running: boolean): void {
    if (this.#disposed) return
    // A stopped clock, or a beat that went back (a re-anchor, a relocate): the grid is new.
    if (!running || this.#clock.beatAt(this.#clock.now()) < this.#seenBeat - BEAT_JUMP) {
      this.#nextBeat = null
    }
    this.#pump()
  }

  /** Send every click that falls inside the lookahead, then look again a tick on. */
  #pump(): void {
    if (this.#disposed) return
    try {
      const clock = this.#clock
      const window = this.#window()
      if (window === null || !clock.running) {
        this.#nextBeat = null
        return
      }
      const now = clock.now()
      const horizon = now + LOOKAHEAD_MS
      const origin = this.#source.barOrigin
      if (this.#nextBeat === null) this.#nextBeat = this.#firstBeat(now, origin)
      this.#seenBeat = clock.beatAt(now)
      const { level } = this.#settings()
      for (let guard = 0; guard < 64; guard++) {
        const beat: number = this.#nextBeat
        if (beat >= window.end) break
        const at = clock.timeAt(beat)
        // Not due yet — or no time at all: never click on a time that is not a number.
        if (!(at <= horizon)) break
        this.#nextBeat = beat + 1
        // Missed by more than the lookahead (a stalled loop, a jump ahead): skipped.
        if (at < now - LOOKAHEAD_MS) continue
        const accent = mod(beat - (origin ?? 0), BEATS_PER_BAR) === 0
        try {
          this.#player.click({ atMs: at, accent, ...clickVoice(level, accent) })
        } catch (err) {
          this.#onError(err)
        }
      }
    } finally {
      // Whatever went wrong above, it keeps looking ahead while it clicks.
      this.#arm()
    }
  }

  /**
   * Where clicking starts: a count-in's first beat; else the next whole beat — or the
   * one that fell inside the last lookahead while the bar is only just under way, so the
   * transport's first beat is clicked (the sequencer starts its pattern on it).
   */
  #firstBeat(now: number, origin: number | null): number {
    const countIn = this.#source.countIn
    if (countIn) return countIn.startBeat
    const beat = this.#clock.beatAt(now)
    const early = origin !== null && beat - origin < 1
    const slack = early ? LOOKAHEAD_MS / msPerBeat(this.#clock.bpm) : 0
    return Math.ceil(beat - slack)
  }

  #arm(): void {
    this.#clearTimer()
    if (this.#disposed || this.#window() === null || !this.#clock.running) return
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = null
      this.#pump()
    }, METRONOME_TICK_MS)
  }

  #clearTimer(): void {
    if (this.#timer !== null) this.#timers.clearTimeout(this.#timer)
    this.#timer = null
  }
}

/** `n` modulo `m`, never negative (a beat before the grid's 0). */
function mod(n: number, m: number): number {
  return ((n % m) + m) % m
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
