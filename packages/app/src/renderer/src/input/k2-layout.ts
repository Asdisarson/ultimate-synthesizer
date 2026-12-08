/**
 * The Xone:K2 layout, pure: what each control does to the instrument and what
 * each LED shows. The window's own, beside Web MIDI: it turns a K2 event into
 * the requests the window already sends (`mix`, `mod`, `seq`, the active
 * engine, the tempo, the volume), and draws the LEDs from what main reports.
 * It keeps no mix of its own.
 *
 * The four columns are four strips, a page of the engines (`K2_PAGES` pages of
 * four in rail order; the last page's spare column is the master):
 *
 *   top encoder     pan (its push: centre); its LED shows the page
 *   pots, rows 1-2  the eight macros, whatever the page
 *   pots, row 3     the strip's reverb send
 *   buttons         make the engine active (green) · solo (amber) · mute (red)
 *   fader           the strip's level; the master column's is the volume
 *   matrix          the sixteen patterns: playing green, queued amber, with
 *                   steps red; with Shift held, the tracks' mutes (muted red)
 *   Layer           Play / Stop (green; amber for the count-in)
 *   left encoder    the page (its push: page one)
 *   right encoder   the tempo, one BPM a click (its push: tap tempo)
 *
 * A pot or fader takes its knob over the way a learned controller does: once
 * it reaches or crosses the knob's value, and again after another hand moved
 * it (or the page changed under it). An encoder moves its value from where it
 * is.
 */
import {
  BPM_MAX,
  BPM_MIN,
  ENGINE_IDS,
  type EngineId,
  MACRO_COUNT,
  STRIP_MOD_RANGES,
  type Strips,
} from '@usyn/sc-core/engines'
import type { SeqParams } from '@usyn/sc-core/protocol'
import { LEVEL_FADER, snapFader } from '../lib/fader-input.js'
import type { MixEdit } from '../state/mix-editor.js'
import {
  muteRequest,
  PLAY_REQUEST,
  playState,
  type SeqView,
  STOP_REQUEST,
  slotRequest,
} from '../surface/seq-view.js'
import {
  K2_COLUMNS,
  type K2Colour,
  type K2Event,
  type K2Led,
  type K2Movable,
  type K2Switch,
  type K2Turnable,
  ledOf,
} from './xone-k2.js'

/** What the layout reads of the instrument, as main last reported it. */
export interface K2View {
  /** The strips; null while there is no rack (SC has never been up). */
  readonly strips: Strips | null
  /** The eight macro knobs, 0-1; null with the strips. */
  readonly macros: readonly number[] | null
  readonly activeEngine: EngineId
  readonly masterVolumeDb: number
  readonly seq: SeqView
  /** The clock's tempo, and whether it is the internal clock's to set; null before the snapshot. */
  readonly clock: { readonly bpm: number; readonly internal: boolean } | null
}

/** What a K2 event asks of the window. */
export type K2Action =
  /** A knob of the mix or a macro, through the mix editor. */
  | { readonly type: 'edit'; readonly edit: MixEdit; readonly value: number }
  | {
      readonly type: 'strip'
      readonly engine: EngineId
      readonly change: { readonly mute?: boolean; readonly solo?: boolean }
    }
  | { readonly type: 'select'; readonly engine: EngineId }
  | { readonly type: 'volume'; readonly db: number }
  | { readonly type: 'seq'; readonly params: SeqParams }
  | { readonly type: 'tempo'; readonly bpm: number }
  | { readonly type: 'tap' }

/** A column's strip: an engine, the master, or nothing. */
export type K2Strip = EngineId | 'master' | null

export const K2_PAGES = Math.ceil((ENGINE_IDS.length + 1) / K2_COLUMNS)

/** The strip under `column` on `page`. */
export function stripAt(page: number, column: number): K2Strip {
  const index = page * K2_COLUMNS + column
  if (index < ENGINE_IDS.length) return ENGINE_IDS[index] ?? null
  return index === ENGINE_IDS.length ? 'master' : null
}

/** The four strips of `page`, for the mixer to mark. */
export function pageStrips(page: number): readonly K2Strip[] {
  return Array.from({ length: K2_COLUMNS }, (_, column) => stripAt(page, column))
}

/** How far a click of a top encoder moves the pan (-1…1): forty clicks across. */
export const PAN_STEP = 0.05
const [PAN_MIN, PAN_MAX] = STRIP_MOD_RANGES.pan

/** A number the layout moves: where it is read and how it is written. */
interface Knob {
  /** Stable across pages only for what does not page (the macros). */
  readonly key: string
  readonly min: number
  readonly max: number
  readonly current: number
  readonly write: (value: number) => K2Action
  /** Round a value onto the knob's grid. */
  readonly snap?: (value: number) => number
}

/** How many of its own writes a control remembers: main's echo of each may still be on its way. */
const ECHOES = 32
const EPSILON = 1e-9

/** A control against its knob: whether it has it, and what it wrote that main may yet report. */
interface Hold {
  caught: boolean
  /** The control's last position, as a knob value. */
  last: number | null
  /** The values main may report while the knob is still this control's. */
  echoes: number[]
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < EPSILON

export class K2Layout {
  #page = 0
  #shift = false
  readonly #holds = new Map<string, Hold>()

  get page(): number {
    return this.#page
  }

  get shift(): boolean {
    return this.#shift
  }

  /** Forget what is held (the K2 went away): no Shift, no knob taken over. The page stays. */
  reset(): void {
    this.#shift = false
    this.#holds.clear()
  }

  /** One event against the instrument as it is: what to ask for. The page and Shift change here. */
  handle(event: K2Event, view: K2View): K2Action[] {
    switch (event.type) {
      case 'move':
        return this.#move(event.control, event.value, view)
      case 'turn':
        return this.#turn(event.control, event.steps, view)
      case 'press':
        return this.#press(event.control, view)
      case 'release':
        if (event.control.kind === 'shift') this.#shift = false
        return []
    }
  }

  #strip(column: number): K2Strip {
    return stripAt(this.#page, column)
  }

  #knobOfStrip(
    engine: EngineId,
    control: 'levelDb' | 'pan' | 'sendReverb',
    view: K2View,
  ): Knob | null {
    const strip = view.strips?.[engine]
    if (!strip) return null
    const [min, max] = STRIP_MOD_RANGES[control]
    const edit: MixEdit = { kind: 'strip', engine, control }
    return {
      key: `strip:${engine}:${control}`,
      min,
      max,
      current: strip[control],
      write: (value) => ({ type: 'edit', edit, value }),
      ...(control === 'levelDb' ? { snap: (value: number) => snapFader(LEVEL_FADER, value) } : {}),
    }
  }

  #knobOf(control: K2Movable, view: K2View): Knob | null {
    if (control.kind === 'pot' && control.row < 2) {
      const index = control.row * K2_COLUMNS + control.column
      const current = view.macros?.[index]
      if (index >= MACRO_COUNT || current === undefined) return null
      const edit: MixEdit = { kind: 'macro', index }
      return {
        key: `macro:${index}`,
        min: 0,
        max: 1,
        current,
        write: (value) => ({ type: 'edit', edit, value }),
      }
    }
    const strip = this.#strip(control.column)
    if (strip === null) return null
    if (control.kind === 'pot') {
      return strip === 'master' ? null : this.#knobOfStrip(strip, 'sendReverb', view)
    }
    if (strip !== 'master') return this.#knobOfStrip(strip, 'levelDb', view)
    return {
      key: 'volume',
      min: LEVEL_FADER.min,
      max: LEVEL_FADER.max,
      current: view.masterVolumeDb,
      write: (db) => ({ type: 'volume', db }),
      snap: (value) => snapFader(LEVEL_FADER, value),
    }
  }

  #hold(key: string): Hold {
    let hold = this.#holds.get(key)
    if (!hold) {
      hold = { caught: false, last: null, echoes: [] }
      this.#holds.set(key, hold)
    }
    return hold
  }

  /** Whether main's `current` is still what this control made it. */
  #owns(hold: Hold, current: number): boolean {
    return hold.caught && hold.echoes.some((value) => near(value, current))
  }

  #wrote(hold: Hold, value: number): void {
    hold.echoes.push(value)
    if (hold.echoes.length > ECHOES) hold.echoes.shift()
  }

  /** A pot or fader at `raw` (0-127): pickup, as a learned controller's. */
  #move(control: K2Movable, raw: number, view: K2View): K2Action[] {
    const knob = this.#knobOf(control, view)
    if (!knob) return []
    const at = knob.min + (raw / 127) * (knob.max - knob.min)
    const incoming = knob.snap ? knob.snap(at) : at
    // The physical control, not the knob: a fader keeps its place when the page turns.
    const hold = this.#hold(
      `${control.kind}:${'row' in control ? control.row : 0}:${control.column}:${knob.key}`,
    )
    const reached =
      near(incoming, knob.current) ||
      (hold.last !== null && (hold.last - knob.current) * (incoming - knob.current) <= 0)
    const owns = this.#owns(hold, knob.current)
    hold.last = incoming
    if (!owns && !reached) {
      hold.caught = false
      hold.echoes = []
      return []
    }
    if (!owns) hold.echoes = [knob.current]
    hold.caught = true
    if (near(incoming, hold.echoes.at(-1) ?? Number.NaN)) return []
    this.#wrote(hold, incoming)
    return [knob.write(incoming)]
  }

  /** An encoder's value now: its own last write while main still echoes them, else main's. */
  #relative(key: string, current: number): { hold: Hold; from: number } {
    const hold = this.#hold(key)
    const owns = this.#owns(hold, current)
    if (!owns) hold.echoes = [current]
    hold.caught = true
    return { hold, from: hold.echoes.at(-1) ?? current }
  }

  #turn(control: K2Turnable, steps: number, view: K2View): K2Action[] {
    if (control.kind === 'scroll') {
      if (control.side === 'left') {
        this.#page = Math.min(K2_PAGES - 1, Math.max(0, this.#page + steps))
        return []
      }
      if (!view.clock?.internal) return []
      const { hold, from } = this.#relative('tempo', view.clock.bpm)
      const bpm = Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round(from) + steps))
      if (near(bpm, from)) return []
      this.#wrote(hold, bpm)
      return [{ type: 'tempo', bpm }]
    }
    const strip = this.#strip(control.column)
    if (strip === null || strip === 'master') return []
    const knob = this.#knobOfStrip(strip, 'pan', view)
    if (!knob) return []
    const { hold, from } = this.#relative(knob.key, knob.current)
    const pan = Math.min(
      PAN_MAX,
      Math.max(PAN_MIN, Math.round((from + steps * PAN_STEP) * 100) / 100),
    )
    if (near(pan, from)) return []
    this.#wrote(hold, pan)
    return [knob.write(pan)]
  }

  #press(control: K2Switch, view: K2View): K2Action[] {
    switch (control.kind) {
      case 'shift':
        this.#shift = true
        return []
      case 'layer':
        return [
          { type: 'seq', params: playState(view.seq) === 'stopped' ? PLAY_REQUEST : STOP_REQUEST },
        ]
      case 'scrollPush':
        if (control.side === 'right') return [{ type: 'tap' }]
        this.#page = 0
        return []
      case 'pad': {
        if (!this.#shift) return [{ type: 'seq', params: slotRequest(view.seq, control.index) }]
        const engine = ENGINE_IDS[control.index]
        return engine ? [{ type: 'seq', params: muteRequest(view.seq, engine) }] : []
      }
      case 'encoderPush': {
        const strip = this.#strip(control.column)
        if (strip === null || strip === 'master') return []
        const knob = this.#knobOfStrip(strip, 'pan', view)
        return knob && !near(knob.current, 0) ? [knob.write(0)] : []
      }
      case 'button': {
        const engine = this.#strip(control.column)
        if (engine === null || engine === 'master') return []
        if (control.row === 0) {
          return engine === view.activeEngine ? [] : [{ type: 'select', engine }]
        }
        const strip = view.strips?.[engine]
        if (!strip) return []
        return control.row === 1
          ? [{ type: 'strip', engine, change: { solo: !strip.solo } }]
          : [{ type: 'strip', engine, change: { mute: !strip.mute } }]
      }
    }
  }

  /** Every lit LED and its colour, for the instrument as it is. */
  leds(view: K2View): Map<K2Led, K2Colour> {
    const lit = new Map<K2Led, K2Colour>()
    const light = (control: K2Switch, colour: K2Colour | null) => {
      const led = ledOf(control)
      if (led !== null && colour) lit.set(led, colour)
    }
    for (let column = 0; column < K2_COLUMNS; column++) {
      light({ kind: 'encoderPush', column }, column === this.#page ? 'green' : null)
      const engine = this.#strip(column)
      if (engine === null || engine === 'master') continue
      light({ kind: 'button', row: 0, column }, engine === view.activeEngine ? 'green' : null)
      const strip = view.strips?.[engine]
      light({ kind: 'button', row: 1, column }, strip?.solo ? 'amber' : null)
      light({ kind: 'button', row: 2, column }, strip?.mute ? 'red' : null)
    }
    for (const [index, slot] of view.seq.slots.entries()) {
      if (this.#shift) continue
      const colour =
        index === view.seq.current
          ? 'green'
          : index === view.seq.queued
            ? 'amber'
            : slot.empty
              ? null
              : 'red'
      light({ kind: 'pad', index }, colour)
    }
    if (this.#shift) {
      for (const [index, engine] of ENGINE_IDS.entries()) {
        light({ kind: 'pad', index }, view.seq.mutes[engine] === true ? 'red' : 'green')
      }
      light({ kind: 'shift' }, 'amber')
    }
    const play = playState(view.seq)
    light({ kind: 'layer' }, play === 'playing' ? 'green' : play === 'counting' ? 'amber' : null)
    return lit
  }
}
