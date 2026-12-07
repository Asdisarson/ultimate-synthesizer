/**
 * The arp at run time (#56; decisions 47.1-47.10 on the clock of 46.4-46.6):
 * one arp over the union of the keys every source holds (typing, each MIDI
 * input, MCP `noteOn`), stepping the active engine on the clock. The step
 * generator itself is pure (`engines/perform/arp.ts`); this file owns the held
 * set, latch, and the timing.
 *
 * Timing (46.6): a step is scheduled only once its time is inside now +
 * LOOKAHEAD_MS, so at most one or two are in flight, and a tempo, division or
 * engine change takes effect at the next unscheduled step. A step's release
 * waits the same way, so a stop, latch-off or Panic can still release it
 * early. A tempo change keeps the grid's phase (the clock's beat runs on
 * unbroken) and never replays a grid step: the next step is the grid step
 * after the last one scheduled, on the new tempo — unless the new tempo puts
 * it at or before that one (a big speed-up), and then the first grid step
 * after it plays (#61). The first note after silence starts a step ARP_START_LEAD_MS ahead
 * and, on the internal clock, re-anchors beat 0 there (46.4); on MIDI clock it
 * quantises to the next step of Logic's grid. Every time is on the clock's
 * time base, which is the scheduler's (one time base, `Clock.now`).
 *
 * The held set (47.4-47.6): a key-up removes that key, pedal or not (the
 * pedal sustains each step's note-off instead, in the voice manager). With
 * latch, released keys stay; a new key replaces the set when no key is held,
 * and adds to it otherwise; latch off releases what is not held at once.
 * `releaseSource` lets go of a source's held keys like key-ups, so a latched
 * set survives blur, a hidden page and an unplug. `clear` (allNotesOff,
 * Panic, the renderer gone) empties it and stops.
 *
 * Voice modes (47.7): poly and mono start a voice per step that its gate
 * ends (mono sounds a chord step's top note); legato retunes one voice per
 * step — a new key at the step, the previous one let go at the same time —
 * and ignores the gate, the line ending where the next step would have
 * started once the set is empty. Each step note is a key of its own (a step
 * counter), so a release never reaches the next step's voice.
 *
 * The arp pattern (#135, 74.11; `engines/perform/arp-pattern.ts`): the row
 * cycles under the step count, so it restarts with the set and is not locked
 * to the bar. It only decides what sounds: the note index moves on at every
 * step, whatever its cell. A rest starts nothing (and ends a legato line). An
 * accent lifts the velocity of what its step starts. A tie starts nothing
 * either: what the step before it started sounds on through the tied step and
 * ends by that step's gate. A step's release is queued a lookahead before the
 * step ends, too early to extend later, so a step whose next cell is a tie
 * queues none: its keys wait in `#tied`, and each following step either ties
 * them on, or ends them — by its gate if it is the last tie of the run, at its
 * own time if it is no tie after all (the row was edited, the set emptied, the
 * arp is off, another engine is active, a latched set was replaced and the
 * row started over). A tie with nothing held for it on the engine it plays
 * (the first step, after a rest, after a switch) is a rest.
 */
import {
  type ArpNote,
  type ArpSettings,
  arpAccentVelocity,
  arpCellAt,
  arpStep,
  type Division,
  divisionBeats,
  msPerBeat,
  stepBeat,
  type VoiceMode,
} from '../engines/index.js'
import type { Clock, ClockStep, ClockTimers } from './clock.js'
import { LOOKAHEAD_MS } from './scheduler.js'

/**
 * How far ahead the first step after silence starts: the measured worst-phase
 * floor at which a bundle is never late (docs/research/osc-timetag-scheduling.md,
 * section 3). Steady-state steps are LOOKAHEAD_MS ahead.
 */
export const ARP_START_LEAD_MS = 25
/** How often the arp looks ahead while it runs: twice per lookahead window. */
export const ARP_TICK_MS = LOOKAHEAD_MS / 2

/** What the arp plays through (the rack): the active engine, its settings, and step voices. */
export interface ArpPlayer {
  /** The engine the next step plays on: the active one (47.6). */
  engine(): string
  settings(engine: string): ArpSettings
  voiceMode(engine: string): VoiceMode
  /** Start step note `key` (unique per step note) on `engine` at `atMs`. */
  stepOn(engine: string, key: number, note: number, velocity: number, atMs: number): void
  /** End step note `key` at `atMs` (sustained if a pedal is down). */
  stepOff(engine: string, key: number, atMs: number): void
  /** End every step voice now — a pending one at its start — pedal or not. */
  releaseSteps(): void
  /**
   * Whether the first note after silence may put the internal clock's beat 0
   * at its step (46.4). Default: always. False while the sequencer's transport
   * plays (#127): the arp then joins the grid at its next step, as on MIDI clock.
   */
  mayAnchor?(): boolean
}

export interface ArpeggiatorOptions {
  readonly clock: Clock
  readonly player: ArpPlayer
  readonly timers?: ClockTimers
  /** `random` mode's draws (tests); default Math.random. */
  readonly random?: () => number
  /** A step or release that could not be scheduled (the scheduler refused it): the arp steps on. Default: stderr. */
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

interface Held {
  readonly source: string
  readonly key: number
  readonly notes: readonly ArpNote[]
}

interface PendingOff {
  readonly engine: string
  readonly key: number
  readonly at: number
}

/** Step notes a tie holds on: started, and given no release yet. */
interface Tied {
  readonly engine: string
  readonly keys: readonly number[]
  /** The step count that may tie them on: the one right after the step that started or last held them. */
  readonly next: number
}

/** The grid step last scheduled: which one, on which grid. */
interface LastStep {
  readonly index: number
  readonly division: Division
  readonly swing: number
}

const heldKey = (source: string, key: number) => `${key}|${source}`

export class Arpeggiator {
  readonly #clock: Clock
  readonly #player: ArpPlayer
  readonly #timers: ClockTimers
  readonly #random: () => number
  readonly #onError: (err: unknown) => void
  /** The set, in press order (a re-press moves a key to the end). */
  readonly #set = new Map<string, Held>()
  /** The keys physically held now. */
  readonly #down = new Set<string>()
  /** Stepping: from the first key after silence until a due step finds the set empty. */
  #running = false
  /** The first step after silence, while it waits to be scheduled. */
  #firstAt: number | null = null
  /** The last step scheduled (null after silence or a pause): where the next one is looked for. */
  #lastStepAt: number | null = null
  /** Which grid step that was (null with it, or for the anchored first step before it plays). */
  #lastStep: LastStep | null = null
  /** Steps played since the set was started or replaced: the generator's index. */
  #position = 0
  #keySeq = 0
  /** Step releases not sent yet, in time order. */
  #offs: PendingOff[] = []
  /** Legato: the step key sounding now. */
  #legato: { readonly engine: string; readonly key: number } | null = null
  /** What the last step started and the next cell ties on (the arp pattern); never set in legato. */
  #tied: Tied | null = null
  #timer: unknown = null
  #disposed = false
  readonly #unsubscribe: () => void

  constructor(opts: ArpeggiatorOptions) {
    this.#clock = opts.clock
    this.#player = opts.player
    this.#timers = opts.timers ?? NODE_TIMERS
    this.#random = opts.random ?? Math.random
    this.#onError =
      opts.onError ??
      ((err) =>
        console.error(`[usyn] an arp step or release could not be scheduled: ${errorText(err)}`))
    this.#unsubscribe = this.#clock.onChange((state) => {
      if (!state.running) this.#pause()
      this.#pump()
    })
  }

  /** Whether any key is in the set (held or latched). */
  get holding(): boolean {
    return this.#set.size > 0
  }

  /** `source` pressed `key`, which the earlier stages turned into `notes` (each with its velocity). */
  keyDown(source: string, key: number, notes: readonly ArpNote[]): void {
    if (this.#disposed) return
    const id = heldKey(source, key)
    if (this.#latch() && this.#down.size === 0 && this.#set.size > 0) {
      // Latched, nothing held: a new key replaces the set (47.4).
      this.#set.clear()
      this.#position = 0
    }
    this.#down.add(id)
    this.#set.delete(id)
    this.#set.set(id, { source, key, notes })
    if (!this.#running) this.#start()
    this.#pump()
  }

  /** `source` let go of `key` (pedal or not): out of the set unless latched. */
  keyUp(source: string, key: number): void {
    const id = heldKey(source, key)
    if (!this.#down.delete(id)) return
    if (!this.#latch()) this.#set.delete(id)
  }

  /** Every key `source` holds is let go (blur, hidden page, unplug): latched ones stay. */
  releaseSource(source: string): void {
    for (const held of [...this.#set.values()]) {
      if (held.source === source) this.keyUp(source, held.key)
    }
  }

  /**
   * The active engine's settings changed: with latch off, only the keys held
   * stay — and if none is, the arp stops and its steps are released now (47.4).
   */
  refresh(): void {
    if (this.#pruneUnheld() && this.#running) this.#halt(true)
  }

  /**
   * Another engine is active (47.6): the arp plays it from the next step. If
   * its latch is off, only the keys held stay; with none, the old engine's
   * sounding step still ends by its gate (a legato line where the next step
   * would have started), and the next due step finds the set empty and stops
   * the arp (#62).
   */
  engineSwitched(): void {
    this.#pruneUnheld()
  }

  /**
   * Empty the set — held and latched keys — and stop. With `release` (the
   * default) every step voice is released now; without, nothing is sent
   * (CmdPeriod has freed every node already).
   */
  clear(opts: { readonly release?: boolean } = {}): void {
    this.#set.clear()
    this.#down.clear()
    if (this.#running || this.#offs.length > 0 || this.#legato) this.#halt(opts.release !== false)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#set.clear()
    this.#down.clear()
    this.#offs = []
    this.#dropTie()
    this.#running = false
    this.#clearTimer()
  }

  #latch(): boolean {
    return this.#player.settings(this.#player.engine()).latch
  }

  /** Latch off: drop the keys no one holds. Returns whether that left the set empty. */
  #pruneUnheld(): boolean {
    if (this.#latch()) return false
    for (const id of [...this.#set.keys()]) if (!this.#down.has(id)) this.#set.delete(id)
    return this.#set.size === 0
  }

  /** The first key after silence (46.4). */
  #start(): void {
    this.#running = true
    this.#position = 0
    this.#lastStepAt = null
    this.#lastStep = null
    this.#firstAt = null
    const mayAnchor = this.#player.mayAnchor?.() ?? true
    if (this.#clock.source === 'internal' && this.#clock.running && mayAnchor) {
      const at = this.#clock.now() + ARP_START_LEAD_MS
      // First: the anchor's change event pumps, and must find this step.
      this.#firstAt = at
      this.#clock.anchor(at)
    }
  }

  /** Stop at once: nothing more is scheduled; with `release`, the step voices end now. */
  #halt(release: boolean): void {
    this.#running = false
    this.#firstAt = null
    this.#lastStepAt = null
    this.#lastStep = null
    this.#offs = []
    this.#legato = null
    this.#dropTie()
    this.#clearTimer()
    if (release) this.#releaseSteps()
  }

  /** MIDI Stop (46.2): the sounding step is released; the set waits for Start. */
  #pause(): void {
    if (!this.#running) return
    this.#offs = []
    this.#legato = null
    this.#dropTie()
    this.#lastStepAt = null
    this.#lastStep = null
    this.#firstAt = null
    this.#releaseSteps()
  }

  /**
   * End every step voice now. A release the scheduler refuses is reported,
   * never thrown (#62): #pause runs from the clock's change listener and
   * #halt from timers and key handlers, where a throw would be uncaught.
   */
  #releaseSteps(): void {
    try {
      this.#player.releaseSteps()
    } catch (err) {
      this.#onError(err)
    }
  }

  /** Schedule every release and step that falls inside the lookahead, then look again a tick on. */
  #pump(): void {
    if (this.#disposed) return
    const now = this.#clock.now()
    const horizon = now + LOOKAHEAD_MS
    try {
      for (;;) {
        this.#sendOffs(horizon)
        if (!this.#running) break
        const step = this.#nextStep(now)
        if (step === null || step.timeMs > horizon) break
        // A step must move on from the last one: should the clock ever hand
        // back a time already played, stop here rather than play it forever.
        if (this.#lastStepAt !== null && step.timeMs <= this.#lastStepAt) break
        this.#play(step)
      }
      this.#sendOffs(horizon)
    } finally {
      // Whatever went wrong above, the arp keeps looking ahead while it runs.
      this.#arm()
    }
  }

  #sendOffs(horizon: number): void {
    while (this.#offs.length > 0 && (this.#offs[0] as PendingOff).at <= horizon) {
      const off = this.#offs.shift() as PendingOff
      this.#stepOff(off.engine, off.key, off.at)
    }
  }

  /** The next step, or null while the clock is not running. */
  #nextStep(now: number): ClockStep | null {
    // The anchored first step after silence is beat 0, step 0 (46.4).
    if (this.#firstAt !== null) return { index: 0, beat: 0, timeMs: this.#firstAt }
    if (!this.#clock.running) return null
    const { division, swing } = this.#player.settings(this.#player.engine())
    // After a pause or on MIDI clock's first step: the next step after now.
    // Running: the one after the last, unless the loop fell behind by more
    // than the lookahead (a stalled event loop) — those steps are skipped.
    const after = this.#lastStepAt === null ? now : Math.max(this.#lastStepAt, now - LOOKAHEAD_MS)
    return this.#stepAfter(after, division, swing)
  }

  /**
   * The first step of `division` after `afterMs`, but never the grid step last
   * scheduled again: after a slow-down that step's beat falls later on the new
   * tempo line than the time it was played at, and the clock would hand it back.
   */
  #stepAfter(afterMs: number, division: Division, swing: number): ClockStep | null {
    const step = this.#clock.nextStep(division, swing, afterMs)
    const last = this.#lastStep
    if (
      step === null ||
      last === null ||
      last.division !== division ||
      last.swing !== swing ||
      step.index > last.index
    ) {
      return step
    }
    const index = last.index + 1
    const beat = stepBeat(index, division, swing)
    return { index, beat, timeMs: this.#clock.timeAt(beat) }
  }

  #play(gridStep: ClockStep): void {
    const at = gridStep.timeMs
    this.#firstAt = null
    this.#lastStepAt = at
    const engine = this.#player.engine()
    const settings = this.#player.settings(engine)
    this.#lastStep = { index: gridStep.index, division: settings.division, swing: settings.swing }
    const held = [...this.#set.values()].flatMap((entry) => entry.notes)
    if (held.length === 0) {
      // The set is empty at a step: the arp stops; a legato line or a tied note ends here.
      this.#endLegato(at)
      this.#endTie(at)
      this.#running = false
      return
    }
    if (!settings.on) {
      // This engine's arp is off: a rest; the set waits for one whose arp is on.
      this.#endLegato(at)
      this.#endTie(at)
      return
    }
    const mode = this.#player.voiceMode(engine)
    // The note index moves on at every step, whatever its cell (the arp pattern).
    const index = this.#position++
    const step = arpStep(held, settings.mode, settings.octaves, index, this.#random)
    const cell = arpCellAt(settings.pattern, index)
    const tiesOn = arpCellAt(settings.pattern, index + 1).kind === 'tie'
    const next = this.#stepAfter(at, settings.division, settings.swing)?.timeMs
    const length = next ?? at + divisionBeats(settings.division) * msPerBeat(this.#clock.bpm)
    const offAt = at + settings.gate * (length - at)
    if (cell.kind === 'tie') {
      this.#tieStep(engine, index, at, offAt, tiesOn)
      return
    }
    this.#endTie(at)
    if (cell.kind === 'rest') {
      this.#endLegato(at)
      return
    }
    const notes = mode === 'poly' ? step : step.slice(-1)
    if (mode !== 'legato') this.#endLegato(at)
    const tied: number[] = []
    for (const { note, velocity } of notes) {
      const key = ++this.#keySeq
      const stepVelocity = cell.accent ? arpAccentVelocity(velocity) : velocity
      try {
        this.#player.stepOn(engine, key, note, stepVelocity, at)
      } catch (err) {
        this.#onError(err)
        continue
      }
      if (mode === 'legato') {
        this.#endLegato(at)
        this.#legato = { engine, key }
      } else if (tiesOn) {
        tied.push(key)
      } else {
        this.#offs.push({ engine, key, at: offAt })
      }
    }
    if (tied.length > 0) this.#tied = { engine, keys: tied, next: index + 1 }
    this.#offs.sort((a, b) => a.at - b.at)
  }

  /**
   * A tied step on `engine`, step count `index`: nothing starts. What the
   * step before it started there sounds on, and ends by this step's gate
   * (`offAt`) unless the next cell ties it on again. A legato line holds
   * itself; one on another engine, like a tied note there, ends here: a tie
   * extends only what its own engine sounds. So does a note the count has
   * left behind (a latched set replaced restarts the row at its first cell).
   */
  #tieStep(engine: string, index: number, at: number, offAt: number, tiesOn: boolean): void {
    if (this.#legato && this.#legato.engine !== engine) this.#endLegato(at)
    const tied = this.#tied
    if (!tied) return
    if (tied.engine !== engine || tied.next !== index) {
      this.#endTie(at)
      return
    }
    if (tiesOn) {
      this.#tied = { ...tied, next: index + 1 }
      return
    }
    this.#tied = null
    for (const key of tied.keys) this.#offs.push({ engine, key, at: offAt })
    this.#offs.sort((a, b) => a.at - b.at)
  }

  /** End what a tie holds on at `at`: the step there is no tie, or the arp plays nothing at it. */
  #endTie(at: number): void {
    const tied = this.#tied
    if (!tied) return
    this.#tied = null
    for (const key of tied.keys) this.#stepOff(tied.engine, key, at)
  }

  /** Forget what a tie holds on, sending nothing: `releaseSteps` ends it, or CmdPeriod freed it. */
  #dropTie(): void {
    this.#tied = null
  }

  #endLegato(at: number): void {
    const legato = this.#legato
    if (!legato) return
    this.#legato = null
    this.#stepOff(legato.engine, legato.key, at)
  }

  /**
   * A release the scheduler refused (queue full, an oversized packet) is
   * reported like a refused step, never thrown: #pump runs from the timer and
   * the clock listener, where a throw would be uncaught in main.
   */
  #stepOff(engine: string, key: number, at: number): void {
    try {
      this.#player.stepOff(engine, key, at)
    } catch (err) {
      this.#onError(err)
    }
  }

  /**
   * Look again a tick on — only while there is something to look for: a
   * release pending, or steps to schedule. While the clock is not running (a
   * MIDI clock before Start, or after Stop) nothing steps, so nothing wakes up;
   * the clock's change listener pumps when it starts.
   */
  #arm(): void {
    this.#clearTimer()
    if (this.#disposed) return
    const stepping = this.#running && (this.#clock.running || this.#firstAt !== null)
    if (!stepping && this.#offs.length === 0) return
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = null
      this.#pump()
    }, ARP_TICK_MS)
  }

  #clearTimer(): void {
    if (this.#timer !== null) this.#timers.clearTimeout(this.#timer)
    this.#timer = null
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
