/**
 * Step entry, live record and Keep at run time (#130; decisions 74.6-74.7).
 * The rack hands this every LIVE key the instant its notes leave the pipeline's
 * chord stage and before the arp (`EngineRack.#liveKeyOn`): the notes are what
 * the arp or voice mode is handed, after transpose and scale lock and chord,
 * at the velocity the voice gets (curve and soft pedal applied). Three things
 * use them, the pure parts being `engines/perform/record.ts`:
 *
 * - The rolling buffer: always, transport or not, record armed or not, the
 *   last eight bars of live notes with their onsets and releases. `keep()`
 *   writes them to the live pattern's track of the engine each was played on
 *   (quantised, laid over the track's loop) and empties the buffer.
 * - Step entry: while a step is held (`holdStep`), a press on the held step's
 *   engine is written into that step instead of being recorded: the key still
 *   sounds. A press of a note the step holds takes it out again.
 * - Live record: armed and the transport playing, each note goes on its
 *   engine's track at the step nearest it, the remainder its nudge. A note is
 *   written when it starts (at the default gate), and its gate is set when the
 *   key is let go, in steps of the track, at most one loop of it.
 *
 * Only live keys of the active engine are tapped: never a track's own source,
 * the arp's, a phrase's (`playNotes`), which do not pass through the rack's
 * live path at all, and `isLiveSource` refuses them again here. A key-up for a
 * key never tapped is a no-op (a phrase ends its notes through the same public
 * `noteOff`).
 *
 * Writes go through `Sequencer.setPatternAt` (checked whole) into the slot the
 * note was written to, so a queued switch or a chain moving the live pattern
 * between a press and its release never moves a gate onto another pattern.
 *
 * A recorded step is written under the player's hands: the player is told what
 * the press already sounded (`Sequencer.markHeard`), so a step written before
 * its turn does not play the note a second time in that pass.
 */
import { ARP_SOURCE } from '../engines/commands.js'
import {
  ENGINE_IDS,
  type EngineId,
  KeepBuffer,
  type KeepNote,
  keepPlace,
  keepSpanMs,
  RECORD_GATE_DEFAULT,
  type RecordSnap,
  recordGate,
  recordJoinsChord,
  recordOverdub,
  recordSnap,
  recordToggle,
  type StepNote,
  stepAt,
  TRACK_LENGTH_MAX,
  type Track,
  withStep,
} from '../engines/index.js'
import { isTrackSource } from '../engines/track-source.js'
import type { Clock } from './clock.js'
import type { Sequencer } from './sequencer.js'

/** A step held for entry: a press on its engine is written into it. */
export interface HeldStep {
  readonly engine: EngineId
  readonly index: number
  /** The bank slot that was live when it was held: a hold never follows a pattern switch. */
  readonly slot: number
}

/** What a Keep did. */
export interface KeepResult {
  /** Notes put on tracks. */
  readonly written: number
  /** Notes left out: a step already held eight. */
  readonly dropped: number
  /** The engines whose tracks got notes. */
  readonly engines: readonly EngineId[]
}

export interface LiveRecorderOptions {
  readonly clock: Clock
  readonly sequencer: Sequencer
}

/** A note this recorder wrote on record, whose gate is set when its key is let go. */
interface Written {
  readonly slot: number
  readonly engine: EngineId
  readonly index: number
  readonly note: number
  readonly velocity: number
  readonly onBeat: number
  readonly stepBeats: number
  readonly length: number
}

/** One live key down: its buffered notes and what record wrote for it. */
interface OpenKey {
  readonly buffered: KeepNote[]
  readonly written: Written[]
}

/** The chord a press may join (the window runs from its first onset). */
interface OpenChord {
  readonly engine: EngineId
  readonly slot: number
  readonly firstMs: number
  readonly snap: RecordSnap
}

/** Whether `source` is a live key's: the arp, a track and a phrase are not. */
export function isLiveSource(source: string): boolean {
  return source !== ARP_SOURCE && !isTrackSource(source) && !source.startsWith('play:')
}

export class LiveRecorder {
  readonly #clock: Clock
  readonly #sequencer: Sequencer
  readonly #buffer = new KeepBuffer()
  readonly #open = new Map<string, OpenKey>()
  #armed = false
  #held: HeldStep | null = null
  #chord: OpenChord | null = null

  constructor(opts: LiveRecorderOptions) {
    this.#clock = opts.clock
    this.#sequencer = opts.sequencer
  }

  /** Whether live record is armed. Not stored: every start has it off. It records while the transport plays. */
  get recordArmed(): boolean {
    return this.#armed
  }

  set recordArmed(armed: boolean) {
    this.#armed = armed
    if (!armed) this.#chord = null
  }

  /** The step held for entry, or null. */
  get heldStep(): HeldStep | null {
    if (this.#held && this.#held.slot !== this.#sequencer.current) this.#held = null
    return this.#held
  }

  /** How many notes the rolling buffer holds. */
  get buffered(): number {
    return this.#buffer.size
  }

  /**
   * Hold `engine`'s step `index` for entry. It must be on the track (`length`
   * steps); holding another replaces it.
   */
  holdStep(engine: EngineId, index: number): void {
    if (!ENGINE_IDS.includes(engine)) throw new RangeError(`no engine '${engine}'`)
    if (!Number.isInteger(index) || index < 0 || index >= TRACK_LENGTH_MAX) {
      throw new RangeError(`step ${index} is outside 0–${TRACK_LENGTH_MAX - 1}`)
    }
    const { length } = this.#sequencer.pattern.tracks[engine]
    if (index >= length) throw new RangeError(`step ${index} is past ${engine}'s ${length} steps`)
    this.#held = { engine, index, slot: this.#sequencer.current }
  }

  releaseStep(): void {
    this.#held = null
  }

  /**
   * A live key went down on `engine` with `notes` (the pipeline's, before the
   * arp) at `velocity`. Called once per key press, at the moment it is
   * heard; `soundsNow` is false when it does not sound at once (the arp is on,
   * or no slice of a kit), and then a recorded step is not marked as heard.
   * A press that step entry takes is the step's alone: it is not buffered.
   * A throw leaves no open key behind.
   */
  keyDown(
    engine: EngineId,
    source: string,
    key: number,
    notes: readonly number[],
    velocity: number,
    soundsNow = true,
  ): void {
    if (!isLiveSource(source) || notes.length === 0) return
    const nowMs = this.#clock.now()
    const id = openId(source, key)
    // A key pressed again before it was let go: the first press ends here.
    this.#close(id, nowMs)
    const held = this.heldStep
    // Entry wins over record: the press is the step's, and sounds as a key does.
    if (held && held.engine === engine && this.#enter(held, notes, velocity)) return
    const open: OpenKey = { buffered: [], written: [] }
    try {
      for (const note of notes) open.buffered.push(this.#buffer.push(engine, note, velocity, nowMs))
      this.#buffer.prune(nowMs - keepSpanMs(this.#clock.bpm))
      this.#open.set(id, open)
      if (!held && this.#armed) this.#record(engine, notes, velocity, nowMs, open, soundsNow)
    } catch (err) {
      this.#open.delete(id)
      for (const kept of open.buffered) this.#buffer.release(kept, nowMs)
      throw err
    }
  }

  /** The key `key` of `source` was let go. Nothing happens for a key that was never tapped. */
  keyUp(source: string, key: number): void {
    this.#close(openId(source, key), this.#clock.now())
  }

  /** Every key `source` holds was let go. */
  releaseSource(source: string): void {
    const nowMs = this.#clock.now()
    const prefix = `${source}\u0000`
    for (const id of [...this.#open.keys()]) if (id.startsWith(prefix)) this.#close(id, nowMs)
  }

  /** Every key was let go (the rack's all-notes-off). */
  releaseAll(): void {
    const nowMs = this.#clock.now()
    for (const id of [...this.#open.keys()]) this.#close(id, nowMs)
    this.#chord = null
  }

  #close(id: string, nowMs: number): void {
    const open = this.#open.get(id)
    if (!open) return
    this.#open.delete(id)
    for (const kept of open.buffered) this.#buffer.release(kept, nowMs)
    for (const written of open.written) this.#setGate(written)
  }

  /**
   * Step entry: the press's notes go into (or out of) the held step of the
   * live slot. A step the track no longer has releases the hold and takes
   * nothing (false: the press is an ordinary key).
   */
  #enter(held: HeldStep, notes: readonly number[], velocity: number): boolean {
    const slot = this.#sequencer.current
    const pattern = this.#sequencer.patternAt(slot)
    const track = pattern.tracks[held.engine]
    if (held.slot !== slot || held.index >= track.length) {
      this.#held = null
      return false
    }
    const step = recordToggle(stepAt(track, held.index), notes, velocity, RECORD_GATE_DEFAULT)
    this.#write(slot, held.engine, withStep(track, held.index, step))
    return true
  }

  /** Live record: the press's notes go on the track at the nearest step, if the transport plays. */
  #record(
    engine: EngineId,
    notes: readonly number[],
    velocity: number,
    nowMs: number,
    open: OpenKey,
    soundsNow: boolean,
  ): void {
    const { grid, live } = this.#sequencer.trackGrid(engine)
    if (!live) return
    const slot = this.#sequencer.current
    const chord = this.#chord
    // A chord keeps its first note's step and nudge, whatever the grid does after it.
    const snap =
      chord &&
      chord.engine === engine &&
      chord.slot === slot &&
      recordJoinsChord(chord.firstMs, nowMs)
        ? chord.snap
        : recordSnap(this.#clock.beatAt(nowMs), grid)
    // A beat that is not a number has no step: nothing is written.
    if (!snap) return
    if (!(chord && chord.snap === snap)) this.#chord = { engine, slot, firstMs: nowMs, snap }
    const track = this.#sequencer.patternAt(slot).tracks[engine]
    const velocityWhole = Math.min(127, Math.max(1, Math.round(velocity)))
    const added: StepNote[] = notes.map((note) => ({
      note,
      velocity: velocityWhole,
      gate: RECORD_GATE_DEFAULT,
    }))
    const result = recordOverdub(stepAt(track, snap.index), added, snap.nudge)
    if (result.added.length === 0) return
    this.#write(slot, engine, withStep(track, snap.index, result.step))
    if (soundsNow) this.#sequencer.markHeard(engine, snap.n, result.added)
    const onBeat = this.#clock.beatAt(nowMs)
    for (const note of result.added) {
      open.written.push({
        slot,
        engine,
        index: snap.index,
        note,
        velocity: velocityWhole,
        onBeat,
        stepBeats: grid.stepBeats,
        length: grid.length,
      })
    }
  }

  /** A key was let go: the gate of each note it wrote is how long it was held, if the step still holds it as written. */
  #setGate(written: Written): void {
    if (!this.#clock.running) return
    const track = this.#sequencer.patternAt(written.slot).tracks[written.engine]
    const step = stepAt(track, written.index)
    const at = step.notes.findIndex(
      (held) =>
        held.note === written.note &&
        held.velocity === written.velocity &&
        held.gate === RECORD_GATE_DEFAULT,
    )
    if (at < 0) return
    const heldBeats = this.#clock.beatAt(this.#clock.now()) - written.onBeat
    const gate = recordGate(heldBeats, written)
    if (gate === RECORD_GATE_DEFAULT) return
    const notes = step.notes.map((held, k) => (k === at ? { ...held, gate } : held))
    this.#write(written.slot, written.engine, withStep(track, written.index, { ...step, notes }))
  }

  /** Replace `engine`'s track in the bank's slot, checked whole. */
  #write(slot: number, engine: EngineId, track: Track): void {
    const pattern = this.#sequencer.patternAt(slot)
    this.#sequencer.setPatternAt(slot, {
      ...pattern,
      tracks: { ...pattern.tracks, [engine]: track },
    })
  }

  /**
   * Keep (74.6): the last eight bars of live notes go on the live pattern, each
   * on the track of the engine it was played on: quantised to that track's
   * division with the nudge kept, laid over the track's loop (the position
   * modulo its length), added to what the steps hold. Then the buffer is empty.
   *
   * A time is turned into a beat on the clock's grid now, so a note keeps its
   * place against the beat as it is when Keep is pressed (a re-anchor since,
   * play pressed after noodling, moves it with the grid). A clock that is not
   * running has no grid to read: the first buffered note is beat 0. A track
   * that plays is laid out from its own place; any other from the clock's
   * beat 0, where a stopped pattern starts (`Sequencer.trackGrid`).
   */
  keep(): KeepResult {
    const nowMs = this.#clock.now()
    this.#buffer.prune(nowMs - keepSpanMs(this.#clock.bpm))
    const notes = this.#buffer.notes
    if (notes.length === 0) return { written: 0, dropped: 0, engines: [] }
    const mpb = 60_000 / this.#clock.bpm
    const clock = this.#clock
    const firstMs = Math.min(...notes.map((kept) => kept.onMs))
    const toBeat = clock.running
      ? (ms: number) => clock.beatAt(ms)
      : (ms: number) => (ms - firstMs) / mpb
    const slot = this.#sequencer.current
    let pattern = this.#sequencer.patternAt(slot)
    let written = 0
    let dropped = 0
    const engines: EngineId[] = []
    for (const engine of ENGINE_IDS) {
      const own = notes.filter((kept) => kept.engine === engine)
      if (own.length === 0) continue
      const { grid } = this.#sequencer.trackGrid(engine)
      const placed = keepPlace(pattern.tracks[engine], own, grid, toBeat, nowMs)
      dropped += placed.dropped
      if (placed.written === 0) continue
      written += placed.written
      engines.push(engine)
      pattern = { ...pattern, tracks: { ...pattern.tracks, [engine]: placed.track } }
    }
    // Checked whole before anything changes: a refusal leaves the pattern and the buffer as they were.
    if (engines.length > 0) this.#sequencer.setPatternAt(slot, pattern)
    this.#buffer.clear()
    return { written, dropped, engines }
  }
}

function openId(source: string, key: number): string {
  return `${source}\u0000${key}`
}
