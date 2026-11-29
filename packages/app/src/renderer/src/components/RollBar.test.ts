// @vitest-environment happy-dom
import { getEngine } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setRollSpread } from '../lib/roll.js'
import { type RollActions, RollBar } from './RollBar.js'

/** The roll bar as a component (#142): rendered into happy-dom, driven by DOM events; main is a spy. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const fm = getEngine('fm')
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
  setRollSpread('medium')
})

function bar(canGoBack = false, roll: RollActions['roll'] = async () => {}) {
  const actions = { roll: vi.fn(roll) }
  act(() => {
    root.render(createElement(RollBar, { engine: fm, canGoBack, actions }))
  })
  return actions
}
const button = (label: string) =>
  [...host.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement
const click = async (label: string) => {
  await act(async () => {
    button(label).click()
  })
}
const spread = () => host.querySelector('select') as HTMLSelectElement

describe('RollBar', () => {
  it('Mutate and Randomize send their roll with the Spread shown; nothing takes focus', async () => {
    const actions = bar()
    expect(spread().value).toBe('medium')
    await click('Mutate')
    await click('Randomize')
    expect(actions.roll.mock.calls).toEqual([
      ['mutate', 'medium'],
      ['randomize', 'medium'],
    ])
    expect(document.activeElement).toBe(document.body)
  })

  it('Back is off with nothing to take back, and sends back when there is', async () => {
    const none = bar(false)
    expect(button('Back').disabled).toBe(true)
    await click('Back')
    expect(none.roll).not.toHaveBeenCalled()
    const some = bar(true)
    expect(button('Back').disabled).toBe(false)
    await click('Back')
    expect(some.roll).toHaveBeenCalledWith('back', 'medium')
  })

  it('a Spread pick lets go of focus, is what the next Mutate sends, and is kept for the session', async () => {
    const actions = bar()
    spread().focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    act(() => {
      setter?.call(spread(), 'wild')
      spread().dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(document.activeElement).toBe(document.body)
    await click('Mutate')
    expect(actions.roll).toHaveBeenCalledWith('mutate', 'wild')
    // Another engine's bar (the panel is keyed on the engine) opens on the same Spread.
    act(() => root.unmount())
    root = createRoot(host)
    bar()
    expect(spread().value).toBe('wild')
  })

  it('is disabled whole while a roll is in flight, and a failed roll leaves it usable', async () => {
    let fail: (err: Error) => void = () => {}
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      bar(
        true,
        () =>
          new Promise((_resolve, reject) => {
            fail = reject
          }),
      )
      await click('Randomize')
      expect((host.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(true)
      await act(async () => {
        fail(new Error('the instrument is disposed'))
        for (let i = 0; i < 3; i++) await Promise.resolve()
      })
      expect((host.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(false)
      expect(error).toHaveBeenCalledWith(expect.stringContaining('could not roll FM'))
    } finally {
      error.mockRestore()
    }
  })
})
