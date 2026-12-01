// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror } from '../../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../../state/instrument.js'
import { MacroBank } from './MacroBank.js'

/** The eight macro knobs (#96) and their MIDI learn menu (#93). */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => ({}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(MacroBank)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const params = () => [...host.querySelectorAll<HTMLElement>('.param')]
const menu = () => host.querySelector('.knob-menu')

function rightClick(index: number) {
  const knob = params()[index]?.querySelector('.knob') as HTMLElement
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  act(() => {
    knob.dispatchEvent(event)
  })
  return event
}

function pressEscape() {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  })
}

describe('MacroBank', () => {
  it('shows eight knobs labelled M1 to M8, none mapped', () => {
    expect(params().map((p) => p.querySelector('.param-label')?.textContent)).toEqual([
      'M1',
      'M2',
      'M3',
      'M4',
      'M5',
      'M6',
      'M7',
      'M8',
    ])
    expect(host.querySelector('.knob-midi')).toBeNull()
    expect(menu()).toBeNull()
  })

  it('shows the macro values main reports', () => {
    const { mod } = INITIAL_INSTRUMENT_STATE.app
    const macros = mod.macros.map((_, i) => (i === 2 ? 0.5 : 0))
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        app: { ...INITIAL_INSTRUMENT_STATE.app, mod: { ...mod, macros } },
      }),
    )
    expect(params()[2]?.querySelector('.param-value')?.textContent).toBe('50%')
    expect(params()[0]?.querySelector('.param-value')?.textContent).toBe('0%')
  })

  it('a right-click on M1 opens the learn menu, takes no focus, and prevents the native menu', () => {
    const event = rightClick(0)
    expect(event.defaultPrevented).toBe(true)
    expect(menu()).not.toBeNull()
    expect(
      [...host.querySelectorAll('.knob-menu [role="menuitem"]')].map((b) => b.textContent),
    ).toEqual(['Type a value…', 'Copy value', 'Learn MIDI'])
    expect(document.activeElement).toBe(document.body)
  })

  it('Learn MIDI sends the learn command for that macro and closes the menu', () => {
    rightClick(0)
    act(() => (host.querySelector('[data-action="learn"]') as HTMLButtonElement).click())
    expect(invoke).toHaveBeenCalledWith(
      'sc:engine',
      { op: 'learn', target: { kind: 'macro', index: 0 } },
      undefined,
    )
    expect(menu()).toBeNull()
  })

  it('the learn command names the knob that was right-clicked', () => {
    rightClick(4)
    act(() => (host.querySelector('[data-action="learn"]') as HTMLButtonElement).click())
    expect(invoke).toHaveBeenCalledWith(
      'sc:engine',
      { op: 'learn', target: { kind: 'macro', index: 4 } },
      undefined,
    )
  })

  it('Escape closes the menu without sending anything', () => {
    rightClick(0)
    expect(menu()).not.toBeNull()
    pressEscape()
    expect(menu()).toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('a macro mapped to a controller wears its badge and offers Unlearn', () => {
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        rack: {
          midiLearn: {
            mappings: [{ channel: 1, controller: 21, target: { kind: 'macro', index: 0 } }],
            learning: null,
          },
        } as never,
      }),
    )
    expect(params()[0]?.dataset.midi).toBe('CC 21 · ch 1')
    expect(params()[0]?.querySelector('.knob-midi')?.textContent).toBe('21')
    expect(params()[1]?.dataset.midi).toBeUndefined()
    rightClick(0)
    act(() => (host.querySelector('[data-action="unlearn"]') as HTMLButtonElement).click())
    expect(invoke).toHaveBeenCalledWith(
      'sc:engine',
      { op: 'unlearn', target: { kind: 'macro', index: 0 } },
      undefined,
    )
  })

  it('a macro waiting for a controller is marked learning', () => {
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        rack: { midiLearn: { mappings: [], learning: { kind: 'macro', index: 3 } } } as never,
      }),
    )
    expect(params()[3]?.dataset.learning).toBe('true')
    expect(params()[0]?.dataset.learning).toBeUndefined()
  })
})
