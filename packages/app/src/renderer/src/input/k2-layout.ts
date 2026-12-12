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
 * That is the Mixer mode. A K2 starts in Engine (`K2_START_MODE`); Shift + Layer
 * steps through the three modes (the Shift
 * LED shows which: green, amber, red); the faders, Layer, the right encoder and
 * Shift + matrix are the same in all three:
 *
 *   Mixer    as above; with Shift held, pot row 3 is the delay send and the top
 *            encoder the drive send. The master column's buttons are the
 *            metronome, record and Keep, its encoder the metronome's level.
 *   Engine   the top encoders and the pots are sixteen of the active engine's
 *            params in panel order (encoders first); the left encoder turns
 *            the param page, an encoder's push sets its param to the default.
 *   Perform  the matrix plays: the Drum's kit or the Sampler's slices, else
 *            scale notes (lower rows) and chord pads (upper rows). Encoders:
 *            transpose, arp division, arp mode, chord shape. Pots, row 1:
 *            glide, arp gate, arp swing, the pads' velocity; rows 2-3: the
 *            macros. Buttons: arp, latch, Hold, metronome · record, Keep,
 *            voice mode, scale lock · the arp's octaves. The left encoder is the octave.
 *
 * A pot or fader takes its knob over the way a learned controller does: once
 * it reaches or crosses the knob's value, and again after another hand moved
 * it (or the page changed under it). An encoder moves its value from where it
 * is.
 */
import {
  ARP_GATE_MAX,
  ARP_GATE_MIN,
  ARP_MODES,
  ARP_OCTAVES_MAX,
  type ArpSettings,
  BPM_MAX,
  BPM_MIN,
  CHORD_SHAPES,
  DIVISIONS,
  ENGINE_IDS,
  type EngineId,
  fromNorm,
  GLIDE_MAX_SECONDS,
  getEngine,
  MACRO_COUNT,
  METRONOME_LEVEL_MAX_DB,
  METRONOME_LEVEL_MIN_DB,
  type ParamDef,
  type PerformanceBlock,
  padDegreeNote,
  padScale,
  quantize,
  type Scale,
  SLICE_BASE_NOTE,
  SLICE_ENGINE,
  STRIP_MOD_RANGES,
  type Strips,
  SWING_MAX,
  SWING_MIN,
  TRANSPOSE_MAX,
  toNorm,
  VOICE_MODES,
} from '@usyn/sc-core/engines'
import type { SeqParams } from '@usyn/sc-core/protocol'
import { QWERTY_OCTAVE_MAX, QWERTY_OCTAVE_MIN } from '../../../shared/ipc-contract.js'
import { LEVEL_FADER, snapFader } from '../lib/fader-input.js'
import { K2_GRID_SLOTS, k2GridPage, k2GridPages, k2GridSlot } from '../lib/panel-layout.js'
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
  readonly seq: SeqView & {
    readonly recordArmed?: boolean
    readonly metronome?: { readonly on: boolean; readonly level: number }
    /** The notes in Keep's rolling buffer. */
    readonly kept?: number
  }
  /** The clock's tempo, and whether it is the internal clock's to set; null before the snapshot. */
  readonly clock: { readonly bpm: number; readonly internal: boolean } | null
  /** The active engine's params as the window shows them; null while there is no rack. */
  readonly params: Readonly<Record<string, number>> | null
  /** The active engine's performance block and the global transpose. */
  readonly perform: { readonly performance: PerformanceBlock; readonly transpose: number }
  readonly hold: boolean
  /** The typing octave (C4 = 60 is octave 4): the pads' too. */
  readonly octave: number
  /** How many slices the Sampler has (0: it is no kit). */
  readonly slices: number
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
  /** One of an engine's params, through the param editor. */
  | {
      readonly type: 'param'
      readonly engine: EngineId
      readonly id: string
      readonly value: number
    }
  | { readonly type: 'perform'; readonly patch: Partial<Omit<PerformanceBlock, 'arp'>> }
  | { readonly type: 'transpose'; readonly semitones: number }
  | { readonly type: 'arp'; readonly patch: Partial<ArpSettings> }
  | { readonly type: 'hold' }
  | { readonly type: 'octave'; readonly octave: number }
  /** A pad's note, as the K2's own source. */
  | {
      readonly type: 'note'
      readonly on: boolean
      readonly note: number
      readonly velocity: number
    }
  /** A chord pad by degree, resolved in the rack. */
  | {
      readonly type: 'pad'
      readonly on: boolean
      readonly degree: number
      readonly octave: number
      readonly velocity: number
    }
  /** End every note the K2's pads hold (the mode changed or the K2 went away). */
  | { readonly type: 'releaseNotes' }

/** The strip controls a K2 control holds: the names of the mixer's own edits (`MixEdit` `strip`). */
export type K2StripControl = 'levelDb' | 'pan' | 'sendReverb' | 'sendDelay' | 'sendDrive'

/**
 * The on-screen control a K2 control holds: what the window lights while it is
 * turned. Shaped like the mixer's own edits, so a component can name itself with
 * `k2TargetKey` or `editKey` (the same string) and compare it.
 */
export type K2Target =
  | { readonly kind: 'param'; readonly engine: EngineId; readonly id: string }
  | { readonly kind: 'strip'; readonly engine: EngineId; readonly control: K2StripControl }
  | { readonly kind: 'macro'; readonly index: number }
  /** The master volume (the header's fader). */
  | { readonly kind: 'volume' }

/** A K2 control just moved: the control it holds, and whether the move is still waiting for pickup. */
export interface K2Touch {
  readonly target: K2Target
  /** A pot or fader that has not yet reached or crossed the knob's value: the move changed nothing. */
  readonly waiting: boolean
}

/**
 * A target's name: `param:<engine>:<id>`, `strip:<engine>:<control>`,
 * `macro:<index>` or `volume`. The same as `editKey` for the mixer's strip and
 * macro edits.
 */
export function k2TargetKey(target: K2Target): string {
  switch (target.kind) {
    case 'param':
      return `param:${target.engine}:${target.id}`
    case 'strip':
      return `strip:${target.engine}:${target.control}`
    case 'macro':
      return `macro:${target.index}`
    case 'volume':
      return 'volume'
  }
}

/** The source of the notes the K2's pads play: its own, so no other input's pedal or Hold keeps them. */
export const K2_SOURCE = 'k2'

export const K2_MODES = ['mixer', 'engine', 'perform'] as const
export type K2Mode = (typeof K2_MODES)[number]

/** The params an Engine-mode page holds: the four encoders, then the twelve pots. */
export const K2_PARAM_SLOTS = K2_GRID_SLOTS

/** The Drum's lowest pad (C2), and the engine whose kit the pads play. */
const DRUM_PAD_BASE = 36
const DRUM_ENGINE: EngineId = 'drum'
const DEFAULT_PAD_VELOCITY = 100
/** How far a click of an encoder moves a continuous param: a hundred clicks across. */
const PARAM_STEP = 0.01
const [SEND_MIN, SEND_MAX] = STRIP_MOD_RANGES.sendDrive

const isChromatic = (scale: Scale): boolean => 'name' in scale && scale.name === 'chromatic'

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

/** A matrix pad counted from the bottom left, the way pads are played. */
const fromBottom = (index: number): number =>
  (3 - Math.floor(index / K2_COLUMNS)) * K2_COLUMNS + (index % K2_COLUMNS)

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
  /** The on-screen control it is; none where the layout's knob has no control of its own to light. */
  readonly target?: K2Target
  readonly min: number
  readonly max: number
  readonly current: number
  readonly write: (value: number) => K2Action
  /** Round a value onto the knob's grid. */
  readonly snap?: (value: number) => number
  /** The value at a pot's position, 0-1, where the knob's travel is not a straight line. */
  readonly at?: (position: number) => number
}

/** How many of its own writes a control remembers: main's echo of each may still be on its way. */
const ECHOES = 32
/** How long after a write main's echo of it may still arrive: a value counts as the control's for this long only. */
export const K2_ECHO_TTL_MS = 1000
const EPSILON = 1e-9

/** A value the control wrote (or found at pickup), and when. */
interface Echo {
  readonly value: number
  /** The `now` of the event that wrote it, in the caller's milliseconds. */
  readonly at: number
}

/** A control against its knob: whether it has it, and what it wrote that main may yet report. */
interface Hold {
  caught: boolean
  /** The control's last position, as a knob value. */
  last: number | null
  /** The values main may report while the knob is still this control's, each for `K2_ECHO_TTL_MS` after its write. */
  echoes: Echo[]
  /** The knob a pot or fader was last against: another one starts from nothing. */
  knob?: string
}

/** A pot's or fader's own name: the hold it keeps, whatever knob it is over. */
const holdKey = (control: K2Movable): string =>
  `${control.kind}:${'row' in control ? control.row : 0}:${control.column}`

const near = (a: number, b: number): boolean => Math.abs(a - b) < EPSILON

/** The mode a K2 starts in: its pots and encoders on the active engine's own params. */
export const K2_START_MODE: K2Mode = 'engine'

export class K2Layout {
  #page = 0
  #shift = false
  #mode: K2Mode
  #paramPage = 0
  #velocity = DEFAULT_PAD_VELOCITY
  /** The scale Perform mode's scale lock button last switched off. */
  #scale: Scale | null = null
  readonly #holds = new Map<string, Hold>()
  /** The time of the event being handled, set by `handle`: the layout reads no clock of its own. */
  #now = 0
  /** What ends each pad held down, by its index. */
  readonly #pads = new Map<number, K2Action>()

  /** `mode`: the mode it starts in. */
  constructor(mode: K2Mode = K2_START_MODE) {
    this.#mode = mode
  }

  get page(): number {
    return this.#page
  }

  get mode(): K2Mode {
    return this.#mode
  }

  /** The active engine's params the encoders and pots hold in Engine mode, in slot order; none in another mode. */
  heldParams(view: K2View): readonly ParamDef[] {
    if (this.#mode !== 'engine') return []
    // The K2 grid view draws the same pages (lib/panel-layout.ts), so a knob is where its K2 control is.
    return k2GridPage(getEngine(view.activeEngine), this.paramPages(view).page).params
  }

  /** The param page shown, 0-based, and how many the active engine has. */
  paramPages(view: K2View): { readonly page: number; readonly pages: number } {
    const pages = k2GridPages(getEngine(view.activeEngine)).length
    return { page: clamp(this.#paramPage, 0, pages - 1), pages }
  }

  get shift(): boolean {
    return this.#shift
  }

  /**
   * Forget what is held (the K2 went away): no Shift, no knob taken over. The
   * page and the mode stay. What it returns ends the notes its pads held.
   */
  reset(): K2Action[] {
    this.#shift = false
    this.#holds.clear()
    return this.#releasePads()
  }

  #releasePads(): K2Action[] {
    if (this.#pads.size === 0) return []
    this.#pads.clear()
    return [{ type: 'releaseNotes' }]
  }

  /**
   * One event against the instrument as it is: what to ask for. The page and
   * Shift change here. `now` is the event's time in milliseconds on any one
   * clock (the page's `performance.now()`): what the control wrote counts as
   * still its own, while main's echo may be on its way, for `K2_ECHO_TTL_MS`
   * after the write and no longer.
   */
  handle(event: K2Event, view: K2View, now = 0): K2Action[] {
    this.#now = now
    switch (event.type) {
      case 'move':
        return this.#move(event.control, event.value, view)
      case 'turn':
        return this.#turn(event.control, event.steps, view)
      case 'press':
        return this.#press(event.control, view)
      case 'release': {
        if (event.control.kind === 'shift') this.#shift = false
        if (event.control.kind !== 'pad') return []
        const off = this.#pads.get(event.control.index)
        this.#pads.delete(event.control.index)
        return off ? [off] : []
      }
    }
  }

  /**
   * What `event` just touched: the on-screen control its K2 control holds, and
   * whether a pot or fader is still waiting for pickup. Call it right after
   * `handle(event, view)` with the same `view`: it reads the hold that call
   * left (a pot is waiting when it has not caught its knob yet). Null for what
   * is no control of the screen's: a switch, the page and tempo encoders, a
   * slot past the engine's params, Perform mode's own settings, a pot with no
   * knob under it. An encoder never waits.
   */
  touched(event: K2Event, view: K2View): K2Touch | null {
    if (event.type === 'move') {
      const target = this.#knobOf(event.control, view)?.target
      if (!target) return null
      return { target, waiting: this.#holds.get(holdKey(event.control))?.caught !== true }
    }
    if (event.type !== 'turn' || event.control.kind !== 'encoder') return null
    const { column } = event.control
    let target: K2Target | undefined
    if (this.#mode === 'engine') {
      target = this.#knobOfParam(this.heldParams(view)[column], view)?.target
    } else if (this.#mode === 'mixer') {
      const strip = this.#strip(column)
      if (strip !== null && strip !== 'master') {
        target = this.#knobOfStrip(strip, this.#shift ? 'sendDrive' : 'pan', view)?.target
      }
    }
    return target ? { target, waiting: false } : null
  }

  #strip(column: number): K2Strip {
    return stripAt(this.#page, column)
  }

  #knobOfStrip(engine: EngineId, control: K2StripControl, view: K2View): Knob | null {
    const strip = view.strips?.[engine]
    if (!strip) return null
    const [min, max] = STRIP_MOD_RANGES[control]
    const edit: MixEdit = { kind: 'strip', engine, control }
    return {
      key: `strip:${engine}:${control}`,
      target: { kind: 'strip', engine, control },
      min,
      max,
      current: strip[control],
      write: (value) => ({ type: 'edit', edit, value }),
      ...(control === 'levelDb' ? { snap: (value: number) => snapFader(LEVEL_FADER, value) } : {}),
    }
  }

  #knobOfParam(param: ParamDef | undefined, view: K2View): Knob | null {
    const current = param && view.params?.[param.id]
    if (!param || current === undefined) return null
    const engine = view.activeEngine
    return {
      key: `param:${engine}:${param.id}`,
      target: { kind: 'param', engine, id: param.id },
      min: param.min,
      max: param.max,
      current,
      write: (value) => ({ type: 'param', engine, id: param.id, value }),
      at: (position) => quantize(param, fromNorm(param, position)),
    }
  }

  /** Perform mode's first pot row: glide, the arp's gate and swing. The fourth is the pads' velocity. */
  #knobOfPerform(column: number, view: K2View): Knob | null {
    const { performance } = view.perform
    const round = (value: number) => Math.round(value * 100) / 100
    if (column === 0) {
      return {
        key: 'glide',
        min: 0,
        max: GLIDE_MAX_SECONDS,
        current: performance.glide,
        write: (glide) => ({ type: 'perform', patch: { glide } }),
        snap: round,
      }
    }
    if (column === 1) {
      return {
        key: 'arp:gate',
        min: ARP_GATE_MIN,
        max: ARP_GATE_MAX,
        current: performance.arp.gate,
        write: (gate) => ({ type: 'arp', patch: { gate } }),
        snap: round,
      }
    }
    if (column === 2) {
      return {
        key: 'arp:swing',
        min: SWING_MIN,
        max: SWING_MAX,
        current: performance.arp.swing,
        write: (swing) => ({ type: 'arp', patch: { swing } }),
        snap: round,
      }
    }
    return null
  }

  #knobOf(control: K2Movable, view: K2View): Knob | null {
    if (control.kind === 'pot' && this.#mode === 'engine') {
      // The pots are the grid's rows 1-3, under the encoders' row 0.
      const slot = k2GridSlot(control.row + 1, control.column)
      return this.#knobOfParam(this.heldParams(view)[slot], view)
    }
    if (control.kind === 'pot' && this.#mode === 'perform' && control.row === 0) {
      return this.#knobOfPerform(control.column, view)
    }
    // The macros: rows 1-2 in the Mixer, rows 2-3 in Perform.
    const macroRow = control.kind === 'pot' ? control.row - (this.#mode === 'perform' ? 1 : 0) : -1
    if (control.kind === 'pot' && macroRow >= 0 && macroRow < 2) {
      const index = macroRow * K2_COLUMNS + control.column
      const current = view.macros?.[index]
      if (index >= MACRO_COUNT || current === undefined) return null
      const edit: MixEdit = { kind: 'macro', index }
      return {
        key: `macro:${index}`,
        target: { kind: 'macro', index },
        min: 0,
        max: 1,
        current,
        write: (value) => ({ type: 'edit', edit, value }),
      }
    }
    const strip = this.#strip(control.column)
    if (strip === null) return null
    if (control.kind === 'pot') {
      if (strip === 'master' || this.#mode !== 'mixer') return null
      return this.#knobOfStrip(strip, this.#shift ? 'sendDelay' : 'sendReverb', view)
    }
    if (strip !== 'master') return this.#knobOfStrip(strip, 'levelDb', view)
    return {
      key: 'volume',
      target: { kind: 'volume' },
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

  /** Whether main's `current` is still what this control made it, a write main may not have echoed yet. */
  #owns(hold: Hold, current: number): boolean {
    return (
      hold.caught &&
      hold.echoes.some(({ value, at }) => this.#now - at < K2_ECHO_TTL_MS && near(value, current))
    )
  }

  #wrote(hold: Hold, value: number): void {
    hold.echoes.push({ value, at: this.#now })
    if (hold.echoes.length > ECHOES) hold.echoes.shift()
  }

  /** An encoder's push wrote `value`: the next click counts from it, not from the last turn. */
  #reset(key: string, value: number): void {
    const hold = this.#hold(key)
    hold.caught = true
    this.#wrote(hold, value)
  }

  /** A pot or fader at `raw` (0-127): pickup, as a learned controller's. */
  #move(control: K2Movable, raw: number, view: K2View): K2Action[] {
    if (
      control.kind === 'pot' &&
      this.#mode === 'perform' &&
      control.row === 0 &&
      control.column === 3
    ) {
      this.#velocity = Math.max(1, raw)
      return []
    }
    const knob = this.#knobOf(control, view)
    if (!knob) return []
    const at = knob.at ? knob.at(raw / 127) : knob.min + (raw / 127) * (knob.max - knob.min)
    const incoming = knob.snap ? knob.snap(at) : at
    // The physical control, not the knob: a fader keeps its place when the page turns.
    const hold = this.#hold(holdKey(control))
    if (hold.knob !== knob.key) {
      // Another page, mode or engine put a different knob under it: pickup starts over.
      hold.knob = knob.key
      hold.caught = false
      hold.last = null
      hold.echoes = []
    }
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
    if (!owns) hold.echoes = [{ value: knob.current, at: this.#now }]
    hold.caught = true
    if (near(incoming, hold.echoes.at(-1)?.value ?? Number.NaN)) return []
    this.#wrote(hold, incoming)
    return [knob.write(incoming)]
  }

  /** An encoder's value now: its own last write while main still echoes them, else main's. */
  #relative(key: string, current: number): { hold: Hold; from: number } {
    const hold = this.#hold(key)
    const owns = this.#owns(hold, current)
    if (!owns) hold.echoes = [{ value: current, at: this.#now }]
    hold.caught = true
    return { hold, from: hold.echoes.at(-1)?.value ?? current }
  }

  #turn(control: K2Turnable, steps: number, view: K2View): K2Action[] {
    if (control.kind === 'scroll') {
      if (control.side === 'left') {
        if (this.#mode === 'engine') {
          const { page, pages } = this.paramPages(view)
          this.#paramPage = clamp(page + steps, 0, pages - 1)
          return []
        }
        if (this.#mode === 'perform') {
          const octave = clamp(view.octave + steps, QWERTY_OCTAVE_MIN, QWERTY_OCTAVE_MAX)
          return octave === view.octave ? [] : [{ type: 'octave', octave }]
        }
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
    if (this.#mode === 'engine') return this.#turnParam(control.column, steps, view)
    if (this.#mode === 'perform') return this.#turnPerform(control.column, steps, view)
    const strip = this.#strip(control.column)
    if (strip === null) return []
    if (strip === 'master') {
      const level = view.seq.metronome?.level
      if (level === undefined) return []
      const { hold, from } = this.#relative('metronome', level)
      const next = clamp(Math.round(from) + steps, METRONOME_LEVEL_MIN_DB, METRONOME_LEVEL_MAX_DB)
      if (near(next, from)) return []
      this.#wrote(hold, next)
      return [{ type: 'seq', params: { metronome: { level: next } } }]
    }
    const knob = this.#knobOfStrip(strip, this.#shift ? 'sendDrive' : 'pan', view)
    if (!knob) return []
    const [min, max] = this.#shift ? [SEND_MIN, SEND_MAX] : [PAN_MIN, PAN_MAX]
    const { hold, from } = this.#relative(knob.key, knob.current)
    const next = clamp(Math.round((from + steps * PAN_STEP) * 100) / 100, min, max)
    if (near(next, from)) return []
    this.#wrote(hold, next)
    return [knob.write(next)]
  }

  /** An Engine-mode encoder: a step of a pick, a switch or a whole number, a hundredth of a knob's travel. */
  #turnParam(column: number, steps: number, view: K2View): K2Action[] {
    const param = this.heldParams(view)[column]
    const knob = this.#knobOfParam(param, view)
    if (!param || !knob) return []
    const { hold, from } = this.#relative(knob.key, knob.current)
    let next =
      param.kind === 'continuous'
        ? quantize(param, fromNorm(param, toNorm(param, from) + steps * PARAM_STEP))
        : quantize(param, from + steps)
    // A click too small for the param's grid still moves it one step of the grid.
    if (near(next, from) && param.step > 0) {
      next = quantize(param, from + Math.sign(steps) * param.step)
    }
    if (near(next, from)) return []
    this.#wrote(hold, next)
    return [knob.write(next)]
  }

  /** Perform mode's encoders: transpose, the arp's division and mode, the chord shape. */
  #turnPerform(column: number, steps: number, view: K2View): K2Action[] {
    const { performance, transpose } = view.perform
    if (column === 0) {
      const { hold, from } = this.#relative('transpose', transpose)
      const semitones = clamp(from + steps, -TRANSPOSE_MAX, TRANSPOSE_MAX)
      if (semitones === from) return []
      this.#wrote(hold, semitones)
      return [{ type: 'transpose', semitones }]
    }
    if (column === 1) {
      const division = this.#stepPick('arp:division', DIVISIONS, performance.arp.division, steps)
      return division === null ? [] : [{ type: 'arp', patch: { division } }]
    }
    if (column === 2) {
      const mode = this.#stepPick('arp:mode', ARP_MODES, performance.arp.mode, steps)
      return mode === null ? [] : [{ type: 'arp', patch: { mode } }]
    }
    // A chord of the user's own is no step of the list: the encoder leaves it alone.
    const shape = this.#stepPick('chord:shape', CHORD_SHAPES, performance.chord.shape, steps)
    return shape === null
      ? []
      : [{ type: 'perform', patch: { chord: { ...performance.chord, shape } } }]
  }

  /** `list`'s entry `steps` on from `current`, counted from the encoder's own last pick while main still echoes it; null for no move. */
  #stepPick<T>(key: string, list: readonly T[], current: unknown, steps: number): T | null {
    const index = list.indexOf(current as T)
    if (index < 0) return null
    const { hold, from } = this.#relative(key, index)
    const next = clamp(from + steps, 0, list.length - 1)
    if (next === from) return null
    this.#wrote(hold, next)
    return list[next] ?? null
  }

  /** What a matrix pad plays in Perform mode, and what ends it; null for a pad with nothing on it. */
  #padPlay(index: number, view: K2View): { on: K2Action; off: K2Action } | null {
    const pad = fromBottom(index)
    const velocity = this.#velocity
    const note = (pitch: number) => ({
      on: { type: 'note', on: true, note: pitch, velocity } as const,
      off: { type: 'note', on: false, note: pitch, velocity: 0 } as const,
    })
    if (view.activeEngine === DRUM_ENGINE && Math.round(view.params?.map ?? 0) === 0) {
      return note(DRUM_PAD_BASE + pad)
    }
    if (view.activeEngine === SLICE_ENGINE && view.slices > 0) {
      return pad < view.slices ? note(SLICE_BASE_NOTE + pad) : null
    }
    const half = 2 * K2_COLUMNS
    if (pad < half) {
      const pitch = padDegreeNote(pad + 1, view.octave, padScale(view.perform.performance.scale))
      return pitch >= 0 && pitch <= 127 ? note(pitch) : null
    }
    const degree = pad - half + 1
    return {
      on: { type: 'pad', on: true, degree, octave: view.octave, velocity },
      off: { type: 'pad', on: false, degree, octave: view.octave, velocity: 0 },
    }
  }

  #pressPerform(row: number, column: number, view: K2View): K2Action[] {
    const { arp, voiceMode } = view.perform.performance
    if (row === 2) {
      const octaves = column + 1
      return octaves > ARP_OCTAVES_MAX || octaves === arp.octaves
        ? []
        : [{ type: 'arp', patch: { octaves } }]
    }
    if (row === 0) {
      if (column === 0) return [{ type: 'arp', patch: { on: !arp.on } }]
      if (column === 1) return [{ type: 'arp', patch: { latch: !arp.latch } }]
      if (column === 2) return [{ type: 'hold' }]
      return this.#transport('metronome', view)
    }
    if (column === 0) return this.#transport('record', view)
    if (column === 1) return this.#transport('keep', view)
    if (column === 2) {
      const next = VOICE_MODES[(VOICE_MODES.indexOf(voiceMode) + 1) % VOICE_MODES.length]
      return next ? [{ type: 'perform', patch: { voiceMode: next } }] : []
    }
    // Scale lock: off is the chromatic scale; on is the scale it last left, major the first time.
    const { scale } = view.perform.performance
    if (!isChromatic(scale)) {
      this.#scale = scale
      return [{ type: 'perform', patch: { scale: { root: scale.root, name: 'chromatic' } } }]
    }
    return [
      { type: 'perform', patch: { scale: this.#scale ?? { root: scale.root, name: 'major' } } },
    ]
  }

  /** The metronome's switch, record arm and Keep: the transport pill's own requests. */
  #transport(what: 'metronome' | 'record' | 'keep', view: K2View): K2Action[] {
    if (what === 'metronome') {
      const on = view.seq.metronome?.on
      return on === undefined ? [] : [{ type: 'seq', params: { metronome: { on: !on } } }]
    }
    if (what === 'record') {
      const armed = view.seq.recordArmed
      return armed === undefined ? [] : [{ type: 'seq', params: { record: !armed } }]
    }
    return (view.seq.kept ?? 0) > 0 ? [{ type: 'seq', params: { keep: true } }] : []
  }

  #press(control: K2Switch, view: K2View): K2Action[] {
    switch (control.kind) {
      case 'shift':
        this.#shift = true
        return []
      case 'layer':
        if (this.#shift) {
          this.#mode = K2_MODES[(K2_MODES.indexOf(this.#mode) + 1) % K2_MODES.length] ?? 'mixer'
          // A knob taken in one mode is not the same knob in the next.
          this.#holds.clear()
          return this.#releasePads()
        }
        return [
          { type: 'seq', params: playState(view.seq) === 'stopped' ? PLAY_REQUEST : STOP_REQUEST },
        ]
      case 'scrollPush':
        if (control.side === 'right') return [{ type: 'tap' }]
        if (this.#mode === 'engine') this.#paramPage = 0
        else if (this.#mode === 'mixer') this.#page = 0
        return []
      case 'pad': {
        if (this.#shift) {
          const engine = ENGINE_IDS[control.index]
          return engine ? [{ type: 'seq', params: muteRequest(view.seq, engine) }] : []
        }
        if (this.#mode !== 'perform') {
          return [{ type: 'seq', params: slotRequest(view.seq, control.index) }]
        }
        const play = this.#padPlay(control.index, view)
        if (!play || this.#pads.has(control.index)) return []
        this.#pads.set(control.index, play.off)
        return [play.on]
      }
      case 'encoderPush': {
        if (this.#mode === 'engine') {
          const param = this.heldParams(view)[control.column]
          const knob = this.#knobOfParam(param, view)
          if (!param || !knob || near(knob.current, param.default)) return []
          this.#reset(knob.key, param.default)
          return [knob.write(param.default)]
        }
        if (this.#mode === 'perform') {
          const { performance, transpose } = view.perform
          if (control.column === 0) {
            if (transpose === 0) return []
            this.#reset('transpose', 0)
            return [{ type: 'transpose', semitones: 0 }]
          }
          if (control.column === 1) return [{ type: 'arp', patch: { on: !performance.arp.on } }]
          if (control.column === 2)
            return [{ type: 'arp', patch: { latch: !performance.arp.latch } }]
          if (performance.chord.shape === 'none') return []
          this.#reset('chord:shape', CHORD_SHAPES.indexOf('none'))
          return [{ type: 'perform', patch: { chord: { ...performance.chord, shape: 'none' } } }]
        }
        const strip = this.#strip(control.column)
        if (strip === null || strip === 'master') return []
        const knob = this.#knobOfStrip(strip, this.#shift ? 'sendDrive' : 'pan', view)
        if (!knob || near(knob.current, 0)) return []
        this.#reset(knob.key, 0)
        return [knob.write(0)]
      }
      case 'button': {
        if (this.#mode === 'perform') return this.#pressPerform(control.row, control.column, view)
        const engine = this.#strip(control.column)
        if (engine === 'master') {
          return this.#transport(
            (['metronome', 'record', 'keep'] as const)[control.row] ?? 'keep',
            view,
          )
        }
        if (engine === null) return []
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
    const { performance, transpose } = view.perform
    const transportLeds = (row: number, column: number, what: number) => {
      const colour =
        what === 0
          ? view.seq.metronome?.on && 'green'
          : what === 1
            ? view.seq.recordArmed && 'red'
            : (view.seq.kept ?? 0) > 0 && 'amber'
      light({ kind: 'button', row, column }, colour || null)
    }
    for (let column = 0; column < K2_COLUMNS; column++) {
      if (this.#mode === 'perform') {
        const encoder: K2Colour | false | null = [
          transpose !== 0 && ('amber' as const),
          performance.arp.on && ('green' as const),
          performance.arp.latch && ('amber' as const),
          performance.chord.shape !== 'none' && ('green' as const),
        ][column] as K2Colour | false
        light({ kind: 'encoderPush', column }, encoder || null)
        light(
          { kind: 'button', row: 2, column },
          column + 1 === performance.arp.octaves ? 'green' : null,
        )
        continue
      }
      const shown = this.#mode === 'engine' ? this.paramPages(view).page : this.#page
      light({ kind: 'encoderPush', column }, column === shown ? 'green' : null)
      const engine = this.#strip(column)
      if (engine === 'master') for (let row = 0; row < 3; row++) transportLeds(row, column, row)
      if (engine === null || engine === 'master') continue
      light({ kind: 'button', row: 0, column }, engine === view.activeEngine ? 'green' : null)
      const strip = view.strips?.[engine]
      light({ kind: 'button', row: 1, column }, strip?.solo ? 'amber' : null)
      light({ kind: 'button', row: 2, column }, strip?.mute ? 'red' : null)
    }
    if (this.#mode === 'perform') {
      light({ kind: 'button', row: 0, column: 0 }, performance.arp.on ? 'green' : null)
      light({ kind: 'button', row: 0, column: 1 }, performance.arp.latch ? 'amber' : null)
      light({ kind: 'button', row: 0, column: 2 }, view.hold ? 'green' : null)
      transportLeds(0, 3, 0)
      transportLeds(1, 0, 1)
      transportLeds(1, 1, 2)
      const voice = performance.voiceMode
      light({ kind: 'button', row: 1, column: 3 }, isChromatic(performance.scale) ? null : 'green')
      light(
        { kind: 'button', row: 1, column: 2 },
        voice === 'mono' ? 'amber' : voice === 'legato' ? 'green' : null,
      )
      for (let index = 0; index < K2_COLUMNS * 4 && !this.#shift; index++) {
        const play = this.#padPlay(index, view)
        if (!play) continue
        light(
          { kind: 'pad', index },
          this.#pads.has(index) ? 'green' : play.on.type === 'pad' ? 'amber' : 'red',
        )
      }
    }
    for (const [index, slot] of view.seq.slots.entries()) {
      if (this.#shift || this.#mode === 'perform') continue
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
    }
    light(
      { kind: 'shift' },
      ({ mixer: 'green', engine: 'amber', perform: 'red' } as const)[this.#mode],
    )
    const play = playState(view.seq)
    light({ kind: 'layer' }, play === 'playing' ? 'green' : play === 'counting' ? 'amber' : null)
    return lit
  }
}
