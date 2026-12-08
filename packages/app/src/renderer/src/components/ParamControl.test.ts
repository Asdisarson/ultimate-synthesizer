// @vitest-environment happy-dom
import { getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { K2_IDLE } from '../input/k2-controller.js'
import { k2TargetKey } from '../input/k2-layout.js'
import { type KnobLearn, UNLEARNED } from '../lib/midi-learn-view.js'
import { k2Store } from '../state/k2-store.js'
import type { KnobMenuActions } from './KnobMenu.js'
import { ParamControl } from './ParamControl.js'
import { useDismissLayer } from './use-dismiss-layer.js'

/**
 * A knob's MIDI learn affordances (#93), rendered into happy-dom and driven by
 * DOM events: the right-click menu, its items, the badge and the armed state.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cutoff = getEngine('subtractive').params.find((p) => p.id === 'cutoff') as ParamDef
const loop = getEngine('sampler').params.find((p) => p.id === 'loop') as ParamDef
const MAPPED: KnobLearn = {
  mapped: {
    channel: 1,
    controller: 74,
    target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
  },
  learning: false,
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function actions() {
  return { learn: vi.fn<() => void>(), unlearn: vi.fn<() => void>(), cancel: vi.fn<() => void>() }
}

/** A stand-in for a layer opened over the knob (a popover): an Escape layer, nothing else. */
function Layer({ onDismiss }: { onDismiss: () => void }) {
  useDismissLayer(true, onDismiss)
  return null
}

interface RenderOptions {
  learn?: KnobLearn
  /** The menu's actions (default: spies); null for a knob given none. */
  learnActions?: KnobMenuActions | null
  layer?: () => void
}

function render(param: ParamDef, { learn = UNLEARNED, learnActions, layer }: RenderOptions = {}) {
  const control = createElement(ParamControl, {
    param,
    value: param.default,
    onChange: () => {},
    onRelease: () => {},
    learn,
    learnActions: learnActions === null ? undefined : (learnActions ?? actions()),
  })
  act(() => {
    root.render(
      layer
        ? createElement('div', null, createElement(Layer, { onDismiss: layer }), control)
        : control,
    )
  })
}

const paramEl = () => host.querySelector('.param') as HTMLElement
const knob = () => host.querySelector('.knob') as HTMLElement
const menu = () => host.querySelector('.knob-menu')
const items = () =>
  [...host.querySelectorAll('.knob-menu [role="menuitem"]')].map((b) => b.textContent)

function rightClick(target: HTMLElement = knob()): MouseEvent {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

function pressEscape(target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

function pointerDownOn(target: EventTarget): void {
  act(() => {
    target.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  })
}

describe('ParamControl: MIDI learn (#93)', () => {
  it('a plain knob shows no badge and is not waiting', () => {
    render(cutoff)
    expect(host.querySelector('.knob-midi')).toBeNull()
    expect(paramEl().dataset.midi).toBeUndefined()
    expect(paramEl().dataset.learning).toBeUndefined()
    expect(menu()).toBeNull()
  })

  it('a right-click opens a menu with Learn MIDI, taking no focus; picking it learns and closes', () => {
    const spies = actions()
    render(cutoff, { learnActions: spies })
    const event = rightClick()
    expect(event.defaultPrevented).toBe(true) // no native menu
    expect(items()).toEqual(['Type a value…', 'Copy value', 'Learn MIDI'])
    expect(document.activeElement).toBe(document.body)
    act(() => {
      ;(host.querySelector('[data-action="learn"]') as HTMLButtonElement).click()
    })
    expect(spies.learn).toHaveBeenCalledTimes(1)
    expect(menu()).toBeNull()
  })

  it('a mapped knob wears its controller’s number, names it, and offers Unlearn and Learn another', () => {
    const spies = actions()
    render(cutoff, { learn: MAPPED, learnActions: spies })
    expect(host.querySelector('.knob-midi')?.textContent).toBe('74')
    expect(paramEl().dataset.midi).toBe('CC 74 · ch 1')
    expect(paramEl().title).toContain('CC 74 · ch 1 moves it')
    rightClick()
    expect(items()).toEqual([
      'Type a value…',
      'Copy value',
      'Learn another',
      'Unlearn CC 74 · ch 1',
    ])
    act(() => {
      ;(host.querySelector('[data-action="unlearn"]') as HTMLButtonElement).click()
    })
    expect(spies.unlearn).toHaveBeenCalledTimes(1)
    expect(menu()).toBeNull()
  })

  it('a waiting knob is marked, and its menu offers to stop waiting', () => {
    const spies = actions()
    render(cutoff, { learn: { mapped: null, learning: true }, learnActions: spies })
    expect(paramEl().dataset.learning).toBe('true')
    rightClick()
    expect(items()).toEqual(['Type a value…', 'Copy value', 'Waiting for a controller… Cancel'])
    act(() => {
      ;(host.querySelector('[data-action="cancel"]') as HTMLButtonElement).click()
    })
    expect(spies.cancel).toHaveBeenCalledTimes(1)
  })

  it('Escape closes the menu (the topmost layer only), and so does a press outside it', () => {
    render(cutoff)
    rightClick()
    expect(menu()).not.toBeNull()
    expect(pressEscape().defaultPrevented).toBe(true)
    expect(menu()).toBeNull()
    rightClick()
    pointerDownOn(host.querySelector('[data-action="learn"]') as HTMLElement) // inside: stays
    expect(menu()).not.toBeNull()
    pointerDownOn(knob()) // the knob itself is outside the menu: a press on it closes the menu
    expect(menu()).toBeNull()
  })

  it('a layer opened over the menu takes the Escape first', () => {
    const dismissed = vi.fn()
    render(cutoff, { layer: dismissed })
    rightClick()
    // The layer rendered first sits under the menu: the menu opened later, so it goes first.
    pressEscape()
    expect(menu()).toBeNull()
    expect(dismissed).not.toHaveBeenCalled()
    pressEscape()
    expect(dismissed).toHaveBeenCalledTimes(1)
  })

  it('a switch has no menu, and a knob without actions none either', () => {
    render(loop)
    rightClick(host.querySelector('.param-control') as HTMLElement)
    expect(menu()).toBeNull()
    render(cutoff, { learnActions: null })
    const event = rightClick()
    expect(event.defaultPrevented).toBe(false)
    expect(menu()).toBeNull()
  })
})

describe('ParamControl: the knob’s own extras (#213, #215)', () => {
  function renderWith(props: Record<string, unknown>) {
    act(() => {
      root.render(
        createElement(ParamControl, {
          param: cutoff,
          value: cutoff.default,
          onChange: () => {},
          onRelease: () => {},
          learnActions: actions(),
          ...props,
        } as never),
      )
    })
  }
  const click = (element: Element | null) =>
    act(() => {
      element?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  const key = (element: Element, name: string) =>
    act(() => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }))
    })

  it('a click on the value opens a field; Enter sets the typed value as a one-off, Escape leaves it', () => {
    const onChange = vi.fn<(value: number, held: boolean) => void>()
    renderWith({ onChange })
    click(host.querySelector('.param-value'))
    const input = host.querySelector('.param-input') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(host.querySelector('.param-value')).toBeNull()
    input.value = '1k'
    key(input, 'Enter')
    expect(onChange).toHaveBeenCalledWith(1000, false)
    expect(host.querySelector('.param-input')).toBeNull()

    click(host.querySelector('.param-value'))
    const again = host.querySelector('.param-input') as HTMLInputElement
    again.value = '5k'
    key(again, 'Escape')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.param-input')).toBeNull()
  })

  it('text that is no value changes nothing', () => {
    const onChange = vi.fn()
    renderWith({ onChange })
    click(host.querySelector('.param-value'))
    const input = host.querySelector('.param-input') as HTMLInputElement
    input.value = 'bright'
    key(input, 'Enter')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a knob off the preset’s value wears a dot that takes it back; on it, none', () => {
    const onChange = vi.fn<(value: number, held: boolean) => void>()
    renderWith({ onChange, value: 500, presetValue: cutoff.default })
    expect(paramEl().dataset.changed).toBe('true')
    click(host.querySelector('.param-changed'))
    expect(onChange).toHaveBeenCalledWith(cutoff.default, false)
    rightClick()
    expect(items()).toContain('Back to the preset’s value')
    expect(items()).toContain('Reset to default')

    renderWith({ onChange, value: cutoff.default, presetValue: cutoff.default })
    expect(paramEl().dataset.changed).toBeUndefined()
    expect(host.querySelector('.param-changed')).toBeNull()
  })

  it('the menu offers every source; a pick assigns it, the one on the knob is marked and a pick removes it', () => {
    const assign = vi.fn()
    const remove = vi.fn()
    renderWith({ modulation: { source: null, assign, remove } })
    rightClick()
    const chips = () => [...host.querySelectorAll('.knob-menu-chip')] as HTMLElement[]
    expect(chips().map((chip) => chip.textContent)).toEqual([
      'L1',
      'L2',
      'L3',
      'L4',
      'Fol',
      'M1',
      'M2',
      'M3',
      'M4',
      'M5',
      'M6',
      'M7',
      'M8',
    ])
    click(chips()[1] as HTMLElement)
    expect(assign).toHaveBeenCalledWith({ kind: 'lfo', index: 1 })
    expect(menu()).toBeNull()

    renderWith({ modulation: { source: { kind: 'lfo', index: 1 }, assign, remove } })
    rightClick()
    expect(
      chips()
        .filter((chip) => chip.dataset.on === 'true')
        .map((c) => c.textContent),
    ).toEqual(['L2'])
    click(chips()[1] as HTMLElement)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledTimes(1)
  })
})

/** The sliders view (Settings, Engine view): the same control laid flat. */
describe('ParamControl as a slider row', () => {
  const model = getEngine('physical').params.find((p) => p.kind === 'choice') as ParamDef

  function renderSlider(param: ParamDef, value: number, onChange = vi.fn()) {
    act(() => {
      root.render(
        createElement(ParamControl, {
          param,
          value,
          onChange,
          onRelease: () => {},
          learnActions: actions(),
          face: 'slider',
        }),
      )
    })
    return onChange
  }

  it('a knob is a horizontal slider with a flat face, still found as .knob', () => {
    renderSlider(cutoff, cutoff.default)
    const slider = host.querySelector<HTMLElement>('.knob.slider')
    expect(host.querySelector('.param')?.getAttribute('data-face')).toBe('slider')
    expect(slider?.getAttribute('aria-orientation')).toBe('horizontal')
    expect(slider?.getAttribute('aria-valuenow')).toBe(String(cutoff.default))
    expect(slider?.querySelector('.slider-face')).not.toBeNull()
    expect(host.querySelector('.knob-face')).toBeNull()
  })

  it('without the face it is the knob it always was', () => {
    act(() => {
      root.render(
        createElement(ParamControl, {
          param: cutoff,
          value: cutoff.default,
          onChange: () => {},
          onRelease: () => {},
        }),
      )
    })
    expect(host.querySelector('.knob')?.getAttribute('aria-orientation')).toBe('vertical')
    expect(host.querySelector('.knob.slider')).toBeNull()
    expect(host.querySelector('.param')?.hasAttribute('data-face')).toBe(false)
  })

  it('a choice is a stepped slider that reads the chosen name, and has no menu', () => {
    const onChange = renderSlider(model, 0)
    const slider = host.querySelector<HTMLElement>('.knob.slider')
    expect(host.querySelector('.segmented')).toBeNull()
    expect(host.querySelector('.param-value')?.textContent).toBe(model.choices?.[0])
    expect(slider?.getAttribute('aria-valuetext')).toBe(model.choices?.[0])
    act(() => {
      slider?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(onChange).toHaveBeenCalledWith(1, false)
    act(() => {
      slider?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    })
    expect(host.querySelector('.knob-menu')).toBeNull()
  })

  it('a toggle stays a switch in its row', () => {
    renderSlider(loop, 0)
    expect(host.querySelector('.switch')).not.toBeNull()
    expect(host.querySelector('.knob')).toBeNull()
  })

  it('a sideways drag moves it, a vertical one does not', () => {
    const onChange = renderSlider(cutoff, cutoff.default)
    const slider = host.querySelector<HTMLElement>('.knob.slider') as HTMLElement
    slider.setPointerCapture = () => {}
    const pointer = (type: string, clientX: number, clientY: number, buttons: number) =>
      act(() => {
        slider.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 1,
            button: 0,
            buttons,
            clientX,
            clientY,
          }),
        )
      })
    pointer('pointerdown', 100, 100, 1)
    pointer('pointermove', 100, 140, 1)
    expect(onChange).not.toHaveBeenCalled()
    pointer('pointermove', 130, 140, 1)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0]?.[0]).toBeGreaterThan(cutoff.default)
    expect(onChange.mock.calls[0]?.[1]).toBe(true)
    pointer('pointerup', 130, 140, 0)
  })
})

describe('the control the Xone:K2 is turning', () => {
  const key = k2TargetKey({ kind: 'param', engine: 'subtractive', id: 'cutoff' })
  const show = (k2Key?: string) =>
    act(() => {
      root.render(
        createElement(ParamControl, {
          param: cutoff,
          value: cutoff.default,
          onChange: () => {},
          onRelease: () => {},
          k2Key,
        }),
      )
    })
  afterEach(() => act(() => k2Store.set(K2_IDLE)))

  it('is marked on, or wait while a pot has not caught it, and only for its own key', () => {
    show(key)
    expect(paramEl().dataset.k2Touch).toBeUndefined()
    act(() =>
      k2Store.set({
        ...K2_IDLE,
        touch: { target: { kind: 'param', engine: 'subtractive', id: 'cutoff' }, waiting: true },
      }),
    )
    expect(paramEl().dataset.k2Touch).toBe('wait')
    act(() =>
      k2Store.set({
        ...K2_IDLE,
        touch: { target: { kind: 'param', engine: 'subtractive', id: 'cutoff' }, waiting: false },
      }),
    )
    expect(paramEl().dataset.k2Touch).toBe('on')
    act(() =>
      k2Store.set({
        ...K2_IDLE,
        touch: { target: { kind: 'param', engine: 'fm', id: 'cutoff' }, waiting: false },
      }),
    )
    expect(paramEl().dataset.k2Touch).toBeUndefined()
    act(() => k2Store.set(K2_IDLE))
    expect(paramEl().dataset.k2Touch).toBeUndefined()
  })

  it('is never marked without a key', () => {
    show()
    act(() =>
      k2Store.set({
        ...K2_IDLE,
        touch: { target: { kind: 'param', engine: 'subtractive', id: 'cutoff' }, waiting: false },
      }),
    )
    expect(paramEl().dataset.k2Touch).toBeUndefined()
  })
})
