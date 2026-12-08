import {
  DEFAULT_PERFORMANCE,
  defaultMixState,
  ENGINE_IDS,
  emptySeqSnapshot,
  getEngine,
} from '@usyn/sc-core/engines'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flatPanelParams } from '../lib/panel-layout.js'
import { attachXoneK2, K2_IDLE, K2_TOUCH_MS, type K2Status, k2Place } from './k2-controller.js'
import type { K2Action, K2View } from './k2-layout.js'
import type { MidiAccessLike, MidiOutputLike, MidiPortLike } from './web-midi.js'

type MessageListener = (event: { readonly data: ArrayLike<number> | null }) => void
type StateListener = (event: { readonly port: MidiPortLike | null }) => void

class FakeInput implements MidiPortLike {
  readonly type = 'input'
  state = 'connected'
  readonly listeners = new Set<MessageListener>()
  constructor(
    readonly id: string,
    readonly name: string,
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

class FakeOutput implements MidiOutputLike {
  readonly type = 'output'
  state = 'connected'
  sent: number[][] = []
  constructor(
    readonly id: string,
    readonly name: string,
  ) {}
  send(data: readonly number[], timestamp?: number): void {
    // An LED is never scheduled.
    expect(timestamp).toBeUndefined()
    this.sent.push([...data])
  }
  /** What was sent since the last call. */
  take(): number[][] {
    const sent = this.sent
    this.sent = []
    return sent
  }
}

class FakeAccess implements MidiAccessLike {
  readonly ins = new Map<string, FakeInput>()
  readonly outs = new Map<string, FakeOutput>()
  readonly stateListeners = new Set<StateListener>()
  readonly inputs = { values: () => this.ins.values() }
  readonly outputs = { values: () => this.outs.values() }
  addEventListener(_type: 'statechange', listener: StateListener): void {
    this.stateListeners.add(listener)
  }
  removeEventListener(_type: 'statechange', listener: StateListener): void {
    this.stateListeners.delete(listener)
  }
  changed(): void {
    for (const listener of [...this.stateListeners]) listener({ port: null })
  }
}

function watched<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    listeners,
  }
}

const baseView = (): K2View => ({
  strips: defaultMixState().strips,
  macros: [0, 0, 0, 0, 0, 0, 0, 0],
  activeEngine: ENGINE_IDS[0],
  masterVolumeDb: 0,
  seq: emptySeqSnapshot(),
  clock: { bpm: 120, internal: true },
  params: Object.fromEntries(getEngine(ENGINE_IDS[0]).params.map((p) => [p.id, p.default])),
  perform: { performance: DEFAULT_PERFORMANCE, transpose: 0 },
  hold: false,
  octave: 4,
  slices: 0,
})

function setup(
  opts: { plugged?: boolean; setting?: { on: boolean; channel: number } | undefined } = {},
) {
  const access = new FakeAccess()
  const input = new FakeInput('in-k2', 'XONE:K2')
  const output = new FakeOutput('out-k2', 'XONE:K2')
  const keys = new FakeInput('in-keys', 'Keystation')
  const other = new FakeOutput('out-iac', 'IAC Driver Bus 1')
  access.ins.set(keys.id, keys)
  access.outs.set(other.id, other)
  if (opts.plugged !== false) {
    access.ins.set(input.id, input)
    access.outs.set(output.id, output)
  }
  const setting = watched('setting' in opts ? opts.setting : { on: true, channel: 15 })
  const view = watched(baseView())
  const actions: K2Action[] = []
  const statuses: K2Status[] = []
  const onChannel = vi.fn()
  const onActivity = vi.fn()
  const k2 = attachXoneK2({
    access,
    setting,
    onChannel,
    view,
    act: (action) => actions.push(action),
    onStatus: (status) => statuses.push(status),
    onActivity,
  })
  return {
    access,
    input,
    output,
    keys,
    other,
    setting,
    view,
    actions,
    statuses,
    onChannel,
    onActivity,
    k2,
  }
}

const ons = (sent: number[][]) => sent.filter((bytes) => (bytes[0] ?? 0) >> 4 === 0x9)
const offs = (sent: number[][]) => sent.filter((bytes) => (bytes[0] ?? 0) >> 4 === 0x8)

/** Shift + Layer: the next mode. */
function nextMode(input: FakeInput): void {
  input.play(0x9e, 15, 127)
  input.play(0x9e, 12, 127)
  input.play(0x8e, 12, 0)
  input.play(0x8e, 15, 0)
}

describe('attachXoneK2', () => {
  it('takes a connected K2: puts every LED out, then lights the picture, on its channel', () => {
    const { output, input, statuses } = setup()
    const sent = output.take()
    // 34 LEDs in three colours, put out before anything is lit.
    expect(offs(sent)).toHaveLength(102)
    expect(sent.findIndex((bytes) => bytes[0] === 0x9e)).toBe(102)
    // Param page one on the first encoder, the active engine on the first button, pattern 1 live.
    expect(ons(sent)).toEqual([
      [0x9e, 52 + 72, 127],
      [0x9e, 48 + 72, 127],
      [0x9e, 36 + 72, 127],
      // Shift shows the mode: Engine, the one a K2 starts in.
      [0x9e, 15 + 4, 127],
    ])
    expect(input.listeners.size).toBe(1)
    expect(statuses.at(-1)).toMatchObject({ active: true, page: 0, mode: 'engine' })
  })

  it('never writes to another output or listens to another input', () => {
    const { other, keys } = setup()
    expect(other.sent).toEqual([])
    expect(keys.listeners.size).toBe(0)
  })

  it('runs a control through the layout and sends what it asks for', () => {
    const { input, actions, onActivity } = setup()
    input.play(0x9e, 49, 127)
    expect(actions).toEqual([{ type: 'select', engine: ENGINE_IDS[1] }])
    expect(onActivity).toHaveBeenCalledTimes(1)
  })

  it('sends only the LEDs that changed, the old colour’s note off first', () => {
    const { output, view } = setup()
    output.take()
    const seq = { ...emptySeqSnapshot(), playing: true, queued: 3 }
    view.set({ ...baseView(), seq })
    expect(output.take()).toEqual([
      [0x9e, 39 + 36, 127],
      [0x9e, 12 + 8, 127],
    ])
    view.set({ ...baseView(), seq: { ...seq, countingIn: true } })
    expect(output.take()).toEqual([
      [0x8e, 12 + 8, 0],
      [0x9e, 12 + 4, 127],
    ])
    // The same picture again sends nothing.
    view.set({ ...baseView(), seq: { ...seq, countingIn: true } })
    expect(output.take()).toEqual([])
  })

  it('redraws at once for the page and Shift, which are its own', () => {
    const { input, output, statuses } = setup()
    // Engine to Perform to Mixer: the strips' pages are Mixer mode's.
    for (let step = 0; step < 2; step++) nextMode(input)
    output.take()
    input.play(0xbe, 20, 1)
    const sent = output.take()
    expect(sent).toContainEqual([0x8e, 52 + 72, 0])
    expect(sent).toContainEqual([0x9e, 53 + 72, 127])
    expect(statuses.at(-1)).toMatchObject({ page: 1, strips: ENGINE_IDS.slice(4, 8) })
    input.play(0x9e, 15, 127)
    // Shift held: the second pad shows its track, not muted.
    expect(output.take()).toContainEqual([0x9e, 37 + 72, 127])
    input.play(0x8e, 15, 0)
    expect(output.take()).toContainEqual([0x8e, 37 + 72, 0])
  })

  it('follows the K2 to the channel it sends on, and moves the LEDs there', () => {
    const { input, output, onChannel, setting } = setup()
    output.take()
    input.play(0x92, 49, 127)
    expect(onChannel).toHaveBeenCalledWith(3)
    const sent = output.take()
    // Dark on the old channel, dark then lit on the new one.
    expect(offs(sent).filter((bytes) => bytes[0] === 0x8e)).toHaveLength(102)
    expect(offs(sent).filter((bytes) => bytes[0] === 0x82)).toHaveLength(102)
    expect(ons(sent).every((bytes) => bytes[0] === 0x92)).toBe(true)
    // The saved setting catching up changes nothing more.
    setting.set({ on: true, channel: 3 })
    expect(output.take()).toEqual([])
    input.play(0x92, 49, 0)
    expect(onChannel).toHaveBeenCalledTimes(1)
  })

  it('takes nothing before the settings load, then takes the K2', () => {
    const { input, output, setting, statuses } = setup({ setting: undefined })
    expect(input.listeners.size).toBe(0)
    expect(output.sent).toEqual([])
    expect(statuses.at(-1)?.active ?? false).toBe(false)
    setting.set({ on: true, channel: 15 })
    expect(input.listeners.size).toBe(1)
    expect(ons(output.take())).toHaveLength(4)
  })

  it('reports the mode and the params Engine mode holds, and follows the active engine', () => {
    const { input, view, statuses } = setup()
    // A K2 starts in Engine mode: its pots and encoders on the active engine's params.
    const first = statuses.at(-1)
    expect(first).toMatchObject({ mode: 'engine', paramPage: 0 })
    expect(first?.params).toHaveLength(16)
    const other = ENGINE_IDS[1]
    view.set({
      ...baseView(),
      activeEngine: other,
      params: Object.fromEntries(getEngine(other).params.map((p) => [p.id, p.default])),
    })
    expect(statuses.at(-1)?.params).not.toEqual(first?.params)
    expect(k2Place(statuses.at(-1) as K2Status)).toMatch(/^Engine mode, params page 1 of \d$/)
    nextMode(input)
    expect(statuses.at(-1)).toMatchObject({ mode: 'perform', params: [] })
    nextMode(input)
    expect(statuses.at(-1)).toMatchObject({ mode: 'mixer', params: [] })
    nextMode(input)
    expect(statuses.at(-1)).toMatchObject({ mode: 'engine' })
  })

  it('ends the notes its pads hold when the K2 is let go', () => {
    const { input, setting, actions } = setup()
    // Engine to Perform, where the matrix plays.
    nextMode(input)
    input.play(0x9e, 24, 127)
    expect(actions.at(-1)).toMatchObject({ type: 'note', on: true })
    setting.set({ on: false, channel: 15 })
    expect(actions.at(-1)).toEqual({ type: 'releaseNotes' })
  })

  it('lets the K2 go when the setting goes off: LEDs out, nothing read', () => {
    const { input, output, setting, actions, statuses } = setup()
    output.take()
    setting.set({ on: false, channel: 15 })
    const sent = output.take()
    expect(offs(sent)).toHaveLength(102)
    expect(ons(sent)).toEqual([])
    expect(input.listeners.size).toBe(0)
    expect(statuses.at(-1)).toMatchObject({ active: false })
    input.play(0x9e, 49, 127)
    expect(actions).toEqual([])
  })

  it('takes a K2 plugged in later, and lets go of one unplugged without writing to it', () => {
    const { access, input, output, statuses } = setup({ plugged: false })
    expect(statuses.at(-1)?.active ?? false).toBe(false)
    access.ins.set(input.id, input)
    access.outs.set(output.id, output)
    access.changed()
    expect(input.listeners.size).toBe(1)
    expect(ons(output.take())).toHaveLength(4)
    expect(statuses.at(-1)).toMatchObject({ active: true })
    input.state = 'disconnected'
    output.state = 'disconnected'
    access.changed()
    expect(output.take()).toEqual([])
    expect(input.listeners.size).toBe(0)
    expect(statuses.at(-1)).toMatchObject({ active: false })
    // Back again: the whole picture, from dark.
    input.state = 'connected'
    output.state = 'connected'
    access.changed()
    const sent = output.take()
    expect(offs(sent)).toHaveLength(102)
    expect(ons(sent)).toHaveLength(4)
  })

  it('works a K2 whose output is not there: the controls still drive, nothing is lit', () => {
    const { access, input, output, actions } = setup({ plugged: false })
    access.ins.set(input.id, input)
    access.changed()
    input.play(0x9e, 49, 127)
    expect(actions).toHaveLength(1)
    expect(output.sent).toEqual([])
  })

  it('survives an output that throws on send', () => {
    const { input, output, actions } = setup()
    output.send = () => {
      throw new Error('InvalidStateError')
    }
    expect(() => input.play(0xbe, 20, 1)).not.toThrow()
    input.play(0x9e, 49, 127)
    expect(actions).toHaveLength(1)
  })

  it('puts the LEDs out on release and on detach, and hears nothing after', () => {
    const { access, input, output, setting, view, actions, k2 } = setup()
    output.take()
    k2.release()
    expect(offs(output.take())).toHaveLength(102)
    // A late event from main must not light a K2 the closing window leaves behind.
    view.set({ ...baseView(), seq: { ...emptySeqSnapshot(), playing: true } })
    expect(output.take()).toEqual([])
    k2.detach()
    expect(output.take()).toEqual([])
    expect(input.listeners.size).toBe(0)
    expect(access.stateListeners.size).toBe(0)
    expect(setting.listeners.size).toBe(0)
    expect(view.listeners.size).toBe(0)
    input.play(0x9e, 49, 127)
    expect(actions).toEqual([])
  })
})

describe('the control just turned', () => {
  afterEach(() => vi.useRealTimers())

  const fifth = () => {
    const param = flatPanelParams(getEngine(ENGINE_IDS[0]))[4]
    if (!param) throw new Error('no fifth param')
    return param
  }

  it('is idle while nothing is turned', () => {
    expect(K2_IDLE.touch).toBeNull()
    const { statuses } = setup()
    expect(statuses.at(-1)?.touch).toBeNull()
  })

  it('names the control a message holds, and clears it a moment after the last one', () => {
    vi.useFakeTimers()
    const { input, statuses } = setup()
    const count = statuses.length
    // The first top encoder, one click clockwise.
    input.play(0xbe, 0, 1)
    expect(statuses).toHaveLength(count + 1)
    expect(statuses.at(-1)?.touch).toEqual({
      target: {
        kind: 'param',
        engine: ENGINE_IDS[0],
        id: flatPanelParams(getEngine(ENGINE_IDS[0]))[0]?.id,
      },
      waiting: false,
    })
    vi.advanceTimersByTime(K2_TOUCH_MS - 1)
    expect(statuses).toHaveLength(count + 1)
    // The clear is one emit.
    vi.advanceTimersByTime(1)
    expect(statuses).toHaveLength(count + 2)
    expect(statuses.at(-1)?.touch).toBeNull()
    vi.advanceTimersByTime(10_000)
    expect(statuses).toHaveLength(count + 2)
  })

  it('says a pot is waiting until it catches the param, and tells nothing twice', () => {
    vi.useFakeTimers()
    const { input, view, statuses } = setup()
    const param = fifth()
    view.set({ ...baseView(), params: { ...baseView().params, [param.id]: param.min } })
    const count = statuses.length
    input.play(0xbe, 4, 127)
    expect(statuses.at(-1)?.touch).toMatchObject({
      target: { kind: 'param', id: param.id },
      waiting: true,
    })
    input.play(0xbe, 4, 126)
    expect(statuses).toHaveLength(count + 1)
    input.play(0xbe, 4, 0)
    expect(statuses.at(-1)?.touch).toMatchObject({ waiting: false })
    expect(statuses).toHaveLength(count + 2)
  })

  it('restarts the window on every message', () => {
    vi.useFakeTimers()
    const { input, statuses } = setup()
    input.play(0xbe, 0, 1)
    vi.advanceTimersByTime(K2_TOUCH_MS - 200)
    input.play(0xbe, 0, 1)
    vi.advanceTimersByTime(K2_TOUCH_MS - 200)
    expect(statuses.at(-1)?.touch).not.toBeNull()
    vi.advanceTimersByTime(200)
    expect(statuses.at(-1)?.touch).toBeNull()
  })

  it('is not set by a switch, the page encoder or a pot over nothing', () => {
    vi.useFakeTimers()
    const { input, statuses } = setup()
    input.play(0x9e, 49, 127)
    input.play(0xbe, 20, 1)
    expect(statuses.at(-1)?.touch).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('names a fader’s strip in the mixer’s words', () => {
    vi.useFakeTimers()
    const { input, statuses } = setup()
    input.play(0xbe, 16, 127)
    expect(statuses.at(-1)?.touch).toEqual({
      target: { kind: 'strip', engine: ENGINE_IDS[0], control: 'levelDb' },
      // The strip is at 0 dB and the fader's first word is the top: not there yet.
      waiting: true,
    })
  })

  it('clears the timer when the K2 goes away, on release and on detach', () => {
    vi.useFakeTimers()
    const first = setup()
    first.input.play(0xbe, 0, 1)
    expect(vi.getTimerCount()).toBe(1)
    first.k2.release()
    expect(vi.getTimerCount()).toBe(0)
    first.k2.detach()
    const second = setup()
    second.input.play(0xbe, 0, 1)
    second.k2.detach()
    expect(vi.getTimerCount()).toBe(0)
    const count = second.statuses.length
    vi.advanceTimersByTime(K2_TOUCH_MS * 2)
    expect(second.statuses).toHaveLength(count)
  })

  it('forgets it when the input is unplugged', () => {
    vi.useFakeTimers()
    const { access, input, statuses } = setup()
    input.play(0xbe, 0, 1)
    access.ins.delete(input.id)
    access.changed()
    expect(statuses.at(-1)).toMatchObject({ active: false, touch: null })
    expect(vi.getTimerCount()).toBe(0)
  })
})
