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
