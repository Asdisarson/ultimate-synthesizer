// @vitest-environment happy-dom
import {
  defaultInsertParams,
  defaultMixState,
  type Insert,
  type InsertType,
} from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  insertParams,
  RESONATOR_RATIO_LABELS,
  SHAPER_CURVE_LABELS,
} from '../../lib/mixer-params.js'
import { mirror } from '../../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../../state/instrument.js'
import { InsertEditor } from './InsertEditor.js'

/** One slot's editor (#96): type pick, On/bypass, reorder, Clear, close, knobs. */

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
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const insert = (type: InsertType, bypass = false): Insert => ({
  type,
  bypass,
  params: defaultInsertParams(type),
})

function render(slot: number, current: Insert | null, onClose: () => void = () => {}) {
  act(() => {
    root.render(createElement(InsertEditor, { engine: 'fm', slot, insert: current, onClose }))
  })
}

const select = () => host.querySelector('select') as HTMLSelectElement
const button = (text: string) =>
  [...host.querySelectorAll('button')].find((b) =>
    b.textContent?.includes(text),
  ) as HTMLButtonElement

function pick(value: string) {
  select().focus()
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  act(() => {
    setter?.call(select(), value)
    select().dispatchEvent(new Event('change', { bubbles: true }))
  })
}

const sent = () => invoke.mock.calls.map(([channel, params]) => [channel, params])

describe('InsertEditor', () => {
  it('an empty slot shows the type select (Empty chosen) and a hint, but no slot buttons or knobs', () => {
    render(0, null)
    expect(host.querySelector('.insert-title')?.textContent).toBe('Slot 1')
    expect(select().value).toBe('')
    expect(select().getAttribute('aria-label')).toBe('Effect in slot 1')
    expect(host.querySelector('.insert-empty')?.textContent).toBe('Pick an effect for this slot.')
    expect(host.querySelector('.insert-knobs')).toBeNull()
    expect(button('Clear')).toBeUndefined()
    expect(button('On')).toBeUndefined()
  })

  it('picking an effect sends one mix set and gives focus back from the select', () => {
    render(0, null)
    pick('chorus')
    expect(sent()).toEqual([
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 0, type: 'chorus' }] } }],
    ])
    expect(document.activeElement).not.toBe(select())
    expect(document.activeElement).toBe(document.body)
  })

  it('picking Empty clears a filled slot, and does nothing on an empty one', () => {
    render(1, null)
    pick('')
    expect(invoke).not.toHaveBeenCalled()
    render(1, insert('drive'))
    pick('')
    expect(sent()).toEqual([
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 1, clear: true }] } }],
    ])
  })

  it('picking the type already in the slot sends nothing', () => {
    render(0, insert('chorus'))
    expect(select().value).toBe('chorus')
    pick('chorus')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('On toggles bypass; a bypassed insert reads Bypassed and toggles back', () => {
    render(0, insert('chorus'))
    expect(button('On').getAttribute('aria-pressed')).toBe('true')
    act(() => button('On').click())
    render(0, insert('chorus', true))
    expect(button('Bypassed').getAttribute('aria-pressed')).toBe('false')
    act(() => button('Bypassed').click())
    expect(sent()).toEqual([
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 0, bypass: true }] } }],
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 0, bypass: false }] } }],
    ])
  })

  it('Clear and Later send their sets; Earlier is disabled at slot 0 and Later at the last slot', () => {
    render(0, insert('chorus'))
    expect(button('Earlier').disabled).toBe(true)
    expect(button('Later').disabled).toBe(false)
    act(() => button('Later').click())
    act(() => button('Clear').click())
    expect(sent()).toEqual([
      ['sc:mix', { action: 'set', moves: { fm: [{ from: 0, to: 1 }] } }],
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 0, clear: true }] } }],
    ])
    invoke.mockClear()
    render(2, insert('chorus'))
    expect(button('Earlier').disabled).toBe(false)
    act(() => button('Earlier').click())
    expect(sent()).toEqual([['sc:mix', { action: 'set', moves: { fm: [{ from: 2, to: 1 }] } }]])
    render(3, insert('chorus'))
    expect(button('Later').disabled).toBe(true)
  })

  it('the close button calls onClose', () => {
    const onClose = vi.fn()
    render(0, insert('chorus'), onClose)
    act(() => (host.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renders one knob per param of the insert type', () => {
    for (const type of ['chorus', 'eq', 'compressor'] as const) {
      render(0, insert(type))
      expect(host.querySelectorAll('.insert-knobs .param').length).toBe(insertParams(type).length)
      expect(host.querySelector('.insert-title')?.textContent).not.toBe('Slot 1')
    }
  })

  it('the waveshaper’s curve is a select among its knobs: a pick sends the index and lets go of focus (#140)', () => {
    render(2, insert('shaper'))
    // Drive, bias, tone, output and the mix (#174).
    expect(host.querySelectorAll('.insert-knobs .param').length).toBe(5)
    const curve = host.querySelector('.insert-pick select') as HTMLSelectElement
    expect(curve.getAttribute('aria-label')).toBe('Curve')
    expect([...curve.options].map((option) => option.textContent)).toEqual([...SHAPER_CURVE_LABELS])
    expect(curve.value).toBe('0')
    curve.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    act(() => {
      setter?.call(curve, '3')
      curve.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(sent()).toEqual([
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 2, params: { curve: 3 } }] } }],
    ])
    expect(document.activeElement).toBe(document.body)
  })

  it('the resonator’s ratio sets are a select among its knobs: a pick sends the index and lets go of focus (#175)', () => {
    render(0, insert('resonator'))
    // Root, decay, output and the mix.
    expect(host.querySelectorAll('.insert-knobs .param').length).toBe(4)
    const ratios = host.querySelector('.insert-pick select') as HTMLSelectElement
    expect(ratios.getAttribute('aria-label')).toBe('Ratios')
    expect([...ratios.options].map((option) => option.textContent)).toEqual([
      ...RESONATOR_RATIO_LABELS,
    ])
    ratios.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    act(() => {
      setter?.call(ratios, '2')
      ratios.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(sent()).toEqual([
      ['sc:mix', { action: 'set', inserts: { fm: [{ slot: 0, params: { ratios: 2 } }] } }],
    ])
    expect(document.activeElement).toBe(document.body)
  })

  it('every type has a Mix knob, last (#174)', () => {
    for (const type of ['drive', 'eq', 'gate', 'chorus'] as const) {
      render(0, insert(type))
      const knobs = [...host.querySelectorAll('.insert-knobs [data-param]')]
      expect(knobs.at(-1)?.getAttribute('data-param'), type).toBe('mix')
    }
  })

  it('Delta turns delta listen on for this slot, and off again; it is lit while main listens here (#174)', () => {
    mirror.instrument.update((state) => ({ ...state, app: { ...state.app, booted: true } }))
    render(1, insert('drive'))
    const delta = () => button('Delta')
    expect(delta().getAttribute('aria-pressed')).toBe('false')
    expect(delta().disabled).toBe(false)
    act(() => delta().click())
    expect(sent()).toEqual([['sc:mix', { action: 'set', delta: { engine: 'fm', slot: 1 } }]])
    invoke.mockClear()
    act(() =>
      mirror.instrument.update((state) => ({
        ...state,
        app: { ...state.app, mix: { ...state.app.mix, delta: { engine: 'fm', slot: 1 } } },
      })),
    )
    expect(delta().getAttribute('aria-pressed')).toBe('true')
    act(() => delta().click())
    expect(sent()).toEqual([['sc:mix', { action: 'set', delta: null }]])
    // Another slot's editor is not lit by it.
    render(2, insert('eq'))
    expect(delta().getAttribute('aria-pressed')).toBe('false')
  })

  it('closing the editor of the insert being listened to ends delta; closing any other sends nothing (#174)', () => {
    const listen = (slot: number) =>
      act(() =>
        mirror.instrument.update((state) => ({
          ...state,
          app: {
            ...state.app,
            booted: true,
            mix: { ...state.app.mix, delta: { engine: 'fm', slot } },
          },
        })),
      )
    listen(1)
    render(2, insert('eq'))
    act(() => root.unmount())
    expect(sent()).toEqual([])
    root = createRoot(host)
    render(1, insert('drive'))
    act(() => root.unmount())
    expect(sent()).toEqual([['sc:mix', { action: 'set', delta: null }]])
    // Following its insert to another slot ends it too: the editor leaves what it listened to.
    invoke.mockClear()
    root = createRoot(host)
    render(1, insert('drive'))
    render(2, insert('drive'))
    expect(sent()).toEqual([['sc:mix', { action: 'set', delta: null }]])
  })

  it('Delta waits for SuperCollider, and an empty slot has none', () => {
    render(0, insert('drive'))
    expect(button('Delta').disabled).toBe(true)
    render(0, null)
    expect(button('Delta')).toBeUndefined()
  })

  it('floating renders as a popover, marked data-floating', () => {
    act(() => {
      root.render(
        createElement(InsertEditor, {
          engine: 'fm',
          slot: 0,
          insert: null,
          onClose: () => {},
          floating: true,
        }),
      )
    })
    expect((host.querySelector('.insert-editor') as HTMLElement).dataset.floating).toBe('true')
  })
})
