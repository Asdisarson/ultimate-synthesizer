import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { connectWebMidi, type MidiStatus, type WebMidiLifecycle } from './use-web-midi.js'
import type { MidiAccessLike, MidiPortLike } from './web-midi.js'

type MessageListener = (event: { readonly data: ArrayLike<number> | null }) => void
type StateListener = (event: { readonly port: MidiPortLike | null }) => void

function fakeAccess() {
  const listeners = new Set<MessageListener>()
  const stateListeners = new Set<StateListener>()
  const port: MidiPortLike = {
    id: 'in-1',
    name: 'Keys',
    type: 'input',
    state: 'connected',
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  }
  const access: MidiAccessLike = {
    inputs: { values: () => [port].values() },
    addEventListener: (_type, listener) => stateListeners.add(listener),
    removeEventListener: (_type, listener) => stateListeners.delete(listener),
  }
  const play = (...bytes: number[]) => {
    for (const listener of [...listeners]) listener({ data: bytes })
  }
  return { access, listeners, stateListeners, play }
}

function setup(overrides: Partial<WebMidiLifecycle> = {}) {
  const midi = fakeAccess()
  const target = new EventTarget()
  const sent: EngineCommandInput[] = []
  const statuses: [MidiStatus, string | null][] = []
  let hidden = false
  let selected: string | null | undefined = null
  const selectionListeners = new Set<() => void>()
  const request = vi.fn(async (_opts: { sysex: boolean }) => midi.access)
  const detach = connectWebMidi({
    request,
    target,
    isHidden: () => hidden,
    selection: {
      get: () => selected,
      subscribe: (listener) => {
        selectionListeners.add(listener)
        return () => selectionListeners.delete(listener)
      },
    },
    send: (cmd) => sent.push(cmd),
    onStatus: (status, reason) => statuses.push([status, reason]),
    ...overrides,
  })
  return {
    midi,
    target,
    sent,
    statuses,
    request,
    detach,
    selectionListeners,
    setHidden: (value: boolean) => {
      hidden = value
    },
    select: (value: string | null | undefined) => {
      selected = value
      for (const listener of [...selectionListeners]) listener()
    },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('connectWebMidi', () => {
  it('asks for Web MIDI without SysEx — never with it', async () => {
    const { request } = setup()
    await settle()
    expect(request).toHaveBeenCalledExactlyOnceWith({ sysex: false })
  })

  it('reports pending, then ready, and plays the saved input', async () => {
    const { midi, sent, statuses } = setup()
    expect(statuses).toEqual([['pending', null]])
    await settle()
    expect(statuses.at(-1)).toEqual(['ready', null])
    midi.play(0x90, 60, 100)
    expect(sent).toEqual([{ op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' }])
  })

  it('reports Web MIDI missing as unavailable', async () => {
    const { statuses } = setup({ request: undefined })
    await settle()
    expect(statuses.at(-1)).toEqual(['unavailable', 'Web MIDI is not available'])
  })

  it('reports a refused request (permission denied) as unavailable, with its reason', async () => {
    const { statuses } = setup({
      request: async () => {
        throw new Error('Permission denied')
      },
    })
    await settle()
    expect(statuses.at(-1)).toEqual(['unavailable', 'Permission denied'])
  })

  it('plays nothing while the saved input is unknown, and follows a new choice', async () => {
    const { midi, sent, select } = setup()
    select(undefined)
    await settle()
    midi.play(0x90, 60, 100)
    expect(sent).toEqual([])
    select('in-1')
    midi.play(0x90, 61, 100)
    expect(sent).toEqual([{ op: 'noteOn', note: 61, velocity: 100, source: 'midi:1' }])
    select('in-other')
    expect(sent.at(-1)).toEqual({ op: 'releaseSource', source: 'midi:1' })
  })

  it('a window blur releases what MIDI holds (stuck-note safety)', async () => {
    const { midi, target, sent } = setup()
    await settle()
    midi.play(0x90, 60, 100)
    midi.play(0xb0, 64, 127)
    target.dispatchEvent(new Event('blur'))
    expect(sent.slice(-2)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false, source: 'midi' },
    ])
  })

  it('the page going hidden releases too; becoming visible does not', async () => {
    const { midi, target, sent, setHidden } = setup()
    await settle()
    midi.play(0x90, 60, 100)
    target.dispatchEvent(new Event('visibilitychange'))
    expect(sent).toHaveLength(1)
    setHidden(true)
    target.dispatchEvent(new Event('visibilitychange'))
    expect(sent.at(-1)).toEqual({ op: 'releaseSource', source: 'midi:1' })
  })

  it('hands typing a flush of the wheel values waiting for the frame, and takes it back on detach (#163)', async () => {
    const registered: { flush: (() => void) | null } = { flush: null }
    // A frame that never comes: only the flush sends what waits.
    const frames = { request: () => 1, cancel: () => {} }
    const { midi, sent, detach } = setup({
      frames,
      wheels: {
        register: (flush) => {
          registered.flush = flush
          return () => {
            registered.flush = null
          }
        },
      },
    })
    await settle()
    midi.play(0xb0, 1, 127)
    expect(sent).toEqual([])
    registered.flush?.()
    expect(sent).toEqual([{ op: 'mod', value: 1 }])
    detach()
    expect(registered.flush).toBeNull()
  })

  it('detach releases, and removes every listener it added', async () => {
    const { midi, target, sent, detach, selectionListeners } = setup()
    await settle()
    midi.play(0x90, 60, 100)
    detach()
    expect(sent.at(-1)).toEqual({ op: 'releaseSource', source: 'midi:1' })
    expect(midi.listeners.size).toBe(0)
    expect(midi.stateListeners.size).toBe(0)
    expect(selectionListeners.size).toBe(0)
    const count = sent.length
    target.dispatchEvent(new Event('blur'))
    midi.play(0x90, 62, 100)
    expect(sent).toHaveLength(count)
  })

  it('detached before access arrives (StrictMode’s first mount): never plays', async () => {
    const { midi, sent, detach, statuses } = setup()
    detach()
    await settle()
    midi.play(0x90, 60, 100)
    expect(sent).toEqual([])
    expect(midi.stateListeners.size).toBe(0)
    expect(statuses).toEqual([['pending', null]])
  })
})

describe('connectWebMidi: MIDI clock in (#55)', () => {
  function clockSetup(source: 'internal' | 'midi') {
    const handshake = vi.fn(async (_page: unknown) => {})
    const follow = vi.fn((_update: unknown) => {})
    let current: 'internal' | 'midi' = source
    const listeners = new Set<() => void>()
    const ctx = setup({
      clock: {
        source: {
          get: () => current,
          subscribe: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        },
        send: { handshake, follow },
      },
    })
    const setSource = (next: 'internal' | 'midi') => {
      current = next
      for (const listener of [...listeners]) listener()
    }
    return { ...ctx, handshake, follow, setSource, sourceListeners: listeners }
  }

  it('sends no clock IPC while the source is internal; the notes play as ever', async () => {
    const ctx = clockSetup('internal')
    await settle()
    for (let i = 0; i < 30; i += 1) ctx.midi.play(0xf8)
    ctx.midi.play(0xfa)
    ctx.midi.play(0x90, 60, 100)
    await settle()
    expect(ctx.handshake).not.toHaveBeenCalled()
    expect(ctx.follow).not.toHaveBeenCalled()
    expect(ctx.sent).toEqual([{ op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' }])
  })

  it('on midi it handshakes and follows the input’s clock, and stops on detach', async () => {
    const ctx = clockSetup('midi')
    await settle()
    expect(ctx.handshake).toHaveBeenCalled()
    for (let i = 0; i < 30; i += 1) ctx.midi.play(0xf8)
    expect(ctx.follow).toHaveBeenCalled()
    ctx.detach()
    expect(ctx.sourceListeners.size).toBe(0)
    expect(ctx.midi.listeners.size).toBe(0)
  })
})

describe('connectWebMidi: MIDI clock out on pagehide (#134)', () => {
  it('sends a Stop to the output when the page goes, if a run is sounding', async () => {
    const midi = fakeAccess()
    const sentBytes: number[] = []
    const output = {
      id: 'o1',
      name: 'Bus',
      type: 'output',
      state: 'connected',
      send: (data: readonly number[]) => {
        sentBytes.push(data[0] ?? -1)
      },
    }
    const access: MidiAccessLike = { ...midi.access, outputs: { values: () => [output].values() } }
    const target = new EventTarget()
    const detach = connectWebMidi({
      request: async () => access,
      target,
      isHidden: () => false,
      selection: { get: () => null, subscribe: () => () => {} },
      send: () => {},
      clockOut: {
        selection: { get: () => 'o1', subscribe: () => () => {} },
        source: { get: () => 'internal' as const, subscribe: () => () => {} },
        // Beat 0 falls just ahead: a Start is due within the horizon.
        grid: {
          get: () => ({
            running: true,
            bpm: 120,
            anchorMs: performance.now() + 20,
            anchorBeat: 0,
            epoch: 0,
          }),
          subscribe: () => () => {},
        },
        handshake: async () => {},
      },
    })
    await settle()
    expect(sentBytes[0]).toBe(0xfa)
    target.dispatchEvent(new Event('pagehide'))
    expect(sentBytes.at(-1)).toBe(0xfc)
    detach()
  })
})
