// @vitest-environment happy-dom
import { defaultInsertParams, defaultMixState } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror, viewStore } from '../../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../../state/instrument.js'
import { INITIAL_VIEW_STATE } from '../../state/view.js'
import { EffectsRow } from './EffectsRow.js'

/** The engine panel's effects row (#96): chips, sends readout, Mixer button, popover editor. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => defaultMixState())

let host: HTMLDivElement
let root: Root

/** The default mix with a chorus in FM's slot 0 and some send. */
function seed() {
  const base = defaultMixState()
  const chorus = { type: 'chorus', bypass: false, params: defaultInsertParams('chorus') } as const
  const mix = {
    ...base,
    inserts: { ...base.inserts, fm: [chorus, ...base.inserts.fm.slice(1)] },
    strips: { ...base.strips, fm: { ...base.strips.fm, sendReverb: 0.35, sendDelay: 0.1 } },
  }
  mirror.instrument.set({
    ...INITIAL_INSTRUMENT_STATE,
    app: { ...INITIAL_INSTRUMENT_STATE.app, mix },
  })
}

beforeEach(() => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  viewStore.set(INITIAL_VIEW_STATE)
  seed()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(EffectsRow, { engine: 'fm' })))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const chips = () => [...host.querySelectorAll<HTMLButtonElement>('.slot-chip')]
const editor = () => host.querySelector('.insert-editor') as HTMLElement | null

function pressEscape() {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  })
}

describe('EffectsRow', () => {
  it('shows the engine’s four slots as chips and its sends as a summary', () => {
    expect(chips().map((c) => c.textContent)).toEqual(['Chorus', '+Slot 2', '+Slot 3', '+Slot 4'])
    expect(host.querySelector('.effects-sends')?.textContent).toBe(
      'Reverb 35% · Delay 10% · Drive 0%',
    )
    expect(editor()).toBeNull()
  })

  it('the sends summary follows the mix', () => {
    const mix = defaultMixState()
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        app: { ...INITIAL_INSTRUMENT_STATE.app, mix },
      }),
    )
    expect(host.querySelector('.effects-sends')?.textContent).toBe(
      'Reverb 0% · Delay 0% · Drive 0%',
    )
  })

  it('the Mixer button opens the mixer on its Mix tab', () => {
    expect(viewStore.getState().panel).toBe('engine')
    const button = host.querySelector('.effects-mixer') as HTMLButtonElement
    expect(button.textContent).toBe('Mixer')
    act(() => button.click())
    expect(viewStore.getState()).toMatchObject({ panel: 'mixer', tab: 'mix' })
  })

  it('a chip opens a floating editor for its slot, and no focus moves', () => {
    act(() => chips()[0]?.click())
    expect(editor()).not.toBeNull()
    expect(editor()?.dataset.floating).toBe('true')
    expect(editor()?.dataset.engine).toBe('fm')
    expect(editor()?.dataset.slot).toBe('0')
    expect(chips()[0]?.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(document.body)
  })

  it('clicking another chip moves the editor to that slot', () => {
    act(() => chips()[0]?.click())
    act(() => chips()[2]?.click())
    expect(host.querySelectorAll('.insert-editor').length).toBe(1)
    expect(editor()?.dataset.slot).toBe('2')
    expect(chips()[0]?.getAttribute('aria-expanded')).toBe('false')
  })

  it('clicking the same chip again closes the editor', () => {
    act(() => chips()[0]?.click())
    act(() => chips()[0]?.click())
    expect(editor()).toBeNull()
    expect(chips()[0]?.getAttribute('aria-expanded')).toBe('false')
  })

  it('Escape closes the editor', () => {
    act(() => chips()[1]?.click())
    expect(editor()).not.toBeNull()
    pressEscape()
    expect(editor()).toBeNull()
  })

  it('a press outside closes the editor; a press inside does not', () => {
    act(() => chips()[0]?.click())
    const inside = editor()?.querySelector('.insert-title') as HTMLElement
    act(() => {
      inside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(editor()).not.toBeNull()
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(editor()).toBeNull()
  })

  it('pressing the open chip closes the editor and it stays closed', () => {
    act(() => chips()[0]?.click())
    const chip = chips()[0] as HTMLElement
    act(() => {
      chip.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      chip.click()
    })
    expect(editor()).toBeNull()
    expect(chips()[0]?.getAttribute('aria-expanded')).toBe('false')
  })
})
