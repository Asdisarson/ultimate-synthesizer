/**
 * The sequencer at run time (#127; decisions 74.1-74.4, 74.7 on the clock of
 * 46.4-46.8): the transport, and one track per engine stepping the pattern, each on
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
 * The count-in (#133; 74.14): `play` from a stopped transport with record armed
 * (`countIn`) does not start the pattern at once. One bar of clicks (the
 * metronome's, perform/metronome.ts, which reads `countIn` here) sounds first, on
 * the grid `play` would have started on (the internal clock's beat 0 at the first
 * click, else the next whole beat), and the pattern starts on the beat after the
 * fourth click, so the transport's beat 0 is exactly one bar later and recording
 * begins there. Until then the tracks have no places, so `trackGrid` is not live
 * and nothing played is written (it stays in the rolling Keep buffer), and `playing`
 * is true, so the arp does not take the grid. `stop` (and a CmdPeriod, which stops)
 * cancels it. A MIDI clock that is not running is waited for, as play does; when it
 * stops mid count-in the count-in starts over when it runs again.
 *
 * A step's param locks (#128) go with its notes, checked against the track's
 * engine with the rest of the pattern in `setPattern`.
 *
 * The bank (#129; 74.5): sixteen patterns and a chain (the owner stores them: `onBankChange`,
 * #131; the live slot, a queued pattern and the chain's place are never stored). The live pattern is a slot of the bank, `current`. A pattern lasts
 * its `bars` from where its run started; choosing another with `queue` while
 * the transport plays queues it for that bar line, replaceable and
 * cancellable until it lands, and while stopped it is chosen at once. A
 * landing starts every track of the new pattern at its first step on the
 * switch beat; the old pattern's steps from that beat on never play (a
 * track mid-loop is cut), a step it started keeps its note-off (its gate
 * stands, nothing is cut), and a step that left the bar by its nudge still
 * sounds (`#retiring`). Landing is decided when the bar line comes inside
 * the lookahead, so a choice made in the last LOOKAHEAD_MS before it waits a
 * bar: a bundle can't be recalled. A lone pattern's tracks keep looping on
 * their own at its bar lines; only a landing (a switch, or a chain's next
 * play of a link, a repeat included) restarts them.
 *
 * The chain (74.5): while the player follows it, each bar line of a play
 * moves to the next play of the link (its repeat count), then the next link,
 * then the first link (loop) or the end of the chain: the transport stops
 * there, without a release, so the last notes end on their own gates. A
 * pattern chosen by hand takes the player off the chain; `setChain` or the
 * next `play` after the chain was set puts it back on, at its first link.
 *
 * Steps play as written (74.7): no pipeline stage sees them. Each step note is
 * a key of its own (a counter), so a release never reaches a later step's
 * voice of the same pitch.
 */
import {
  BANK_SIZE,
  type Bank,
  BEATS_PER_BAR,
  type Chain,
  type ChainPosition,
  chainNext,
  chainSchema,
  chainStart,
  type Division,
  divisionBeats,
  ENGINE_IDS,
  type EngineId,
  emptyChain,
  emptyPattern,
  gateBeats,
  msPerBeat,
  nudgeBeats,
  type Pattern,
  patternBars,
  patternIndexOk,
  patternSchema,
  type RecordGrid,
  type SeqPosition,
  type StepLock,
  stepAt,
  stepPlays,
  type Track,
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
  /**
   * The bank changed (#131): a pattern written (`setPattern`, `setPatternAt`, so
   * the recorder's writes, Keep and step entry too), the whole bank, or the
   * chain. The owner stores it; the sequencer knows no store. Not called for
   * the live slot, a queued pattern, the chain's place or the transport. A throw
   * is reported through `onError` and never undoes the change.
   */
  readonly onBankChange?: (bank: Bank) => void
  /**
   * Whether a `play` from a stopped transport counts in first (#133): the rack
   * says yes while record is armed. Read once, at `play`. Default: never.
   */
  readonly countIn?: () => boolean
  /**
   * The transport changed (played, stopped, the count-in began or ended, a chain
   * ended): the metronome looks again. A throw is reported through `onError`.
   */
  readonly onTransport?: () => void
  /**
   * The state a `seq` event reports changed by itself (#136): a queued pattern
   * landed, or the chain moved to its next link or repeat. Once per bar line at
   * most, never per step or beat. (The transport's own changes are `onTransport`'s.)
   * A throw is reported through `onError`.
   */
  readonly onStateChange?: () => void
}

/** The count-in is one bar. */
export const COUNT_IN_BEATS = BEATS_PER_BAR

/** A count-in in progress: its clicks fall on the beats `startBeat` … `endBeat - 1`, and the pattern starts on `endBeat`. */
export interface CountIn {
  readonly startBeat: number
  readonly endBeat: number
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
  /** The beat before which nothing of this run sounds (its start, or the switch beat). */
  floorBeat: number
  /**
   * Pitches a live press already sounded for a step not yet taken, by its count
   * (#130): the step, written under the player's hands, plays the rest.
   */
  heard: Map<number, readonly number[]>
}

/** The pattern's run: from `startBeat` it lasts the pattern's bars. */
interface Run {
  startBeat: number
}

/** A track of a pattern that was left, still sending the steps that fall before the switch beat. */
interface Retiring {
  readonly engine: EngineId
  readonly track: Track
  readonly place: TrackPlace
  /** The switch beat: a step on the grid at or past it is not played. */
  readonly bound: number
}

/** A grid beat this close to the bound is on it (fractions of a beat add up inexactly). */
const BOUND_EPSILON = 1e-9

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
  readonly #onBankChange: ((bank: Bank) => void) | undefined
  readonly #wantsCountIn: () => boolean
  readonly #onTransport: (() => void) | undefined
  readonly #onStateChange: (() => void) | undefined
  /** The bank's sixteen patterns; replaced whole, never edited in place. */
  /**
   * The tracks muted (#136): steps only. A muted track's steps are not sent
   * while it is muted, its sounding notes end on their own gates, and live keys
   * on its engine still play. The sequencer's own, global across patterns, never
   * stored: every start has none.
   */
  readonly #muted = new Set<EngineId>()
  #patterns: readonly Pattern[] = Array.from({ length: BANK_SIZE }, () => emptyPattern())
  #chain: Chain = emptyChain()
  /** The live pattern's slot. */
  #current = 0
  /** The slot queued for the live pattern's bar line, if any. */
  #queued: number | null = null
  /** Whether the chain plays the patterns (false once one was chosen by hand). */
  #followChain = true
  #chainPosition: ChainPosition | null = null
  #playing = false
  /** Each track's place while the pattern runs; null while stopped or waiting for the clock. */
  #places: Map<EngineId, TrackPlace> | null = null
  #run: Run | null = null
  /** The count-in in progress, once it has a grid; null otherwise (including while a MIDI clock is waited for). */
  #countIn: CountIn | null = null
  /** `play` asked for a count-in, and the run has not started yet: kept while a stopped MIDI clock is waited for. */
  #countInWanted = false
  #retiring: Retiring[] = []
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
    this.#onBankChange = opts.onBankChange
    this.#wantsCountIn = opts.countIn ?? (() => false)
    this.#onTransport = opts.onTransport
    this.#onStateChange = opts.onStateChange
    this.#unsubscribe = this.#clock.onChange((state) => this.#onClockChange(state.running))
  }

  /** The transport: whether the pattern is playing (or waiting for a MIDI clock to run). */
  get playing(): boolean {
    return this.#playing
  }

  /**
   * Whether `play` is counting in (#133): a bar of clicks before the pattern.
   * `playing` is true meanwhile. Also true while a MIDI clock is waited for.
   */
  get countingIn(): boolean {
    return this.#playing && this.#countInWanted
  }

  /** The count-in's beats once it has a grid, else null. */
  get countIn(): CountIn | null {
    return this.#countIn
  }

  /**
   * The beat the bar's first click falls on: the count-in's first, else the live run's
   * start (beat 0 of a pattern, or the whole beat play joined the grid on), else null.
   * The metronome accents every fourth beat from it.
   */
  get barOrigin(): number | null {
    return this.#countIn?.startBeat ?? this.#run?.startBeat ?? null
  }

  /** The live pattern: the bank's slot `current`. */
  get pattern(): Pattern {
    return this.#pattern
  }

  get #pattern(): Pattern {
    return this.#patterns[this.#current] as Pattern
  }

  /** The bank: sixteen patterns and the chain. */
  get bank(): Bank {
    return { patterns: this.#patterns, chain: this.#chain }
  }

  get chain(): Chain {
    return this.#chain
  }

  /** The live pattern's slot, 0-15. */
  get current(): number {
    return this.#current
  }

  /** The slot queued for the live pattern's bar line, or null. */
  get queued(): number | null {
    return this.#queued
  }

  /** Whether the chain plays the patterns (an empty chain plays none). */
  get followingChain(): boolean {
    return this.#followChain
  }

  /** The engines whose tracks are muted (#136). */
  get mutes(): ReadonlySet<EngineId> {
    return this.#muted
  }

  /**
   * Mute or unmute `engine`'s track (#136): its steps are skipped while muted
   * (the track keeps its place, so it comes back on the grid) and a note already
   * sounding ends on its gate. Never a bank change: nothing is stored.
   */
  setMuted(engine: EngineId, muted: boolean): void {
    if (!ENGINE_IDS.includes(engine)) throw new RangeError(`no engine '${engine}'`)
    if (muted) this.#muted.add(engine)
    else this.#muted.delete(engine)
  }

  /** The chain's place while it plays, or null (stopped, off the chain, or past its end). */
  get chainPosition(): ChainPosition | null {
    return this.#chainPosition
  }

  /**
   * Where the transport is now (#136), read when asked and never streamed: the
   * bar and beat of the live pattern's run and each track's step on the grid at
   * this moment (the player is up to a lookahead ahead of it). A count-in's bar
   * is bar 0 and no track has a step. Null while stopped, or while a clock that
   * is not running is waited for.
   */
  position(): SeqPosition | null {
    if (!this.#playing || !this.#clock.running) return null
    const beat = this.#clock.beatAt(this.#clock.now())
    const none = Object.fromEntries(ENGINE_IDS.map((engine) => [engine, null])) as Record<
      EngineId,
      number | null
    >
    const countIn = this.#countIn
    if (countIn) {
      const into = Math.min(COUNT_IN_BEATS - 1, Math.max(0, Math.floor(beat - countIn.startBeat)))
      return { countingIn: true, bar: 0, beat: into + 1, steps: none }
    }
    const run = this.#run
    const places = this.#places
    if (!run || !places) return null
    const into = beat - run.startBeat
    // Inside the start's lead: nothing has sounded yet.
    if (!(into >= 0)) return { countingIn: false, bar: 1, beat: 1, steps: none }
    const bar = Math.min(patternBars(this.#pattern), Math.floor(into / BEATS_PER_BAR) + 1)
    const steps = { ...none }
    for (const [engine, place] of places) {
      const length = this.#pattern.tracks[engine].length
      const taken = Math.floor((beat - place.baseBeat) / divisionBeats(place.division) + 1e-9)
      if (taken < 0) continue
      steps[engine] = (((place.index - place.count + taken) % length) + length) % length
    }
    return {
      countingIn: false,
      bar,
      beat: Math.floor(into % BEATS_PER_BAR) + 1,
      steps,
    }
  }

  patternAt(slot: number): Pattern {
    return this.#patterns[this.#assertSlot(slot)] as Pattern
  }

  /**
   * Replace the live pattern, checked whole first (a bad one throws and
   * changes nothing). While playing, each track goes on from its place at its
   * next step not yet sent.
   */
  setPattern(pattern: Pattern): void {
    this.setPatternAt(this.#current, pattern)
  }

  /**
   * The grid `engine`'s track steps on, for live record and Keep (#130). While
   * the transport plays and the clock runs it is the run's own: the track's
   * place decides where its steps fall (`originBeat` is the beat its place
   * counts from, which is not beat 0 when play joined the grid on a whole
   * beat), and `live` is true. Otherwise it is the clock's beat 0, the track's
   * own division, and `live` is false (a stopped pattern starts there).
   */
  trackGrid(engine: EngineId): { readonly grid: RecordGrid; readonly live: boolean } {
    const track = this.#pattern.tracks[engine]
    const place = this.#clock.running ? this.#places?.get(engine) : undefined
    if (place) {
      return {
        live: true,
        grid: {
          originBeat: place.baseBeat,
          stepBeats: divisionBeats(place.division),
          length: track.length,
          firstIndex: place.index - place.count,
        },
      }
    }
    return {
      live: false,
      grid: {
        originBeat: 0,
        stepBeats: divisionBeats(track.division),
        length: track.length,
        firstIndex: 0,
      },
    }
  }

  /**
   * A live press sounded `pitches` for the step at grid number `n` of
   * `engine`'s track (`trackGrid`), which is being written with them (#130):
   * if the player has not taken that step yet, it leaves those pitches out
   * this once, so the note does not sound a second time in the same pass.
   * A step already taken needs nothing: it is played next loop with them.
   */
  markHeard(engine: EngineId, n: number, pitches: readonly number[]): void {
    const place = this.#places?.get(engine)
    if (!place || n < place.count) return
    place.heard.set(n, [...(place.heard.get(n) ?? []), ...pitches])
  }

  /** Replace the bank's slot `slot`; the live one is `setPattern`'s. */
  setPatternAt(slot: number, pattern: Pattern): void {
    this.#assertSlot(slot)
    const checked = patternSchema.parse(pattern)
    this.#patterns = this.#patterns.map((held, at) => (at === slot ? checked : held))
    this.#bankChanged()
  }

  /**
   * Replace the whole bank (a loaded pattern set), checked whole first. The
   * live slot and a queued pattern stay, and so does whether the player follows
   * the chain; the chain's place does not (it was another chain's): a player on
   * the chain starts it from its first link at the next bar line.
   */
  setBank(bank: Bank): void {
    const chain = chainSchema.parse(bank.chain)
    if (!Array.isArray(bank.patterns) || bank.patterns.length !== BANK_SIZE) {
      throw new RangeError(`a bank holds ${BANK_SIZE} patterns`)
    }
    this.#patterns = bank.patterns.map((pattern) => patternSchema.parse(pattern))
    this.#chain = chain
    this.#chainPosition = null
    this.#bankChanged()
  }

  /**
   * Replace the chain, checked whole first, and put the player on it. A player
   * already on it goes on from its place (a place the new chain doesn't have
   * is its end); one that was off it starts it from its first link at the next
   * bar line while playing, at play otherwise.
   */
  setChain(chain: Chain, opts: { readonly follow?: boolean } = {}): void {
    this.#chain = chainSchema.parse(chain)
    // `follow: false` changes the chain and leaves the player where it was (a loop flag alone, #136).
    if (opts.follow !== false) this.#followChain = true
    if (this.#chain.links.length === 0) this.#chainPosition = null
    this.#bankChanged()
  }

  #bankChanged(): void {
    try {
      this.#onBankChange?.(this.bank)
    } catch (err) {
      this.#onError(err)
    }
  }

  /**
   * Choose the pattern `slot`. While the transport plays it is queued for the
   * live pattern's bar line (a later choice replaces it); while stopped, or
   * waiting for a clock that is not running, it is chosen at once. Either way
   * the player leaves the chain.
   */
  queue(slot: number): void {
    this.#assertSlot(slot)
    if (this.#playing && this.#places !== null) {
      this.#queued = slot
      return
    }
    this.#choose(slot)
  }

  /** Drop the queued pattern: the live one goes on. */
  cancelQueue(): void {
    this.#queued = null
  }

  #choose(slot: number): void {
    this.#current = slot
    this.#queued = null
    this.#followChain = false
    this.#chainPosition = null
  }

  #assertSlot(slot: number): number {
    if (!patternIndexOk(slot)) throw new RangeError(`pattern ${slot} is outside 0–${BANK_SIZE - 1}`)
    return slot
  }

  /** Start every track from its first step. Nothing changes while playing. */
  play(): void {
    if (this.#disposed || this.#playing) return
    this.#playing = true
    this.#retiring = []
    this.#countInWanted = this.#askCountIn()
    this.#begin()
    this.#pump()
    this.#transportChanged()
  }

  #askCountIn(): boolean {
    try {
      return this.#wantsCountIn()
    } catch (err) {
      this.#onError(err)
      return false
    }
  }

  #stateChanged(): void {
    try {
      this.#onStateChange?.()
    } catch (err) {
      this.#onError(err)
    }
  }

  #transportChanged(): void {
    try {
      this.#onTransport?.()
    } catch (err) {
      this.#onError(err)
    }
  }

  /**
   * Stop. With `release` (the default) every track's voices are released now;
   * without, nothing is sent (CmdPeriod has freed, or is about to free, every node).
   */
  stop(opts: { readonly release?: boolean } = {}): void {
    if (!this.#playing && this.#offs.length === 0 && this.#retiring.length === 0) return
    this.#playing = false
    this.#countIn = null
    this.#countInWanted = false
    this.#places = null
    this.#run = null
    this.#retiring = []
    this.#queued = null
    this.#chainPosition = null
    this.#offs = []
    this.#clearTimer()
    if (opts.release !== false) this.#releaseTracks()
    this.#transportChanged()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#playing = false
    this.#countIn = null
    this.#countInWanted = false
    this.#places = null
    this.#run = null
    this.#retiring = []
    this.#offs = []
    this.#clearTimer()
  }

  /** Put every track at its first step, on the clock's grid; while the clock is not running, wait. */
  #begin(): void {
    this.#places = null
    this.#run = null
    this.#countIn = null
    this.#retiring = []
    this.#pickStart()
    const clock = this.#clock
    if (!clock.running) return
    const now = clock.now()
    let originBeat: number
    if (clock.source === 'internal' && this.#mayAnchor()) {
      const at = now + SEQUENCER_START_LEAD_MS
      originBeat = 0
      this.#startAt(originBeat)
      // After the places: the anchor's change event pumps, and must find them.
      this.#seenBeat = Number.NEGATIVE_INFINITY
      clock.anchor(at)
      return
    }
    // The next whole beat — or the one that fell inside the last lookahead: its
    // first step is late by that much, rather than the pattern a beat behind.
    const slack = LOOKAHEAD_MS / msPerBeat(clock.bpm)
    originBeat = Math.ceil(clock.beatAt(now) - slack) + 0
    this.#seenBeat = clock.beatAt(now)
    this.#startAt(originBeat)
  }

  /**
   * The first beat of the transport's start is `beat`: the pattern's beat 0, or,
   * counting in, the first of the bar of clicks the pattern follows.
   */
  #startAt(beat: number): void {
    if (this.#countInWanted) {
      this.#countIn = { startBeat: beat, endBeat: beat + COUNT_IN_BEATS }
    } else {
      this.#place(beat)
    }
  }

  /** The count-in's bar is inside the lookahead: the pattern starts on its last beat's end. */
  #endCountIn(horizon: number): void {
    const countIn = this.#countIn
    if (!countIn) return
    const time = this.#clock.timeAt(countIn.endBeat)
    // Not due yet, or no time at all: never start on a time that is not a number.
    if (!Number.isFinite(time) || time > horizon) return
    this.#countIn = null
    this.#countInWanted = false
    this.#pickStart()
    this.#place(countIn.endBeat)
    this.#transportChanged()
  }

  /** A run starts on a pick: a queued pattern, else the chain's first play, else the live pattern again. */
  #pickStart(): void {
    if (this.#queued !== null) {
      this.#choose(this.#queued)
    } else if (this.#followChain) {
      this.#chainPosition = chainStart(this.#chain)
      const first = this.#chainPosition && this.#chain.links[this.#chainPosition.link]
      if (first) this.#current = first.pattern
    }
  }

  /** Every track at its first step on `originBeat`: a run of the live pattern starts there. */
  #place(originBeat: number): void {
    this.#places = this.#freshPlaces(originBeat)
    this.#run = { startBeat: originBeat }
  }

  #freshPlaces(originBeat: number): Map<EngineId, TrackPlace> {
    return new Map(
      ENGINE_IDS.map((engine) => [
        engine,
        {
          index: 0,
          baseBeat: originBeat,
          count: 0,
          division: this.#pattern.tracks[engine].division,
          first: true,
          floorBeat: originBeat,
          heard: new Map(),
        },
      ]),
    )
  }

  #onClockChange(running: boolean): void {
    if (this.#disposed) return
    if (this.#playing) {
      if (!running) this.#pause()
      else if (this.#places === null && this.#countIn === null) this.#begin()
      else if (this.#clock.beatAt(this.#clock.now()) < this.#seenBeat - BEAT_JUMP) {
        // The song went back (a cycle, a relocate): from the top, on its grid.
        this.#pause()
        this.#begin()
      }
    } else if (!running && (this.#offs.length > 0 || this.#retiring.length > 0)) {
      // A chain that ended still owes its last notes: a stopped clock would never end them.
      this.#pause()
    }
    this.#pump()
  }

  /** The clock stopped, or its beat jumped: what sounds is released; the pattern waits to start again. */
  #pause(): void {
    const sounding = this.#places !== null || this.#offs.length > 0 || this.#retiring.length > 0
    this.#places = null
    this.#run = null
    // A count-in starts over when the clock runs again (`#countInWanted` is kept).
    this.#countIn = null
    this.#retiring = []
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
      if (this.#clock.running) {
        if (this.#countIn) {
          this.#seenBeat = this.#clock.beatAt(now)
          this.#endCountIn(horizon)
        }
        if (this.#places) {
          this.#seenBeat = this.#clock.beatAt(now)
          this.#land(now, horizon)
        }
        // A pattern that was left sends the steps it still owes, before the new one's.
        this.#retiring = this.#retiring.filter(
          (r) => !this.#stepTrack(r.engine, r.place, now, horizon, r.bound, r.track),
        )
        const places = this.#places
        if (places) {
          const bound = this.#switchPending() ? this.#runEnd() : Number.POSITIVE_INFINITY
          for (const [engine, place] of places) {
            this.#stepTrack(engine, place, now, horizon, bound)
          }
        }
        this.#sendOffs(horizon)
      }
    } finally {
      // Whatever went wrong above, the sequencer keeps looking ahead while it plays.
      this.#arm()
    }
  }

  /** The beat the live pattern's run ends on: its bars from where it started. */
  #runEnd(): number {
    return (this.#run?.startBeat ?? 0) + patternBars(this.#pattern) * BEATS_PER_BAR
  }

  /** Whether the bar line will start the tracks over: a queued pattern, or a chain to follow. */
  #switchPending(): boolean {
    return this.#queued !== null || (this.#followChain && this.#chain.links.length > 0)
  }

  /**
   * Take every bar line that falls inside the lookahead: the next play of a
   * chain's link, the queued pattern, or just the next bar of a lone pattern.
   */
  #land(now: number, horizon: number): void {
    while (this.#run && this.#places) {
      const at = this.#runEnd()
      const time = this.#clock.timeAt(at)
      // Not due yet, or no time at all: never land on a time that is not a number.
      if (!Number.isFinite(time) || time > horizon) return
      if (time < now - LOOKAHEAD_MS) {
        // A bar line long past (the live pattern was made shorter, a stalled loop): nothing
        // lands there. The run goes on to the first bar line still to come.
        const span = patternBars(this.#pattern) * BEATS_PER_BAR
        const behind = this.#clock.beatAt(now) - at
        this.#run = {
          startBeat: this.#run.startBeat + Math.max(1, Math.ceil(behind / span)) * span,
        }
        continue
      }
      const leaving = this.#pattern
      let restart = false
      if (this.#queued !== null) {
        this.#current = this.#queued
        this.#queued = null
        this.#followChain = false
        this.#chainPosition = null
        restart = true
      } else if (this.#followChain && this.#chain.links.length > 0) {
        const next = this.#chainPosition
          ? chainNext(this.#chain, this.#chainPosition)
          : chainStart(this.#chain)
        if (next === null) {
          this.#endChain(at)
          return
        }
        this.#chainPosition = next
        this.#current = (this.#chain.links[next.link] as { pattern: number }).pattern
        restart = true
      }
      if (restart) {
        this.#retireAll(at, leaving)
        this.#places = this.#freshPlaces(at)
      }
      this.#run = { startBeat: at }
      if (restart) this.#stateChanged()
    }
  }

  /** The chain is over: the transport stops at its bar line, and every note ends on its own gate. */
  #endChain(at: number): void {
    this.#retireAll(at, this.#pattern)
    this.#playing = false
    this.#places = null
    this.#run = null
    this.#chainPosition = null
    this.#transportChanged()
  }

  /** Hand every live track to `#retiring`: it sends the steps of `left` that fall before `bound`. */
  #retireAll(bound: number, left: Pattern): void {
    for (const [engine, place] of this.#places ?? []) {
      this.#retiring.push({ engine, track: left.tracks[engine], place, bound })
    }
  }
  /**
   * Play `engine`'s steps that are due, moving its place past each. A step on
   * the grid at or past `bound` (a beat) is never played: the pattern ends
   * there, and this returns true. `held` is the track of a pattern that was
   * left; the live pattern's track is read afresh at each step.
   */
  #stepTrack(
    engine: EngineId,
    place: TrackPlace,
    now: number,
    horizon: number,
    bound: number,
    held?: Track,
  ): boolean {
    for (;;) {
      const track = held ?? this.#pattern.tracks[engine]
      if (place.division !== track.division) {
        // A new division: from this step's grid place on, with no gap or overlap.
        place.baseBeat += place.count * divisionBeats(place.division)
        place.count = 0
        place.division = track.division
        place.heard.clear()
      }
      const stepBeats = divisionBeats(track.division)
      // A track made shorter than where it stands wraps at once.
      const index = place.index % track.length
      const step = stepAt(track, index)
      const gridBeat = place.baseBeat + place.count * stepBeats
      if (gridBeat >= bound - BOUND_EPSILON) return true
      const onBeat = gridBeat + nudgeBeats(step, track.division)
      let at = this.#clock.timeAt(onBeat)
      // Nothing sounds before play or the switch beat: a first step nudged early starts there.
      if (place.first) at = Math.max(at, this.#clock.timeAt(place.floorBeat))
      // Not due yet — or no time at all: never step on a time that is not a number.
      if (!(at <= horizon)) return false
      place.first = false
      place.index = (index + 1) % track.length
      // The step's count in the place's frame (`trackGrid`'s grid number) before it moves on.
      const taken = place.count
      place.count += 1
      const heard = place.heard.get(taken)
      place.heard.delete(taken)
      // Missed by more than the lookahead (a stalled loop, a jump ahead): skipped.
      if (at < now - LOOKAHEAD_MS) continue
      // A muted track (#136) keeps its place and sends nothing; it draws no probability either.
      if (this.#muted.has(engine)) continue
      if (step.notes.length === 0 || !stepPlays(step, this.#random)) continue
      // Live record (#130): what the player sounded as this step was written plays next loop, not twice now.
      const sounding = heard
        ? step.notes.filter((written) => !heard.includes(written.note))
        : step.notes
      if (sounding.length === 0) continue
      const keyed = sounding.map((written) => ({ written, key: ++this.#keySeq }))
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
    const stepping =
      (this.#places !== null || this.#countIn !== null || this.#retiring.length > 0) &&
      this.#clock.running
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
