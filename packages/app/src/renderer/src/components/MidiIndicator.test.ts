// @vitest-environment happy-dom
import type { VelocityCurveSetting } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type VelocityCurveActions, VelocityCurvePick } from './MidiIndicator.js'
import { useDismissLayer } from './use-dismiss-layer.js'

/**
 * The velocity curve pick (#168) as a component: rendered into happy-dom,
 * driven by DOM events the way a user drives it; main is a spy.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const FIXED_80: VelocityCurveSetting = { curve: 'fixed', fixed: 80, softDepth: 0.6 }

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  // Unmounting pops every Escape layer a test opened (the stack is module-wide).
  act(() => root.unmount())
  host.remove()
})

/** A stand-in Code drawer: an open Escape layer, nothing else. */
function Drawer({ onDismiss }: { onDismiss: () => void }) {
  useDismissLayer(true, onDismiss)
  return null
}

function render(
  setting: VelocityCurveSetting | undefined,
  set: VelocityCurveActions['set'] = async () => {},
  drawer?: () => void,
) {
  const actions = { set: vi.fn(set) }
  const pick = createElement(VelocityCurvePick, { setting, actions })
  act(() => {
    root.render(
      drawer
        ? createElement('div', null, createElement(Drawer, { onDismiss: drawer }), pick)
        : pick,
    )
  })
  return actions
}

const field = () => host.querySelector('.velocity-fixed input') as HTMLInputElement
const key = (target: HTMLElement, name: string) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}
/** Types `text` into the field as a user does: focus, then the value. */
const type = (text: string) => {
  const input = field()
  act(() => input.focus())
  input.value = text
}

describe('VelocityCurvePick (#168)', () => {
  it('Escape in the fixed field puts the value back and is its own: the Code drawer stays open', () => {
    const dismiss = vi.fn()
    const actions = render(FIXED_80, undefined, dismiss)
    type('33')
    const event = key(field(), 'Escape')
    expect(event.defaultPrevented).toBe(true)
    expect(dismiss).not.toHaveBeenCalled()
    expect(field().value).toBe('80')
    expect(document.activeElement).not.toBe(field())
    expect(actions.set).not.toHaveBeenCalled()
  })

  it('Enter sends the typed velocity and lets go of focus, the drawer untouched', () => {
    const dismiss = vi.fn()
    const actions = render(FIXED_80, undefined, dismiss)
    type('90')
    const event = key(field(), 'Enter')
    expect(event.defaultPrevented).toBe(true)
    expect(actions.set).toHaveBeenCalledExactlyOnceWith({ curve: 'fixed', fixed: 90 })
    expect(document.activeElement).not.toBe(field())
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('a refused send puts the field back to the velocity that holds', async () => {
    const actions = render(FIXED_80, async () => {
      throw new Error('refused')
    })
    type('90')
    await act(async () => {
      field().blur()
    })
    expect(actions.set).toHaveBeenCalledOnce()
    expect(field().value).toBe('80')
  })

  it('a sent velocity main takes shows as main says, once its state comes back', async () => {
    render(FIXED_80)
    type('90')
    await act(async () => {
      field().blur()
    })
    render({ ...FIXED_80, fixed: 90 })
    expect(field().value).toBe('90')
  })
})
