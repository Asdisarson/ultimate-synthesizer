// @vitest-environment happy-dom
import { emptySeqSnapshot } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror } from '../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE, type InstrumentState } from '../state/instrument.js'
import { SurfaceTransport } from './SurfaceTransport.js'

/** The transport row as the surface draws it (#138): what it shows and what each touch sends. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => ({}))
let host: HTMLDivElement
let root: Root

function show(sequencer: Partial<InstrumentState['sequencer']>, booted = true) {
  act(() => {
    mirror.instrument.set({
      ...INITIAL_INSTRUMENT_STATE,
      app: { ...INITIAL_INSTRUMENT_STATE.app, booted },
      sequencer: { ...emptySeqSnapshot(), ...sequencer },
    })
  })
}

beforeEach(() => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  document.documentElement.setAttribute('data-surface', '')
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(SurfaceTransport)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.documentElement.removeAttribute('data-surface')
})

const q = <T extends Element>(selector: string) => host.querySelector<T>(selector)
const press = (el: Element | null) =>
  act(() => el?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
const lastSeq = () => invoke.mock.calls.filter(([channel]) => channel === 'sc:seq').at(-1)?.[1]

describe('Play and Stop', () => {
  it('Play sends play while stopped, and is off while SC is', () => {
    show({}, false)
    expect(q<HTMLButtonElement>('.surface-seq-play')?.disabled).toBe(true)
    show({})
    press(q('.surface-seq-play'))
    expect(lastSeq()).toEqual({ transport: { play: true } })
  })

  it('Stop sends stop while playing; it is off while stopped', () => {
    expect(q<HTMLButtonElement>('.surface-seq-stop')?.disabled).toBe(true)
    show({ playing: true })
    press(q('.surface-seq-stop'))
    expect(lastSeq()).toEqual({ transport: { stop: true } })
  })

  it('Play does not send again while playing', () => {
    show({ playing: true })
    press(q('.surface-seq-play'))
    expect(invoke).not.toHaveBeenCalled()
  })

  it('a count-in shows on the play control', () => {
    show({ playing: true, countingIn: true })
    expect(q('.surface-seq')?.getAttribute('data-state')).toBe('counting')
    expect(q('.surface-seq-play')?.textContent).toBe('Count-in')
    show({ playing: true })
    expect(q('.surface-seq-play')?.textContent).toBe('Playing')
  })
})

describe('the bank tray', () => {
  function openBank() {
    press(q('.ps-pill[data-tray="bank"]'))
  }

  it('shows sixteen slots with the live and queued one marked and the empty ones dim', () => {
    show({ playing: true, current: 2, queued: 9 })
    openBank()
    const slots = [...host.querySelectorAll<HTMLElement>('.surface-seq-slot')]
    expect(slots).toHaveLength(16)
    expect(slots[2]?.dataset.live).toBe('true')
    expect(slots[9]?.dataset.queued).toBe('true')
    expect(slots[0]?.dataset.empty).toBe('true')
    expect(q('.ps-pill[data-tray="bank"]')?.textContent).toContain('3 → 10')
  })

  it('a tap queues; the queued slot tapped again cancels', () => {
    show({ playing: true, current: 0, queued: null })
    openBank()
    press(host.querySelectorAll('.surface-seq-slot')[4] ?? null)
    expect(lastSeq()).toEqual({ transport: { queue: 4 } })
    show({ playing: true, current: 0, queued: 4 })
    press(host.querySelectorAll('.surface-seq-slot')[4] ?? null)
    expect(lastSeq()).toEqual({ transport: { queue: null } })
  })

  it('while stopped a tap chooses', () => {
    openBank()
    press(host.querySelectorAll('.surface-seq-slot')[6] ?? null)
    expect(lastSeq()).toEqual({ transport: { queue: 6 } })
  })

  it('the pill opens and closes the tray, and a press outside closes it', () => {
    openBank()
    expect(q('.surface-seq-tray')).not.toBeNull()
    press(q('.ps-pill[data-tray="bank"]'))
    expect(q('.surface-seq-tray')).toBeNull()
    openBank()
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(q('.surface-seq-tray')).toBeNull()
  })
})

describe('the track mutes tray', () => {
  it('is labelled steps only, with the eleven tracks', () => {
    press(q('.ps-pill[data-tray="mutes"]'))
    expect(q('.surface-seq-tray h2')?.textContent).toBe('Track mutes (steps only)')
    expect(host.querySelectorAll('.surface-seq-mute')).toHaveLength(11)
  })

  it('a tap mutes a track, and unmutes a muted one', () => {
    press(q('.ps-pill[data-tray="mutes"]'))
    const fm = () => q<HTMLElement>('.surface-seq-mute[aria-label^="FM"]')
    press(fm())
    expect(lastSeq()).toEqual({ mutes: { fm: true } })
    show({ mutes: { ...emptySeqSnapshot().mutes, fm: true } })
    expect(fm()?.dataset.muted).toBe('true')
    expect(q('.ps-pill[data-tray="mutes"]')?.textContent).toContain('1 muted')
    press(fm())
    expect(lastSeq()).toEqual({ mutes: { fm: false } })
  })
})
