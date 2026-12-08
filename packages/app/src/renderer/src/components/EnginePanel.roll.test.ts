// @vitest-environment happy-dom

import { getEngine } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '../../../shared/ipc-contract.js'
import { DEFAULT_UI_PREFS } from '../../../shared/ui-prefs.js'
import { inputActions, mirror } from '../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../state/instrument.js'
import { EnginePanel } from './EnginePanel.js'

/** The engine panel's rolls (#142): the roll bar's commands and the group locks, against a spy for main. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SETTINGS: AppSettings = {
  version: 1,
  autoBoot: false,
  midiInput: null,
  qwertyOctave: 4,
  typingVelocity: 100,
  typingLayout: 'piano',
  audioOutput: null,
  midiClockOut: null,
  xoneK2: { on: true, channel: 15 },
  rollLocks: { fm: ['source'] },
  ui: DEFAULT_UI_PREFS,
}

const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
  if (channel === 'sc:getSettings') return SETTINGS
  if (channel === 'sc:setSettings') return { ...SETTINGS, ...(args[0] as object) }
  return {}
})

let host: HTMLDivElement
let root: Root

beforeEach(async () => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
  await inputActions.load()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.documentElement.removeAttribute('data-surface')
})

function render(engine: 'fm' | 'subtractive') {
  act(() => {
    root.render(createElement(EnginePanel, { engine: getEngine(engine) }))
  })
}
const lock = (group: string) =>
  host.querySelector(`[data-group="${group}"] .group-lock`) as HTMLButtonElement | null
const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const sent = (channel: string) =>
  invoke.mock.calls.filter(([name]) => name === channel).map(([, ...args]) => args)

describe('the engine panel’s rolls (#142)', () => {
  it('shows each group’s lock as the settings hold it: the engine’s own, or the defaults', () => {
    render('fm')
    expect(lock('source')?.getAttribute('aria-pressed')).toBe('true')
    expect(lock('tone')?.getAttribute('aria-pressed')).toBe('false')
    expect(lock('env')?.getAttribute('aria-pressed')).toBe('false')
    render('subtractive')
    expect(lock('source')?.getAttribute('aria-pressed')).toBe('false')
    expect(lock('env')?.getAttribute('aria-pressed')).toBe('true')
    expect(lock('amp')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('a lock click saves the whole record, the other engines’ locks with it, and shows at once', () => {
    render('subtractive')
    act(() => lock('tone')?.click())
    expect(sent('sc:setSettings')).toEqual([
      [{ rollLocks: { fm: ['source'], subtractive: ['tone', 'env', 'amp'] } }],
    ])
    expect(lock('tone')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).not.toBe(lock('tone'))
  })

  it('Mutate sends a roll that names no locks: main rolls under the owner’s', async () => {
    render('fm')
    await act(async () => {
      button('Mutate')?.click()
    })
    expect(sent('sc:engine').map(([cmd]) => cmd)).toEqual([
      { op: 'randomize', engine: 'fm', mode: 'mutate', spread: 0.15 },
    ])
  })

  it('on the control surface the roll bar is there and the locks are not', () => {
    document.documentElement.setAttribute('data-surface', '')
    render('fm')
    expect(button('Mutate')).toBeDefined()
    expect(button('Randomize')).toBeDefined()
    expect(host.querySelector('.group-lock')).toBeNull()
  })
})
