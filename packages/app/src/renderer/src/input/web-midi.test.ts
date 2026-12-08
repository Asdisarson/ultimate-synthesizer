import { VoiceRouter } from '@usyn/sc-core'
import {
  ARP_SOURCE,
  type EngineCommandInput,
  engineCommandSchema,
  isMidiNoteSource,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import type { FrameScheduler } from '../state/frame-coalescer.js'
import { attachMusicalTyping, TYPING_SOURCE } from './use-musical-typing.js'
import {
  attachWebMidi,
  MIDI_PEDAL_SOURCE,
  type MidiAccessLike,
  type MidiDevice,
  type MidiPortLike,
  type WebMidiOptions,
} from './web-midi.js'

type MessageListener = (event: { readonly data: ArrayLike<number> | null }) => void
type StateListener = (event: { readonly port: MidiPortLike | null }) => void

/** A Web MIDI input a test plugs, unplugs and plays. */
class FakeInput implements MidiPortLike {
  readonly type = 'input' as const
  state: 'connected' | 'disconnected' = 'connected'
  readonly listeners = new Set<MessageListener>()
  constructor(
    readonly id: string,
    readonly name: string | null = id,
  ) {}
  addEventListener(_type: 'midimessage', listener: MessageListener): void {
    this.listeners.add(listener)
  }
  removeEventListener(_type: 'midimessage', listener: MessageListener): void {
    this.listeners.delete(listener)
  }
  play(...bytes: number[]): void {
    for (const listener of [...this.listeners]) listener({ data: Uint8Array.from(bytes) })
  }
}

/** The MIDIAccess: its inputs map and `statechange` (hot-plugging). */
class FakeAccess implements MidiAccessLike {
  readonly ports = new Map<string, FakeInput>()
  readonly stateListeners = new Set<StateListener>()
  readonly inputs = { values: () => this.ports.values() }
  addEventListener(_type: 'statechange', listener: StateListener): void {
    this.stateListeners.add(listener)
  }
  removeEventListener(_type: 'statechange', listener: StateListener): void {
    this.stateListeners.delete(listener)
  }
  plug(input: FakeInput): FakeInput {
    input.state = 'connected'
    this.ports.set(input.id, input)
    for (const listener of [...this.stateListeners]) listener({ port: input })
    return input
  }
  /** Chromium keeps a gone port in the map, disconnected, and says so. */
  unplug(input: FakeInput): void {
    input.state = 'disconnected'
    for (const listener of [...this.stateListeners]) listener({ port: input })
  }
}

/** A frame clock the test advances by hand. */
function manualFrames() {
  let next = 1
  const waiting = new Map<number, () => void>()
  const frames: FrameScheduler = {
    request(callback) {
      const handle = next++
      waiting.set(handle, callback)
      return handle
    },
    cancel(handle) {
      waiting.delete(handle)
    },
  }
  const tick = () => {
    const due = [...waiting.values()]
    waiting.clear()
    for (const callback of due) callback()
  }
  return { frames, tick, pending: () => waiting.size }
}

function setup(opts: Partial<WebMidiOptions> = {}) {
  const access = new FakeAccess()
  const sent: EngineCommandInput[] = []
  const devices: (readonly MidiDevice[])[] = []
  const held: (readonly number[])[] = []
  let activity = 0
  const clock = manualFrames()
  const midi = attachWebMidi({
    access,
    send: (cmd) => {
      // Every command must be one main accepts: the shared zod union.
      engineCommandSchema.parse(cmd)
      sent.push(cmd)
    },
    frames: clock.frames,
    onDevices: (list) => devices.push(list),
    onActivity: () => {
      activity++
    },
    onHeld: (notes) => held.push(notes),
    ...opts,
  })
  return {
    access,
    midi,
    sent,
    clock,
    devices,
    held,
    activity: () => activity,
    /** The commands sent from index `from` on, as plain objects. */
    since: (from: number) => sent.slice(from),
  }
}

const on = (note: number, velocity = 100, channel = 0) => [0x90 | channel, note, velocity]
const off = (note: number, channel = 0) => [0x80 | channel, note, 0]
const PEDAL_DOWN = [0xb0, 64, 127]
const PEDAL_UP = [0xb0, 64, 0]

describe('attachWebMidi — notes', () => {
  it('plays nothing until an input is selected (the saved setting has loaded)', () => {
    const { access, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    keys.play(...on(60))
    expect(sent).toEqual([])
  })

  it('note-on and note-off become noteOn / noteOff on the device’s own source — no release velocity', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1', 'Keystation'))
    midi.select(null)
    keys.play(...on(60, 90))
    keys.play(0x80, 60, 77)
    expect(sent).toEqual([
      { op: 'noteOn', note: 60, velocity: 90, source: 'midi:1' },
      { op: 'noteOff', note: 60, source: 'midi:1' },
    ])
  })

  it('a note-on at velocity 0 is a note-off', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(64))
    keys.play(0x90, 64, 0)
    expect(sent.at(-1)).toEqual({ op: 'noteOff', note: 64, source: 'midi:1' })
  })

  it('every channel plays (omni)', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(60, 100, 9))
    expect(sent).toEqual([{ op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' }])
  })

  it('a note-off for a note it never started sends nothing', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...off(60))
    expect(sent).toEqual([])
  })

  it('each device has its own source, short and valid whatever its id', () => {
    const { access, midi, sent } = setup()
    // Chromium's MIDIPort.id is opaque: a long one must still make a valid source (≤ 64).
    const long = access.plug(new FakeInput('x'.repeat(100)))
    const other = access.plug(new FakeInput('in-2'))
    midi.select(null)
    long.play(...on(60))
    other.play(...on(60))
    const sources = sent.map((cmd) => (cmd as { source: string }).source)
    expect(sources[0]).not.toBe(sources[1])
    for (const source of sources) {
      expect(source.length).toBeLessThanOrEqual(64)
      expect(source.startsWith('midi:')).toBe(true)
    }
  })

  it('every source a device plays on, and its pedal, is one the rack shapes by the velocity curve (#168)', () => {
    // The rack's isMidiNoteSource knows the `midi` / `midi:<n>` names this file makes: the two must agree.
    const { access, midi, sent } = setup()
    const one = access.plug(new FakeInput('in-1'))
    const two = access.plug(new FakeInput('x'.repeat(100)))
    midi.select(null)
    one.play(...on(60))
    two.play(...on(62))
    one.play(0xb0, 64, 127)
    const sources = sent.map((cmd) => (cmd as { source: string }).source)
    expect(new Set(sources).size).toBe(3)
    expect(sources).toContain(MIDI_PEDAL_SOURCE)
    for (const source of sources) expect(isMidiNoteSource(source), source).toBe(true)
    for (const other of [TYPING_SOURCE, 'mcp', 'surface', ARP_SOURCE]) {
      expect(isMidiNoteSource(other), other).toBe(false)
    }
  })

  it('reports the notes MIDI holds (pitch order) for the keyboard strip', () => {
    const { access, midi, held } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(64))
    keys.play(...on(60))
    keys.play(...off(64))
    expect(held).toEqual([[64], [60, 64], [60]])
  })

  it('every message from a played input is activity — system realtime is not', () => {
    const { access, midi, activity } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xf8) // clock
    keys.play(0xfe) // active sensing
    expect(activity()).toBe(0)
    keys.play(...on(60))
    keys.play(0xb0, 7, 100) // a CC the instrument ignores
    expect(activity()).toBe(2)
  })

  it('a malformed message sends nothing and does not throw', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0x90, 60)
    keys.play(0x90, 200, 1)
    for (const listener of keys.listeners) listener({ data: null })
    expect(sent).toEqual([])
  })
})

describe('attachWebMidi — sustain pedal (CC64)', () => {
  it('sends sustain only when the pedal crosses 64 — not for every value', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 64, 100)
    keys.play(0xb0, 64, 110)
    keys.play(0xb0, 64, 127)
    keys.play(0xb0, 64, 20)
    keys.play(0xb0, 64, 0)
    expect(sent).toEqual([
      { op: 'sustain', on: true, source: 'midi' },
      { op: 'sustain', on: false, source: 'midi' },
    ])
  })

  it('two inputs share the instrument’s one pedal: down while either holds it', () => {
    const { access, midi, sent } = setup()
    const a = access.plug(new FakeInput('in-a'))
    const b = access.plug(new FakeInput('in-b'))
    midi.select(null)
    a.play(...PEDAL_DOWN)
    b.play(...PEDAL_DOWN)
    a.play(...PEDAL_UP)
    expect(sent).toEqual([{ op: 'sustain', on: true, source: 'midi' }])
    b.play(...PEDAL_UP)
    expect(sent.at(-1)).toEqual({ op: 'sustain', on: false, source: 'midi' })
  })
})

describe('attachWebMidi — sostenuto (CC66) and soft (CC67) pedals (#169)', () => {
  const SOSTENUTO_DOWN = [0xb0, 66, 127] as const
  const SOSTENUTO_UP = [0xb0, 66, 0] as const
  const SOFT_DOWN = [0xb0, 67, 127] as const
  const SOFT_UP = [0xb0, 67, 0] as const

  it('each goes to the `midi` pedal only when it crosses 64, never as a cc', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 66, 100)
    keys.play(0xb0, 66, 120)
    keys.play(0xb0, 67, 90)
    keys.play(0xb0, 67, 100)
    keys.play(0xb0, 66, 10)
    keys.play(0xb0, 67, 10)
    clock.tick()
    expect(sent).toEqual([
      { op: 'sostenuto', on: true, source: MIDI_PEDAL_SOURCE },
      { op: 'soft', on: true, source: MIDI_PEDAL_SOURCE },
      { op: 'sostenuto', on: false, source: MIDI_PEDAL_SOURCE },
      { op: 'soft', on: false, source: MIDI_PEDAL_SOURCE },
    ])
    for (const cmd of sent) expect(engineCommandSchema.safeParse(cmd).success).toBe(true)
  })

  it('two inputs share each pedal: down while either holds it, and an unplug lifts only the last', () => {
    const { access, midi, sent } = setup()
    const a = access.plug(new FakeInput('in-a'))
    const b = access.plug(new FakeInput('in-b'))
    midi.select(null)
    a.play(...SOSTENUTO_DOWN)
    b.play(...SOSTENUTO_DOWN)
    a.play(...SOFT_DOWN)
    a.play(...SOSTENUTO_UP)
    expect(sent).toEqual([
      { op: 'sostenuto', on: true, source: 'midi' },
      { op: 'soft', on: true, source: 'midi' },
    ])
    access.unplug(a)
    expect(sent.at(-1)).toEqual({ op: 'soft', on: false, source: 'midi' })
    access.unplug(b)
    expect(sent.at(-1)).toEqual({ op: 'sostenuto', on: false, source: 'midi' })
  })

  it('releaseAll and CC121 lift both, after the notes and the sustain pedal', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(60))
    keys.play(...PEDAL_DOWN)
    keys.play(...SOSTENUTO_DOWN)
    keys.play(...SOFT_DOWN)
    let from = sent.length
    midi.releaseAll()
    expect(sent.slice(from)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false, source: 'midi' },
      { op: 'sostenuto', on: false, source: 'midi' },
      { op: 'soft', on: false, source: 'midi' },
    ])
    // Still physically down: nothing until they move again.
    keys.play(...SOSTENUTO_UP)
    keys.play(...SOFT_UP)
    keys.play(...SOSTENUTO_DOWN)
    keys.play(...SOFT_DOWN)
    from = sent.length
    keys.play(0xb0, 121, 0)
    expect(sent.slice(from)).toEqual(
      expect.arrayContaining([
        { op: 'sostenuto', on: false, source: 'midi' },
        { op: 'soft', on: false, source: 'midi' },
      ]),
    )
  })

  it('detach lifts both', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...SOSTENUTO_DOWN)
    keys.play(...SOFT_DOWN)
    midi.detach()
    expect(sent.slice(-2)).toEqual([
      { op: 'sostenuto', on: false, source: 'midi' },
      { op: 'soft', on: false, source: 'midi' },
    ])
  })
})

describe('attachWebMidi — the MIDI pedal is its own source (#33 review, M1)', () => {
  it('every sustain it sends names the `midi` pedal, never the default one', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...PEDAL_DOWN)
    keys.play(...PEDAL_UP)
    expect(sent.filter((cmd) => cmd.op === 'sustain')).toEqual([
      { op: 'sustain', on: true, source: MIDI_PEDAL_SOURCE },
      { op: 'sustain', on: false, source: MIDI_PEDAL_SOURCE },
    ])
    expect(MIDI_PEDAL_SOURCE).toBe('midi')
  })
})

describe('attachWebMidi — wheels', () => {
  it('bend and mod are coalesced to one send per frame, the latest value', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xe0, 0x00, 0x20)
    keys.play(0xe0, 0x00, 0x30)
    keys.play(0xe0, 0x7f, 0x7f)
    keys.play(0xb0, 1, 10)
    keys.play(0xb0, 1, 127)
    expect(sent).toEqual([])
    clock.tick()
    expect(sent).toEqual(
      expect.arrayContaining([
        { op: 'bend', value: 1 },
        { op: 'mod', value: 1 },
      ]),
    )
    expect(sent).toHaveLength(2)
  })

  it('a note-on first sends the wheel moved before it, so the note starts bent', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xe0, 0x00, 0x00)
    keys.play(...on(60))
    expect(sent).toEqual([
      { op: 'bend', value: -1 },
      { op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' },
    ])
  })

  it('CC121 (reset all controllers) centres the bend, zeroes the mod and lifts the pedal', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...PEDAL_DOWN)
    keys.play(0xe0, 0x00, 0x00)
    keys.play(0xb0, 1, 127)
    clock.tick()
    const from = sent.length
    keys.play(0xb0, 121, 0)
    clock.tick()
    expect(sent.slice(from)).toEqual(
      expect.arrayContaining([
        { op: 'sustain', on: false, source: 'midi' },
        { op: 'bend', value: 0 },
        { op: 'mod', value: 0 },
      ]),
    )
  })
})

describe('attachWebMidi — stuck-note safety', () => {
  it('CC123 (all notes off) releases this device’s notes — only its source, not the rack’s', () => {
    const { access, midi, sent, held } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(60))
    keys.play(...on(64))
    keys.play(0xb0, 123, 0)
    expect(sent.at(-1)).toEqual({ op: 'releaseSource', source: 'midi:1' })
    expect(sent.some((cmd) => cmd.op === 'allNotesOff')).toBe(false)
    expect(held.at(-1)).toEqual([])
  })

  it('unplugging a device mid-note releases its notes, its pedal and its bend', () => {
    const { access, midi, sent, held, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(60))
    keys.play(...PEDAL_DOWN)
    keys.play(0xe0, 0x00, 0x00)
    clock.tick()
    const from = sent.length
    access.unplug(keys)
    expect(sent.slice(from)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false, source: 'midi' },
      { op: 'bend', value: 0 },
    ])
    expect(held.at(-1)).toEqual([])
    expect(keys.listeners.size).toBe(0)
  })

  it('a device unplugged with a wheel move still waiting sends it before the release', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(60))
    keys.play(0xb0, 1, 127)
    access.unplug(keys)
    expect(sent.slice(1)).toEqual([
      { op: 'mod', value: 1 },
      { op: 'releaseSource', source: 'midi:1' },
    ])
  })

  it('unplugging one device leaves the pedal down while the other still holds it', () => {
    const { access, midi, sent } = setup()
    const a = access.plug(new FakeInput('in-a'))
    const b = access.plug(new FakeInput('in-b'))
    midi.select(null)
    a.play(...PEDAL_DOWN)
    b.play(...PEDAL_DOWN)
    access.unplug(a)
    expect(sent.filter((cmd) => cmd.op === 'sustain')).toEqual([
      { op: 'sustain', on: true, source: 'midi' },
    ])
  })

  it('a device that played nothing is unplugged quietly', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    access.unplug(keys)
    expect(sent).toEqual([])
  })

  it('a replugged device plays again, on the same source', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    access.unplug(keys)
    access.plug(keys)
    keys.play(...on(62))
    expect(sent).toEqual([{ op: 'noteOn', note: 62, velocity: 100, source: 'midi:1' }])
    expect(keys.listeners.size).toBe(1)
  })

  it('releaseAll (window blur, page hidden) releases every device’s notes, pedal and bend — they keep playing after', () => {
    const { access, midi, sent, clock } = setup()
    const a = access.plug(new FakeInput('in-a'))
    const b = access.plug(new FakeInput('in-b'))
    midi.select(null)
    a.play(...on(60))
    b.play(...on(67))
    b.play(...PEDAL_DOWN)
    a.play(0xe0, 0x7f, 0x7f)
    clock.tick()
    const from = sent.length
    midi.releaseAll()
    expect(sent.slice(from)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'releaseSource', source: 'midi:2' },
      { op: 'sustain', on: false, source: 'midi' },
      { op: 'bend', value: 0 },
    ])
    // The pedal still physically down sends nothing until it moves again.
    b.play(...PEDAL_UP)
    a.play(...on(72))
    expect(sent.at(-1)).toEqual({ op: 'noteOn', note: 72, velocity: 100, source: 'midi:1' })
  })

  it('detach releases everything and stops listening', () => {
    const { access, midi, sent } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(...on(60))
    keys.play(...PEDAL_DOWN)
    midi.detach()
    expect(sent.slice(-2)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false, source: 'midi' },
    ])
    expect(keys.listeners.size).toBe(0)
    expect(access.stateListeners.size).toBe(0)
    const count = sent.length
    access.plug(new FakeInput('in-2')).play(...on(60))
    expect(sent).toHaveLength(count)
  })

  it('detach drops a wheel move still waiting for its frame', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 1, 64)
    midi.detach()
    clock.tick()
    // Sent before the releases (flushed), never after detach.
    expect(sent).toEqual([{ op: 'mod', value: 64 / 127 }])
  })
})

describe('attachWebMidi — choosing the input', () => {
  it('lists the connected inputs, and follows hot-plugging', () => {
    const { access, devices } = setup()
    const a = access.plug(new FakeInput('in-a', 'Keystation'))
    access.plug(new FakeInput('in-b', null))
    access.unplug(a)
    expect(devices.at(-1)).toEqual([{ id: 'in-b', name: 'MIDI input' }])
  })

  it('outputs are not inputs: their statechange changes nothing', () => {
    const { access, devices } = setup()
    const before = devices.length
    for (const listener of access.stateListeners) {
      listener({ port: { id: 'out', type: 'output', state: 'connected' } as never })
    }
    expect(devices.slice(before).every((list) => list.length === 0)).toBe(true)
  })

  it('one chosen input plays alone; switching away from it releases it', () => {
    const { access, midi, sent } = setup()
    const a = access.plug(new FakeInput('in-a'))
    const b = access.plug(new FakeInput('in-b'))
    midi.select('in-b')
    a.play(...on(60))
    b.play(...on(62))
    b.play(...PEDAL_DOWN)
    expect(sent).toEqual([
      { op: 'noteOn', note: 62, velocity: 100, source: 'midi:1' },
      { op: 'sustain', on: true, source: 'midi' },
    ])
    midi.select('in-a')
    expect(sent.slice(2)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false, source: 'midi' },
    ])
    b.play(...on(64))
    a.play(...on(65))
    expect(sent.at(-1)).toEqual({ op: 'noteOn', note: 65, velocity: 100, source: 'midi:2' })
    expect(sent.filter((cmd) => cmd.op === 'noteOn')).toHaveLength(2)
  })

  it('a chosen input that is not plugged in yet plays once it is', () => {
    const { access, midi, sent } = setup()
    midi.select('in-later')
    access.plug(new FakeInput('in-other')).play(...on(60))
    access.plug(new FakeInput('in-later')).play(...on(61))
    expect(sent).toEqual([{ op: 'noteOn', note: 61, velocity: 100, source: 'midi:1' }])
  })

  it('switching from one input to all inputs keeps the one playing (no release)', () => {
    const { access, midi, sent } = setup()
    const a = access.plug(new FakeInput('in-a'))
    midi.select('in-a')
    a.play(...on(60))
    midi.select(null)
    expect(sent).toEqual([{ op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' }])
    expect(a.listeners.size).toBe(1)
  })
})

/**
 * The instrument's one sustain pedal, as main's rack holds it: a VoiceRouter
 * (sc-core's) behind the commands MIDI and musical typing send.
 */
function rackStandIn() {
  const router = new VoiceRouter({ maxVoices: { subtractive: 16 } })
  const send = (cmd: EngineCommandInput) => {
    const parsed = engineCommandSchema.parse(cmd)
    switch (parsed.op) {
      case 'noteOn':
        router.noteOn('subtractive', parsed.source, parsed.note, parsed.velocity)
        break
      case 'noteOff':
        router.noteOff(parsed.source, parsed.note)
        break
      case 'sustain':
        router.sustain(parsed.on, parsed.source)
        break
      case 'releaseSource':
        router.releaseSource(parsed.source)
        break
      default:
        break
    }
  }
  const stateOf = (source: string, note: number) =>
    router
      .voices('subtractive')
      .filter((voice) => voice.source === source && voice.note === note)
      .map((voice) => voice.state)
  return { send, stateOf, router }
}

/** A window stand-in for musical typing: key events dispatched on an EventTarget. */
function typingOn(send: (cmd: EngineCommandInput) => void) {
  const target = new EventTarget()
  attachMusicalTyping(target, {
    send,
    getOctave: () => 4,
    setOctave: () => {},
    isHidden: () => false,
  })
  const key = (type: 'keydown' | 'keyup', code: string) => {
    const event = new Event(type) as Event & Record<string, unknown>
    Object.assign(event, {
      code,
      key: 'a',
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    })
    target.dispatchEvent(event)
  }
  return { key }
}

describe('musical typing under a MIDI sustain pedal (#29 / #23 review)', () => {
  it('#29: a MIDI pedal-up never lifts the pedal a WS/MCP client put down (`mcp`), and vice versa', () => {
    const rack = rackStandIn()
    const { access, midi } = setup({ send: rack.send })
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    const typing = typingOn(rack.send)
    // The control server names an MCP client's pedal `mcp` (control-server.ts).
    rack.send({ op: 'sustain', on: true, source: 'mcp' })
    keys.play(...PEDAL_DOWN)
    typing.key('keydown', 'KeyA')
    typing.key('keyup', 'KeyA')
    keys.play(...PEDAL_UP)
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['sustained'])
    rack.send({ op: 'sustain', on: false, source: 'mcp' })
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['released'])

    keys.play(...PEDAL_DOWN)
    rack.send({ op: 'sustain', on: true, source: 'mcp' })
    typing.key('keydown', 'KeyS')
    typing.key('keyup', 'KeyS')
    rack.send({ op: 'sustain', on: false, source: 'mcp' })
    expect(rack.stateOf(TYPING_SOURCE, 62)).toEqual(['sustained'])
    keys.play(...PEDAL_UP)
    expect(rack.stateOf(TYPING_SOURCE, 62)).toEqual(['released'])
  })

  it('#29: an MCP call with no source works the default pedal, which MIDI never touches', () => {
    const rack = rackStandIn()
    const { access, midi } = setup({ send: rack.send })
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    const typing = typingOn(rack.send)
    rack.send({ op: 'sustain', on: true })
    keys.play(...PEDAL_DOWN)
    keys.play(...PEDAL_UP)
    typing.key('keydown', 'KeyA')
    typing.key('keyup', 'KeyA')
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['sustained'])
  })

  it('a typed note released under the pedal is sustained, and ends when the pedal lifts', () => {
    const rack = rackStandIn()
    const { access, midi } = setup({ send: rack.send })
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    const typing = typingOn(rack.send)
    keys.play(...PEDAL_DOWN)
    typing.key('keydown', 'KeyA')
    typing.key('keyup', 'KeyA')
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['sustained'])
    keys.play(...PEDAL_UP)
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['released'])
  })

  it('unplugging the device with its pedal down lifts it: a sustained typed note ends, and later ones release at once', () => {
    const rack = rackStandIn()
    const { access, midi } = setup({ send: rack.send })
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    const typing = typingOn(rack.send)
    keys.play(...PEDAL_DOWN)
    keys.play(...on(48))
    typing.key('keydown', 'KeyA')
    typing.key('keyup', 'KeyA')
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['sustained'])
    access.unplug(keys)
    expect(rack.stateOf('midi:1', 48)).toEqual(['released'])
    expect(rack.stateOf(TYPING_SOURCE, 60)).toEqual(['released'])
    // The bug this guards: a pedal left down forever defers every later note-off.
    typing.key('keydown', 'KeyS')
    typing.key('keyup', 'KeyS')
    expect(rack.stateOf(TYPING_SOURCE, 62)).toEqual(['released'])
  })

  it('a window blur with the pedal down lifts it too: typing releases at once afterwards', () => {
    const rack = rackStandIn()
    const { access, midi } = setup({ send: rack.send })
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    const typing = typingOn(rack.send)
    keys.play(...PEDAL_DOWN)
    midi.releaseAll()
    typing.key('keydown', 'KeyD')
    typing.key('keyup', 'KeyD')
    expect(rack.stateOf(TYPING_SOURCE, 64)).toEqual(['released'])
  })
})

describe('attachWebMidi — other controllers (MIDI learn, #93)', () => {
  it('sends any other controller as a cc on its channel, once per frame per controller, last value wins', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 74, 10)
    keys.play(0xb0, 74, 20)
    keys.play(0xb3, 74, 30) // channel 4: its own key
    keys.play(0xb0, 7, 100)
    expect(sent).toEqual([]) // nothing before the frame
    clock.tick()
    expect(sent).toEqual([
      { op: 'cc', channel: 1, controller: 74, value: 20 },
      { op: 'cc', channel: 4, controller: 74, value: 30 },
      { op: 'cc', channel: 1, controller: 7, value: 100 },
    ])
  })

  it('the wheel and the pedal stay mod and sustain: never a cc', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 1, 127)
    keys.play(0xb0, 64, 127)
    keys.play(0xb0, 123, 0)
    clock.tick()
    expect(sent.map((cmd) => cmd.op)).toEqual(['mod', 'sustain'])
  })

  it('sends only the controllers the instrument wants, when told which (a learned one, or any while a knob waits)', () => {
    const { access, midi, sent, clock, activity } = setup({
      ccWanted: (channel, controller) => channel === 1 && controller === 74,
    })
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 7, 100)
    keys.play(0xb1, 74, 1)
    keys.play(0xb0, 74, 2)
    clock.tick()
    expect(sent).toEqual([{ op: 'cc', channel: 1, controller: 74, value: 2 }])
    expect(activity()).toBe(3) // an unwanted controller is still activity
  })

  it('a detach drops a cc still waiting for its frame', () => {
    const { access, midi, sent, clock } = setup()
    const keys = access.plug(new FakeInput('in-1'))
    midi.select(null)
    keys.play(0xb0, 74, 10)
    midi.detach()
    clock.tick()
    expect(sent.some((cmd) => cmd.op === 'cc')).toBe(false)
  })
})

describe('attachWebMidi — an input with a layout of its own (the Xone:K2)', () => {
  it('never plays an ignored input, chosen or not, and plays the others', () => {
    const { access, midi, sent } = setup({ ignoreInput: (port) => port.name === 'XONE:K2' })
    const k2 = access.plug(new FakeInput('in-k2', 'XONE:K2'))
    const keys = access.plug(new FakeInput('in-keys', 'Keys'))
    midi.select(null)
    k2.play(...on(36, 127, 14))
    k2.play(0xbe, 1, 127)
    expect(sent).toEqual([])
    expect(k2.listeners.size).toBe(0)
    keys.play(...on(60))
    expect(sent).toHaveLength(1)
    // Chosen by id, it still plays nothing.
    midi.select('in-k2')
    k2.play(...on(36, 127, 14))
    expect(sent.filter((cmd) => cmd.op === 'noteOn')).toHaveLength(1)
  })

  it('still lists it as an input', () => {
    const { access, devices } = setup({ ignoreInput: () => true })
    access.plug(new FakeInput('in-k2', 'XONE:K2'))
    expect(devices.at(-1)).toEqual([{ id: 'in-k2', name: 'XONE:K2' }])
  })

  it('stops an input the moment it becomes ignored, releasing its notes, and plays it again after', () => {
    let ignored = false
    const changed = new Set<() => void>()
    const { access, midi, sent, since } = setup({
      ignoreInput: () => ignored,
      ignoreChanged: (listener) => {
        changed.add(listener)
        return () => changed.delete(listener)
      },
    })
    const k2 = access.plug(new FakeInput('in-k2', 'XONE:K2'))
    midi.select(null)
    k2.play(...on(36))
    const before = sent.length
    ignored = true
    for (const listener of [...changed]) listener()
    expect(since(before)).toEqual([{ op: 'releaseSource', source: 'midi:1' }])
    k2.play(...on(37))
    expect(since(before)).toHaveLength(1)
    ignored = false
    for (const listener of [...changed]) listener()
    k2.play(...on(38))
    expect(since(before).at(-1)).toMatchObject({ op: 'noteOn', note: 38 })
    midi.detach()
    expect(changed.size).toBe(0)
  })
})
