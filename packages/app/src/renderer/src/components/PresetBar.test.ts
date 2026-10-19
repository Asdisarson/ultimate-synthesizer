// @vitest-environment happy-dom
import { getEngine, type PresetStatus } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type PresetActions, PresetBar } from './PresetBar.js'
import { useDismissLayer } from './use-dismiss-layer.js'

/**
 * The preset bar as a component (#41): rendered into happy-dom with React's
 * own client, driven by DOM events the way a user drives it. Main is a set of
 * spies — what the bar sends, and what main answers.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const fm = getEngine('fm')
const BELL = 'Bell'
const NONE: PresetStatus = { name: null, factory: false, dirty: false }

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

function spies(overrides: Partial<Record<keyof PresetActions, () => Promise<unknown>>> = {}) {
  return {
    pick: vi.fn(overrides.pick ?? (async () => {})),
    save: vi.fn(overrides.save ?? (async () => {})),
    remove: vi.fn(overrides.remove ?? (async () => {})),
  }
}

interface BarProps {
  status?: PresetStatus
  userNames?: readonly string[]
  actions?: PresetActions
  /** Also render an open layer under the bar — the Code drawer, as far as Escape goes. */
  drawer?: () => void
}

/** A stand-in Code drawer: an open Escape layer, nothing else. */
function Drawer({ onDismiss }: { onDismiss: () => void }) {
  useDismissLayer(true, onDismiss)
  return null
}

function render({ status = NONE, userNames = [], actions = spies(), drawer }: BarProps = {}) {
  const bar = createElement(PresetBar, {
    engine: fm,
    status,
    params: undefined,
    userNames,
    actions,
  })
  act(() => {
    root.render(
      drawer ? createElement('div', null, createElement(Drawer, { onDismiss: drawer }), bar) : bar,
    )
  })
  return actions
}

const bar = () => host.querySelector('.preset-bar') as HTMLElement
const mode = () => bar().dataset.mode
const select = () => host.querySelector('select') as HTMLSelectElement
const nameField = () => host.querySelector('input.preset-name') as HTMLInputElement | null
const alertText = () => host.querySelector('[role="alert"]')?.textContent ?? null

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  if (!found) throw new Error(`no "${label}" button in mode ${mode()}`)
  return found
}

async function click(label: string): Promise<void> {
  await act(async () => {
    button(label).click()
  })
}

/** Type into the name field as React sees typing: the native value setter, then an input event. */
function type(text: string): void {
  const field = nameField()
  if (!field) throw new Error('no name field')
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setValue?.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submitName(): Promise<void> {
  const form = host.querySelector('form.preset-naming') as HTMLFormElement
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}

/** Escape pressed on `target` (default: the page, where focus is once a confirm opens). */
function pressEscape(target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

const userPreset = (name: string, dirty = false): PresetStatus => ({ name, factory: false, dirty })

describe('PresetBar: the select', () => {
  it('lists Init, the engine’s factory presets and the user’s, showing the current one', () => {
    render({ status: userPreset('Mine'), userNames: ['Mine', 'Other'] })
    const groups = [...select().querySelectorAll('optgroup')].map((group) => [
      group.label,
      [...group.querySelectorAll('option')].map((option) => option.textContent),
    ])
    expect(select().options[0]?.textContent).toBe('Init')
    expect(groups).toEqual([
      ['Factory', fm.presets.map((preset) => preset.name)],
      ['User', ['Mine', 'Other']],
    ])
    expect(select().value).toBe('preset:Mine')
  })

  it('says there are no saved presets yet, and reads Init when main names none', () => {
    render()
    expect(select().value).toBe('init')
    expect(select().textContent).toContain('No saved presets yet')
  })

  it('a pick sends the preset — or Init as null — and lets go of focus', async () => {
    const actions = render({ userNames: ['Mine'] })
    select().focus()
    await act(async () => {
      select().value = `preset:${BELL}`
      select().dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(actions.pick).toHaveBeenLastCalledWith(BELL)
    expect(document.activeElement).not.toBe(select())
    await act(async () => {
      select().value = 'init'
      select().dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(actions.pick).toHaveBeenLastCalledWith(null)
  })
})

describe('PresetBar: Save, Save as…, Delete', () => {
  it('Save overwrites the current user preset main names — no name asked', async () => {
    const actions = render({ status: userPreset('Mine', true), userNames: ['Mine'] })
    await click('Save')
    expect(actions.save).toHaveBeenCalledWith('Mine')
    expect(nameField()).toBeNull()
  })

  it('on a factory preset, Save asks for a name (focused) instead, and Delete is off', async () => {
    const actions = render({ status: { name: BELL, factory: true, dirty: true } })
    expect(button('Delete').disabled).toBe(true)
    await click('Save')
    expect(actions.save).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(nameField())
  })

  it('Save as… + a new name + Enter saves it, then the bar goes idle', async () => {
    const actions = render()
    await click('Save as…')
    type('  Night Bell ')
    await submitName()
    expect(actions.save).toHaveBeenCalledWith('Night Bell')
    expect(mode()).toBe('idle')
  })

  it('a user preset’s name asks to replace it first; Replace saves over it', async () => {
    const actions = render({ userNames: ['Night Bell'] })
    await click('Save as…')
    type('night bell')
    await submitName()
    expect(mode()).toBe('replace')
    expect(bar().textContent).toContain('Replace “Night Bell”?')
    expect(actions.save).not.toHaveBeenCalled()
    await click('Replace')
    expect(actions.save).toHaveBeenCalledWith('Night Bell')
  })

  it('a factory name, or one that looks like it (Greek Β), is refused inline and never sent', async () => {
    const actions = render()
    await click('Save as…')
    type(`${String.fromCodePoint(0x392)}ell`)
    await submitName()
    expect(mode()).toBe('naming')
    expect(alertText()).toMatch(/looks like the factory preset “Bell”/)
    type(BELL.toUpperCase())
    expect(alertText()).toBeNull() // typing clears the old problem
    await submitName()
    expect(alertText()).toMatch(/factory preset/)
    expect(actions.save).not.toHaveBeenCalled()
  })

  it('a save-as main refuses keeps the field and the typed name, with main’s reason', async () => {
    const actions = render({
      actions: spies({
        save: async () => {
          throw new Error(
            "Error invoking remote method 'sc:engine': Error: user presets are read-only this session",
          )
        },
      }),
    })
    await click('Save as…')
    type('Keep Me')
    await submitName()
    expect(actions.save).toHaveBeenCalledWith('Keep Me')
    expect(mode()).toBe('naming')
    expect(nameField()?.value).toBe('Keep Me')
    expect(alertText()).toBe('user presets are read-only this session')
  })

  it('Delete asks once more; Delete in the confirm removes the preset', async () => {
    const actions = render({ status: userPreset('Mine'), userNames: ['Mine'] })
    await click('Delete')
    expect(mode()).toBe('delete')
    expect(bar().textContent).toContain('Delete “Mine”?')
    expect(actions.remove).not.toHaveBeenCalled()
    await click('Delete')
    expect(actions.remove).toHaveBeenCalledWith('Mine')
  })

  it('a refused delete goes back to idle and says why', async () => {
    render({
      status: userPreset('Mine'),
      userNames: ['Mine'],
      actions: spies({
        remove: async () => {
          throw new Error('presets.json.lock is held by pid 42; gave up waiting for it')
        },
      }),
    })
    await click('Delete')
    await click('Delete')
    expect(mode()).toBe('idle')
    expect(alertText()).toMatch(/held by pid 42/)
  })
})

describe('PresetBar: Escape (#41)', () => {
  it('Esc in the name field cancels it and is handled — the Code drawer stays open', async () => {
    const drawer = vi.fn()
    render({ drawer })
    await click('Save as…')
    type('half typed')
    const event = pressEscape(nameField() as HTMLInputElement)
    expect(mode()).toBe('idle')
    expect(event.defaultPrevented).toBe(true)
    expect(drawer).not.toHaveBeenCalled()
  })

  it('Esc cancels the delete confirm, sends nothing, and never reaches the Code drawer', async () => {
    const drawer = vi.fn()
    const actions = render({ status: userPreset('Mine'), userNames: ['Mine'], drawer })
    await click('Delete')
    expect(mode()).toBe('delete')
    const event = pressEscape()
    expect(mode()).toBe('idle')
    expect(event.defaultPrevented).toBe(true)
    expect(drawer).not.toHaveBeenCalled()
    expect(actions.remove).not.toHaveBeenCalled()
    // The confirm is gone, so the next Esc is the drawer's.
    pressEscape()
    expect(drawer).toHaveBeenCalledTimes(1)
  })

  it('Esc cancels the replace confirm, sends nothing, and never reaches the Code drawer', async () => {
    const drawer = vi.fn()
    const actions = render({ userNames: ['Night Bell'], drawer })
    await click('Save as…')
    type('Night Bell')
    await submitName()
    expect(mode()).toBe('replace')
    const event = pressEscape()
    expect(mode()).toBe('idle')
    expect(event.defaultPrevented).toBe(true)
    expect(drawer).not.toHaveBeenCalled()
    expect(actions.save).not.toHaveBeenCalled()
  })

  it('while idle the bar takes no Esc: it is the drawer’s', () => {
    const drawer = vi.fn()
    render({ status: userPreset('Mine'), userNames: ['Mine'], drawer })
    pressEscape()
    expect(drawer).toHaveBeenCalledTimes(1)
  })
})
