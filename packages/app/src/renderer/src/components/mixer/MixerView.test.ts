// @vitest-environment happy-dom
import { defaultMixState, ENGINES } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror, viewStore } from '../../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../../state/instrument.js'
import { INITIAL_VIEW_STATE } from '../../state/view.js'
import { MixerView } from './MixerView.js'

/** The mixer view (#96): tabs, the strip rows, returns, master, modulation, macros. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => defaultMixState())

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  viewStore.set(INITIAL_VIEW_STATE)
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(MixerView)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const mixer = () => host.querySelector('.mixer') as HTMLElement
const strips = () => [...host.querySelectorAll<HTMLElement>('.mixer-strip')]
const strip = (engine: string) =>
  host.querySelector(`.mixer-strip[data-engine="${engine}"]`) as HTMLElement
const tab = (id: string) => host.querySelector(`.mixer-tabs [data-tab="${id}"]`) as HTMLElement
const editors = () => host.querySelectorAll('.insert-editor')

describe('MixerView', () => {
  it('opens on the Mix tab: a strip per engine in rail order, three returns, one master, the macro bank', () => {
    expect(mixer().dataset.tab).toBe('mix')
    expect(strips().map((row) => row.dataset.engine)).toEqual(ENGINES.map((engine) => engine.id))
    expect(strips()).toHaveLength(ENGINES.length)
    expect(
      [...host.querySelectorAll<HTMLElement>('.mixer-return')].map((row) => row.dataset.return),
    ).toEqual(['reverb', 'delay', 'drive'])
    expect(host.querySelectorAll('.mixer-master')).toHaveLength(1)
    expect(host.querySelectorAll('.macro-bank .param')).toHaveLength(8)
    expect(host.querySelector('.mod-row')).toBeNull()
  })

  it('each strip has four chips, four knobs (three sends and the pan), a level fader and M/S buttons', () => {
    for (const row of strips()) {
      expect(row.querySelectorAll('.slot-chip')).toHaveLength(4)
      expect(row.querySelectorAll('.mixer-knobs .param')).toHaveLength(4)
      expect(row.querySelectorAll('input[type="range"]')).toHaveLength(1)
      expect(row.querySelectorAll('.mixer-ms button')).toHaveLength(2)
    }
  })

  it('the Modulation tab switches data-tab to mod and shows the source rows', () => {
    expect(tab('mix').getAttribute('aria-pressed')).toBe('true')
    act(() => tab('mod').click())
    expect(mixer().dataset.tab).toBe('mod')
    expect(tab('mod').getAttribute('aria-pressed')).toBe('true')
    expect(viewStore.getState().tab).toBe('mod')
    expect(host.querySelector('.mixer-strip')).toBeNull()
    const sources = [...host.querySelectorAll<HTMLElement>('.mod-row')].map((r) => r.dataset.source)
    expect(sources).toHaveLength(6)
    expect(sources.at(-1)).toBe('macro')
    expect(new Set(sources).size).toBe(6)
    // The macro bank stays under both tabs.
    expect(host.querySelectorAll('.macro-bank .param')).toHaveLength(8)
    act(() => tab('mix').click())
    expect(mixer().dataset.tab).toBe('mix')
    expect(strips()).toHaveLength(ENGINES.length)
  })

  it('the Buses tab (#190): a row of four slots for each return and the master; a pick puts an insert on the master through the mix request', () => {
    act(() => tab('bus').click())
    expect(mixer().dataset.tab).toBe('bus')
    const chains = [...host.querySelectorAll<HTMLElement>('.bus-chain')]
    expect(chains.map((chain) => chain.dataset.chain)).toEqual([
      'reverb',
      'delay',
      'drive',
      'master',
    ])
    for (const chain of chains) expect(chain.querySelectorAll('.slot-chip')).toHaveLength(4)
    const master = chains[3] as HTMLElement
    act(() => (master.querySelector('.slot-chip') as HTMLButtonElement).click())
    const select = master.querySelector('.insert-editor select') as HTMLSelectElement
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    invoke.mockClear()
    act(() => {
      setter?.call(select, 'drive')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(invoke.mock.calls).toEqual([
      ['sc:mix', { action: 'set', inserts: { master: [{ slot: 0, type: 'drive' }] } }],
    ])
  })

  it('the delay row: Freeze toggles, Brake is held (down sends it on, up or a lost pointer sends it off, once) (#185, #186)', () => {
    const row = host.querySelector('.mixer-return[data-return="delay"]') as HTMLElement
    const freeze = row.querySelector('[data-delay="freeze"]') as HTMLButtonElement
    const brake = row.querySelector('[data-delay="brake"]') as HTMLButtonElement
    expect(freeze.getAttribute('aria-pressed')).toBe('false')
    expect(brake.getAttribute('aria-pressed')).toBe('false')
    act(() => freeze.click())
    const pointer = (type: string) =>
      act(() => {
        brake.dispatchEvent(new Event(type, { bubbles: true }))
      })
    pointer('pointerdown')
    pointer('pointerup')
    // Already let go: a lost capture after the up sends nothing more.
    pointer('lostpointercapture')
    pointer('pointerdown')
    pointer('pointercancel')
    expect(invoke.mock.calls).toEqual([
      ['sc:mix', { action: 'set', returns: { delay: { freeze: true } } }],
      ['sc:mix', { action: 'set', returns: { delay: { brake: true } } }],
      ['sc:mix', { action: 'set', returns: { delay: { brake: false } } }],
      ['sc:mix', { action: 'set', returns: { delay: { brake: true } } }],
      ['sc:mix', { action: 'set', returns: { delay: { brake: false } } }],
    ])
  })

  it('a strip’s M and S buttons send the mute and solo sets', () => {
    const mute = strip('fm').querySelector('[data-tone="mute"]') as HTMLButtonElement
    const solo = strip('fm').querySelector('[data-tone="solo"]') as HTMLButtonElement
    expect(mute.getAttribute('aria-pressed')).toBe('false')
    act(() => mute.click())
    act(() => solo.click())
    expect(invoke.mock.calls).toEqual([
      ['sc:mix', { action: 'set', strips: { fm: { mute: true } } }],
      ['sc:mix', { action: 'set', strips: { fm: { solo: true } } }],
    ])
  })

  it('a muted strip is marked and its M button is pressed', () => {
    const base = defaultMixState()
    const mix = { ...base, strips: { ...base.strips, fm: { ...base.strips.fm, mute: true } } }
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        app: { ...INITIAL_INSTRUMENT_STATE.app, mix },
      }),
    )
    expect(strip('fm').dataset.muted).toBe('true')
    expect(strip('fm').querySelector('[data-tone="mute"]')?.getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(strip('subtractive').dataset.muted).toBeUndefined()
  })

  it('a chip opens one inline editor under its row; the same chip, or ×, closes it', () => {
    const chip = (engine: string, slot: number) =>
      strip(engine).querySelectorAll<HTMLElement>('.slot-chip')[slot] as HTMLElement
    act(() => chip('fm', 1).click())
    expect(editors()).toHaveLength(1)
    const editor = editors()[0] as HTMLElement
    expect(editor.dataset.engine).toBe('fm')
    expect(editor.dataset.slot).toBe('1')
    expect(editor.dataset.floating).toBeUndefined()
    expect(strip('fm').nextElementSibling?.classList.contains('mixer-expand')).toBe(true)
    expect(chip('fm', 1).getAttribute('aria-expanded')).toBe('true')

    // Another chip, in another row, takes it over: only one is ever open.
    act(() => chip('fm', 2).click())
    expect(editors()).toHaveLength(1)
    expect((editors()[0] as HTMLElement).dataset.slot).toBe('2')
    act(() => chip('subtractive', 0).click())
    expect(editors()).toHaveLength(1)
    expect((editors()[0] as HTMLElement).dataset.engine).toBe('subtractive')

    act(() => chip('subtractive', 0).click())
    expect(editors()).toHaveLength(0)

    act(() => chip('fm', 0).click())
    expect(editors()).toHaveLength(1)
    act(() => (host.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click())
    expect(editors()).toHaveLength(0)
  })

  it('Escape closes the open editor (it is the topmost layer)', () => {
    act(() => strip('fm').querySelector<HTMLElement>('.slot-chip')?.click())
    expect(editors()).toHaveLength(1)
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(editors()).toHaveLength(0)
  })

  it('Escape disarms a macro waiting for a controller', () => {
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        rack: { midiLearn: { mappings: [], learning: { kind: 'macro', index: 0 } } } as never,
      }),
    )
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(invoke).toHaveBeenCalledWith('sc:engine', { op: 'learn', target: null }, undefined)
  })
})
