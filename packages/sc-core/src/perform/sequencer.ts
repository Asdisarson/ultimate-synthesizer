/**
 * The sequencer at run time (#127; decisions 74.1-74.4, 74.7 on the clock of
 * 46.4-46.8): the transport, and seven tracks stepping the pattern, each on
 * its own division and looping at its own length. The pattern itself is pure
 * (`engines/perform/pattern.ts`); this file owns the transport and the timing.
 *
 * Timing: as the arp's (perform/arp.ts). A step is handed to the player only
 * once its time is inside now + LOOKAHEAD_MS, so a stop, a new pattern or a
 * tempo change takes effect at the next step not yet sent; a note's release
 * waits the same way, as a beat, so a tempo change moves it too. Each track
 * keeps its place as a count of steps from a beat, never as a time, so no
 * tempo change can play a step twice. Steps a stalled event loop missed by
 * more than the lookahead are skipped, not played in a burst. Every time is on
 * the clock's time base, which is the scheduler's (`Clock.now`).
 *
 * A whole step goes to the player in one call, and the notes of a step that
 * end together in one more: the rack sends each as one bundle (#124 measured
 * a bundle per note at 16 datagrams for an eight-note step).
 *
 * The transport: `play` starts every track from its first step. On the
 * internal clock the pattern starts SEQUENCER_START_LEAD_MS ahead and the
 * clock's beat 0 is put there (`Clock.anchor`) — unless something else is on
 * the grid already (`mayAnchor`: the arp), and then, as on MIDI clock, it
 * starts on the next whole beat. A MIDI clock that is not running is waited
 * for; when it stops, the sounding steps are released and the pattern starts
 * from the top when it runs again, as it does when the beat jumps back
 * (Logic's cycle). `stop` releases every track's voices now; without
 * `release` it sends nothing (a CmdPeriod frees every node, and no step may
 * land between its `/clearSched` and the tree rebuild).
 *
 * A step's param locks (#128) go with its notes, checked against the track's
 * engine with the rest of the pattern in `setPattern`.
 *
 * Steps play as written (74.7): no pipeline stage sees them. Each step note is
 * a key of its own (a counter), so a release never reaches a later step's
 * voice of the same pitch.
 */
import {
  type Division,
  divisionBeats,
  ENGINE_IDS,
  type EngineId,
  emptyPattern,
  gateBeats,
  msPerBeat,
  nudgeBeats,
  type Pattern,
  patternSchema,
  type StepLock,
  stepAt,
  stepPlays,
} from '../engines/index.js'
import { ARP_START_LEAD_MS } from './arp.js'
import type { Clock, ClockTimers } from './clock.js'
import { LOOKAHEAD_MS } from './scheduler.js'

/** How far ahead the pattern starts on play: the arp's lead, the floor at which a bundle is never late. */
export const SEQUENCER_START_LEAD_MS = ARP_START_LEAD_MS
/** How often the sequencer looks ahead while it plays: twice per lookahead window. */
export const SEQUENCER_TICK_MS = LOOKAHEAD_MS / 2

/** A beat that jumps back by more than this is a new place in the song, not the follower's jitter. */
const BEAT_JUMP = 0.5

/** One note of a step, as the player starts it. */
export interface SequencerNote {
  /** Unique per step note: what its release names. */
  readonly key: number
  readonly note: number
  readonly velocity: number
}

/** What the sequencer plays through (the rack): whole steps, on any engine. */
export interface SequencerPlayer {
  /**
   * Start a step's notes on `engine`'s track at `atMs`, together; `locks`
   * (#128), when the step has any, go to the voices it starts and nothing else.
   */
  stepOn(
    engine: EngineId,
    notes: readonly SequencerNote[],
    atMs: number,
    locks?: readonly StepLock[],
  ): void
  /** End the step notes `keys` of `engine`'s track at `atMs`, together. */
  stepOff(engine: EngineId, keys: readonly number[], atMs: number): void
  /** End every track's voices now — a pending one at its start. */
  releaseTracks(): void
}

export interface SequencerOptions {
  readonly clock: Clock
  readonly player: SequencerPlayer
  readonly timers?: ClockTimers
  /** Probability's draws (tests pass a seeded one); default Math.random. */
  readonly random?: () => number
  /** Whether play may put the internal clock's beat 0 at its start (default: always). False while the arp is on the grid. */
  readonly mayAnchor?: () => boolean
  /** A step or release the player refused: the sequencer steps on. Default: stderr. */
  readonly onError?: (err: unknown) => void
}

const NODE_TIMERS: ClockTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** Where a track stands: its next step is `index`, `count` steps of `division` after `baseBeat`. */
interface TrackPlace {
  index: number
  baseBeat: number
  count: number
  division: Division
  /** No step of this run has been looked at yet. */
  first: boolean
}

interface PendingOff {
  readonly engine: EngineId
  readonly keys: readonly number[]
  readonly beat: number
}

export class Sequencer {
  readonly #clock: Clock
  readonly #player: SequencerPlayer
  readonly #timers: ClockTimers
  readonly #random: () => number
  readonly #mayAnchor: () => boolean
  readonly #onError: (err: unknown) => void
  #pattern: Pattern = emptyPattern()
  #playing = false
  /** Each track's place while the pattern runs; null while stopped or waiting for the clock. */
  #places: Map<EngineId, TrackPlace> | null = null
  /** When this run started: no step sounds before it. */
  #startMs = 0
  /** The clock's beat when last looked at: a jump back restarts the pattern. */
  #seenBeat = Number.NEGATIVE_INFINITY
  #keySeq = 0
  /** Releases not sent yet, in beat order. */
  #offs: PendingOff[] = []
  #timer: unknown = null
  #disposed = false
  readonly #unsubscribe: () => void

  constructor(opts: SequencerOptions) {
    this.#clock = opts.clock
    this.#player = opts.player
    this.#timers = opts.timers ?? NODE_TIMERS
    this.#random = opts.random ?? Math.random
    this.#mayAnchor = opts.mayAnchor ?? (() => true)
    this.#onError =
      opts.onError ??
      ((err) =>
        console.error(`[usyn] a step or its release could not be scheduled: ${errorText(err)}`))
    this.#unsubscribe = this.#clock.onChange((state) => this.#onClockChange(state.running))
  }

  /** The transport: whether the pattern is playing (or waiting for a MIDI clock to run). */
  get playing(): boolean {
    return this.#playing
  }

  get pattern(): Pattern {
    return this.#pattern
  }

  /**
   * Replace the pattern, checked whole first (a bad one throws and changes
   * nothing). While playing, each track goes on from its place at its next
   * step not yet sent.
   */
  setPattern(pattern: Pattern): void {
    this.#pattern = patternSchema.parse(pattern)
  }

  /** Start every track from its first step. Nothing changes while playing. */
  play(): void {
    if (this.#disposed || this.#playing) return
    this.#playing = true
    this.#begin()
    this.#pump()
  }

  /**
   * Stop. With `release` (the default) every track's voices are released now;
   * without, nothing is sent (CmdPeriod has freed, or is about to free, every node).
   */
  stop(opts: { readonly release?: boolean } = {}): void {
    if (!this.#playing && this.#offs.length === 0) return
    this.#playing = false
    this.#places = null
    this.#offs = []
    this.#clearTimer()
    if (opts.release !== false) this.#releaseTracks()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#playing = false
    this.#places = null
    this.#offs = []
    this.#clearTimer()
  }

  /** Put every track at its first step, on the clock's grid; while the clock is not running, wait. */
  #begin(): void {
    this.#places = null
    const clock = this.#clock
    if (!clock.running) return
    const now = clock.now()
    let originBeat: number
    if (clock.source === 'internal' && this.#mayAnchor()) {
      const at = now + SEQUENCER_START_LEAD_MS
      originBeat = 0
      this.#startMs = at
      this.#place(originBeat)
      // After the places: the anchor's change event pumps, and must find them.
      this.#seenBeat = Number.NEGATIVE_INFINITY
      clock.anchor(at)
      return
    }
    // The next whole beat — or the one that fell inside the last lookahead: its
    // first step is late by that much, rather than the pattern a beat behind.
    const slack = LOOKAHEAD_MS / msPerBeat(clock.bpm)
    originBeat = Math.ceil(clock.beatAt(now) - slack) + 0
    this.#startMs = clock.timeAt(originBeat)
    this.#seenBeat = clock.beatAt(now)
    this.#place(originBeat)
  }

  #place(originBeat: number): void {
    this.#places = new Map(
      ENGINE_IDS.map((engine) => [
        engine,
        {
          index: 0,
          baseBeat: originBeat,
          count: 0,
          division: this.#pattern.tracks[engine].division,
          first: true,
        },
      ]),
    )
  }

  #onClockChange(running: boolean): void {
    if (this.#disposed) return
    if (this.#playing) {
      if (!running) this.#pause()
      else if (this.#places === null) this.#begin()
      else if (this.#clock.beatAt(this.#clock.now()) < this.#seenBeat - BEAT_JUMP) {
        // The song went back (a cycle, a relocate): from the top, on its grid.
        this.#pause()
        this.#begin()
      }
    }
    this.#pump()
  }

  /** The clock stopped, or its beat jumped: what sounds is released; the pattern waits to start again. */
  #pause(): void {
    const sounding = this.#places !== null || this.#offs.length > 0
    this.#places = null
    this.#offs = []
    if (sounding) this.#releaseTracks()
  }

  /**
   * A release the player refuses is reported, never thrown: this runs from
   * the clock's listener and from `stop`, which a Panic must get through.
   */
  #releaseTracks(): void {
    try {
      this.#player.releaseTracks()
    } catch (err) {
      this.#onError(err)
    }
  }

  /** Send every release and step that falls inside the lookahead, then look again a tick on. */
  #pump(): void {
    if (this.#disposed) return
    try {
      const now = this.#clock.now()
      const horizon = now + LOOKAHEAD_MS
      // Releases first: a note that ends where the next step starts is let go before it.
      this.#sendOffs(horizon)
      const places = this.#places
      if (places && this.#clock.running) {
        this.#seenBeat = this.#clock.beatAt(now)
        for (const [engine, place] of places) this.#stepTrack(engine, place, now, horizon)
        this.#sendOffs(horizon)
      }
    } finally {
      // Whatever went wrong above, the sequencer keeps looking ahead while it plays.
      this.#arm()
    }
  }

  /** Play `engine`'s steps that are due, moving its place past each. */
  #stepTrack(engine: EngineId, place: TrackPlace, now: number, horizon: number): void {
    for (;;) {
      const track = this.#pattern.tracks[engine]
      if (place.division !== track.division) {
        // A new division: from this step's grid place on, with no gap or overlap.
        place.baseBeat += place.count * divisionBeats(place.division)
        place.count = 0
        place.division = track.division
      }
      const stepBeats = divisionBeats(track.division)
      // A track made shorter than where it stands wraps at once.
      const index = place.index % track.length
      const step = stepAt(track, index)
      const onBeat = place.baseBeat + place.count * stepBeats + nudgeBeats(step, track.division)
      let at = this.#clock.timeAt(onBeat)
      // Nothing sounds before play: a first step nudged early starts at the start.
      if (place.first) at = Math.max(at, this.#startMs)
      // Not due yet — or no time at all: never step on a time that is not a number.
      if (!(at <= horizon)) return
      place.first = false
      place.index = (index + 1) % track.length
      place.count += 1
      // Missed by more than the lookahead (a stalled loop, a jump ahead): skipped.
      if (at < now - LOOKAHEAD_MS) continue
      if (step.notes.length === 0 || !stepPlays(step, this.#random)) continue
      const keyed = step.notes.map((written) => ({ written, key: ++this.#keySeq }))
      const notes = keyed.map(({ written, key }) => ({
        key,
        note: written.note,
        velocity: written.velocity,
      }))
      try {
        if (step.locks && step.locks.length > 0) {
          this.#player.stepOn(engine, notes, at, step.locks)
        } else this.#player.stepOn(engine, notes, at)
      } catch (err) {
        this.#onError(err)
        continue
      }
      // The notes that end together are released together.
      const ends = new Map<number, number[]>()
      for (const { written, key } of keyed) {
        const beat = onBeat + gateBeats(written, track.division)
        const keys = ends.get(beat) ?? []
        keys.push(key)
        ends.set(beat, keys)
      }
      for (const [beat, keys] of ends) this.#offs.push({ engine, keys, beat })
      this.#offs.sort((a, b) => a.beat - b.beat)
    }
  }

  #sendOffs(horizon: number): void {
    while (this.#offs.length > 0) {
      const off = this.#offs[0] as PendingOff
      const at = this.#clock.timeAt(off.beat)
      if (!(at <= horizon)) return
      this.#offs.shift()
      try {
        this.#player.stepOff(off.engine, off.keys, at)
      } catch (err) {
        this.#onError(err)
      }
    }
  }

  /**
   * Look again a tick on — only while there is something to look for: steps
   * to send while the clock runs, or a release pending. A clock that is not
   * running wakes nothing; its change listener pumps when it starts.
   */
  #arm(): void {
    this.#clearTimer()
    if (this.#disposed) return
    const stepping = this.#places !== null && this.#clock.running
    if (!stepping && this.#offs.length === 0) return
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = null
      this.#pump()
    }, SEQUENCER_TICK_MS)
  }

  #clearTimer(): void {
    if (this.#timer !== null) this.#timers.clearTimeout(this.#timer)
    this.#timer = null
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
