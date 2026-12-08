/**
 * Web MIDI input (D3, #29): a controller plays the active engine through the
 * same `sc:engine` commands musical typing and the MCP send — notes with
 * velocity, the sustain, sostenuto and soft pedals (CC64, CC66, CC67), pitch
 * bend and the mod wheel — from every connected input or one chosen input,
 * hot-plugged.
 *
 * Each input plays on its own source (`midi:1`, `midi:2`… — short, whatever
 * Chromium's opaque port id is), so it can be released alone. MIDI has one
 * pedal in the rack, its own (`MIDI_PEDAL_SOURCE`, #29): it is down while any
 * played input holds its pedal down, and a `sustain` command goes out only
 * when that changes — so a MIDI pedal-up never lifts the pedal an MCP client
 * or the default pedal put down. The sostenuto and soft pedals (#169) work
 * the same way, each on its own `midi` pedal, which reaches every input's notes.
 *
 * Stuck-note safety (D13): an input that is unplugged, or no longer chosen,
 * has its notes released (pedal or not), its pedals lifted and its bend
 * centred — it will never send their note-offs, its pedal-up or the wheel
 * springing back. CC123 (all notes off) and its kin release that input's
 * notes alone, never the rack's. `releaseAll` does the same for every input
 * (window blur, page hidden), and so does `detach` (page unload).
 *
 * Bend and mod wheels send a stream far faster than the display: they go out
 * at most once per frame (the frame coalescer, which falls back to a timer in
 * a hidden window), and anything waiting is flushed before a note-on (so the
 * note starts bent) and before a release. Any other controller goes to main
 * as a `cc` on its channel (#93), once per frame per controller, for the knob
 * that learned it; the wheel and the pedals never do (they are `mod`,
 * `sustain`, `sostenuto` and `soft`), so no knob can learn them.
 */
import { type EngineCommandInput, PEDAL_OPS, type PedalOp } from '@usyn/sc-core/engines'
import { FrameCoalescer, type FrameScheduler } from '../state/frame-coalescer.js'
import { parseMidi } from './midi-parse.js'

/** The rack pedal every MIDI input's CC64 works (#29): never the default one. */
export const MIDI_PEDAL_SOURCE = 'midi'

/** The slice of a Web MIDI `MIDIInput` (or a test's fake) read here. */
export interface MidiPortLike {
  readonly id: string
  readonly name?: string | null
  readonly type?: string
  readonly state: string
  addEventListener(
    type: 'midimessage',
    listener: (event: { readonly data: ArrayLike<number> | null }) => void,
  ): void
  removeEventListener(
    type: 'midimessage',
    listener: (event: { readonly data: ArrayLike<number> | null }) => void,
  ): void
}

/** The slice of a Web MIDI `MIDIOutput` (or a test's fake) MIDI clock out writes to (#134). */
export interface MidiOutputLike {
  readonly id: string
  readonly name?: string | null
  readonly type?: string
  readonly state: string
  /** `timestamp` is on the page's `performance.now()` base; 0, or one already past, sends at once. */
  send(data: readonly number[], timestamp?: number): void
}

/** The slice of Web MIDI's `MIDIAccess` read here. */
export interface MidiAccessLike {
  readonly inputs: { values(): Iterable<MidiPortLike> }
  /** The outputs, for MIDI clock out; absent in fakes that only play. */
  readonly outputs?: { values(): Iterable<MidiOutputLike> }
  addEventListener(
    type: 'statechange',
    listener: (event: { readonly port: MidiPortLike | null }) => void,
  ): void
  removeEventListener(
    type: 'statechange',
    listener: (event: { readonly port: MidiPortLike | null }) => void,
  ): void
}

/** A connected input, as the input picker lists it. */
export interface MidiDevice {
  readonly id: string
  readonly name: string
}

export interface WebMidiOptions {
  readonly access: MidiAccessLike
  /** Send one engine command. Fire-and-forget: the sender reports a failure. */
  readonly send: (cmd: EngineCommandInput) => void
  /** The wheels' frame clock (default: the next frame, or 50 ms in a hidden window). */
  readonly frames?: FrameScheduler
  /** The connected inputs changed (and once at attach). */
  readonly onDevices?: (devices: readonly MidiDevice[]) => void
  /** A message arrived from a played input (the MIDI indicator's LED). */
  readonly onActivity?: () => void
  /** The notes MIDI holds down changed (pitch order): the keyboard strip lights them. */
  readonly onHeld?: (notes: readonly number[]) => void
  /**
   * Whether a controller is worth sending as a `cc` (#93): one a knob learned,
   * or any while a knob waits to learn. Default: every one.
   */
  readonly ccWanted?: (channel: number, controller: number) => boolean
  /**
   * An input that is never played, chosen or not: a controller with a layout of
   * its own (the Xone:K2, `k2-controller.ts`), whose switches are not notes.
   */
  readonly ignoreInput?: (port: MidiPortLike) => boolean
  /** Tells when `ignoreInput`'s answers may have changed; returns the unsubscribe. */
  readonly ignoreChanged?: (listener: () => void) => () => void
}

export interface WebMidi {
  /**
   * Play from one input (its id), or every input (null). Nothing plays until
   * the first call — the saved choice is not known before the settings load.
   */
  select(input: string | null): void
  /** Release every input's notes, pedal and bend now; the inputs keep playing after. */
  releaseAll(): void
  /** Send the bend and mod waiting for the frame now: musical typing does before its own (#163). */
  flushWheels(): void
  /** Stop listening, releasing everything first. */
  detach(): void
}

/** Shown for an input that has no name. */
export const UNNAMED_INPUT = 'MIDI input'

/** One input being played. */
interface Played {
  readonly port: MidiPortLike
  readonly source: string
  readonly listener: (event: { readonly data: ArrayLike<number> | null }) => void
  /** Notes down on it now, as it sent them. */
  readonly held: Set<number>
  /** It started a note since its last release: it may own voices in the rack. */
  sounded: boolean
  /** Its pedals down now, as it sent them. */
  pedal: boolean
  sostenuto: boolean
  soft: boolean
  bent: boolean
}

/** The input's field that holds each pedal (`PEDAL_OPS`, the rack op it works). */
const PEDAL_FIELD = { sustain: 'pedal', sostenuto: 'sostenuto', soft: 'soft' } as const

export function attachWebMidi(opts: WebMidiOptions): WebMidi {
  const { access, send } = opts
  /** Undefined until `select`: nothing plays before the saved choice is known. */
  let selected: string | null | undefined
  let detached = false
  const played = new Map<string, Played>()
  const sources = new Map<string, string>()
  /** What the rack was last told about each pedal by MIDI. */
  const pedalSent: Record<PedalOp, boolean> = { sustain: false, sostenuto: false, soft: false }

  const wheels = new FrameCoalescer<number>((batch) => {
    for (const [op, value] of batch) send({ op: op as 'bend' | 'mod', value })
  }, opts.frames)
  /** Learnable controllers, keyed `channel:controller`, the last value of each per frame. */
  const controls = new FrameCoalescer<{ channel: number; controller: number; value: number }>(
    (batch) => {
      for (const [, cc] of batch) send({ op: 'cc', ...cc })
    },
    opts.frames,
  )

  const sourceOf = (id: string): string => {
    let source = sources.get(id)
    if (!source) {
      source = `midi:${sources.size + 1}`
      sources.set(id, source)
    }
    return source
  }

  const inputs = (): MidiPortLike[] =>
    [...access.inputs.values()].filter(
      (port) => port.type !== 'output' && port.state === 'connected',
    )

  const reportDevices = () => {
    opts.onDevices?.(inputs().map((port) => ({ id: port.id, name: port.name || UNNAMED_INPUT })))
  }

  let reportedHeld = ''
  const reportHeld = () => {
    if (!opts.onHeld) return
    const notes = new Set<number>()
    for (const input of played.values()) for (const note of input.held) notes.add(note)
    const sorted = [...notes].sort((a, b) => a - b)
    const key = sorted.join(',')
    if (key === reportedHeld) return
    reportedHeld = key
    opts.onHeld(sorted)
  }

  /** Tell the rack each pedal that changed: down while any played input holds it. */
  const syncPedal = () => {
    for (const pedal of PEDAL_OPS) {
      const down = [...played.values()].some((input) => input[PEDAL_FIELD[pedal]])
      if (down === pedalSent[pedal]) continue
      wheels.flush()
      pedalSent[pedal] = down
      send({ op: pedal, on: down, source: MIDI_PEDAL_SOURCE })
    }
  }

  const liftPedals = (input: Played) => {
    input.pedal = false
    input.sostenuto = false
    input.soft = false
  }

  const centreBend = (input: Played) => {
    if (!input.bent) return
    input.bent = false
    if ([...played.values()].some((other) => other.bent)) return
    wheels.set('bend', 0)
    wheels.flush()
  }

  /** Release what `input` holds: its notes (pedal or not), its pedals, its bend. */
  const release = (input: Played) => {
    wheels.flush()
    if (input.sounded) {
      input.sounded = false
      send({ op: 'releaseSource', source: input.source })
    }
    input.held.clear()
    liftPedals(input)
    reportHeld()
  }

  const onMessage = (input: Played, data: ArrayLike<number> | null) => {
    if (detached || !data) return
    const message = parseMidi(data)
    if (!message) return
    opts.onActivity?.()
    switch (message.type) {
      case 'noteOn':
        wheels.flush()
        input.held.add(message.note)
        input.sounded = true
        send({
          op: 'noteOn',
          note: message.note,
          velocity: message.velocity,
          source: input.source,
        })
        reportHeld()
        return
      case 'noteOff':
        if (!input.held.delete(message.note)) return
        send({ op: 'noteOff', note: message.note, source: input.source })
        reportHeld()
        return
      case 'sustain':
        input.pedal = message.on
        syncPedal()
        return
      case 'sostenuto':
        input.sostenuto = message.on
        syncPedal()
        return
      case 'soft':
        input.soft = message.on
        syncPedal()
        return
      case 'bend':
        input.bent = message.value !== 0
        wheels.set('bend', message.value)
        return
      case 'mod':
        wheels.set('mod', message.value)
        return
      case 'cc':
        if (opts.ccWanted && !opts.ccWanted(message.channel, message.controller)) return
        controls.set(`${message.channel}:${message.controller}`, {
          channel: message.channel,
          controller: message.controller,
          value: message.value,
        })
        return
      case 'allNotesOff':
        wheels.flush()
        if (input.sounded) {
          input.sounded = false
          send({ op: 'releaseSource', source: input.source })
        }
        input.held.clear()
        reportHeld()
        return
      case 'resetControllers':
        liftPedals(input)
        syncPedal()
        input.bent = true
        centreBend(input)
        wheels.set('mod', 0)
        return
      default:
        return
    }
  }

  const play = (port: MidiPortLike) => {
    if (played.has(port.id)) return
    const input: Played = {
      port,
      source: sourceOf(port.id),
      listener: (event) => onMessage(input, event.data),
      held: new Set(),
      sounded: false,
      pedal: false,
      sostenuto: false,
      soft: false,
      bent: false,
    }
    played.set(port.id, input)
    // Adding the listener opens the port (Web MIDI's implicit open).
    port.addEventListener('midimessage', input.listener)
  }

  const stop = (id: string) => {
    const input = played.get(id)
    if (!input) return
    input.port.removeEventListener('midimessage', input.listener)
    release(input)
    played.delete(id)
    syncPedal()
    centreBend(input)
  }

  const wanted = (port: MidiPortLike): boolean =>
    selected !== undefined &&
    (selected === null || selected === port.id) &&
    !opts.ignoreInput?.(port)

  /** Play what is connected and chosen; stop what is gone or no longer chosen. */
  const reconcile = () => {
    const connected = inputs()
    const keep = new Set(connected.filter(wanted).map((port) => port.id))
    for (const id of [...played.keys()]) if (!keep.has(id)) stop(id)
    for (const port of connected) if (keep.has(port.id)) play(port)
  }

  const onStateChange = (event: { readonly port: MidiPortLike | null }) => {
    if (detached || event.port?.type === 'output') return
    reconcile()
    reportDevices()
  }

  access.addEventListener('statechange', onStateChange)
  const unsubscribeIgnore = opts.ignoreChanged?.(() => {
    if (!detached) reconcile()
  })
  reportDevices()

  return {
    select(input) {
      if (detached) return
      selected = input
      reconcile()
    },
    releaseAll() {
      if (detached) return
      const all = [...played.values()]
      for (const input of all) release(input)
      syncPedal()
      for (const input of all) centreBend(input)
    },
    flushWheels() {
      if (!detached) wheels.flush()
    },
    detach() {
      if (detached) return
      for (const id of [...played.keys()]) stop(id)
      detached = true
      unsubscribeIgnore?.()
      access.removeEventListener('statechange', onStateChange)
      wheels.dispose()
      controls.dispose()
    },
  }
}
