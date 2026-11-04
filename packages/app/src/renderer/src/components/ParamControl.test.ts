// @vitest-environment happy-dom
import { getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type KnobLearn, UNLEARNED } from '../lib/midi-learn-view.js'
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
    expect(items()).toEqual(['Learn MIDI'])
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
    expect(items()).toEqual(['Learn another', 'Unlearn CC 74 · ch 1'])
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
    expect(items()).toEqual(['Waiting for a controller… Cancel'])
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
