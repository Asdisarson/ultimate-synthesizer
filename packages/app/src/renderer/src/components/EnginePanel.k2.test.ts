// @vitest-environment happy-dom

import { getEngine } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '../../../shared/ipc-contract.js'
import { DEFAULT_UI_PREFS } from '../../../shared/ui-prefs.js'
import { K2_IDLE, type K2Status } from '../input/k2-controller.js'
import { flatPanelParams } from '../lib/panel-layout.js'
import { inputActions, mirror } from '../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../state/instrument.js'
import { k2Store } from '../state/k2-store.js'
import { EnginePanel } from './EnginePanel.js'

/**
 * The engine panel's K2 grid view: the params four wide, sixteen a page, in the
 * Xone:K2's order (lib/panel-layout.ts k2GridPages); the page the K2's while it
 * holds the engine's params, else the pager's.
 */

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
  rollLocks: {},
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
  k2Store.set(K2_IDLE)
  await inputActions.load()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  k2Store.set(K2_IDLE)
})

function render(engine: 'fm' | 'subtractive' | 'drum', view: 'k2' | 'knobs' = 'k2') {
  act(() => {
    root.render(createElement(EnginePanel, { engine: getEngine(engine), view }))
  })
}
const setK2 = (status: Partial<K2Status>) => act(() => k2Store.set({ ...K2_IDLE, ...status }))
const rows = () => [...host.querySelectorAll('.k2-row')]
const cells = () => [...host.querySelectorAll('.k2-cell')]
const ids = (root: ParentNode = host) =>
  [...root.querySelectorAll('.k2-cell .param')].map((el) => el.getAttribute('data-param'))
const pagerText = () => host.querySelector('.k2-pager-text')?.textContent
const pager = (label: string) =>
  host.querySelector(`.k2-pager-button[aria-label="${label}"]`) as HTMLButtonElement

describe('the engine panel’s K2 grid view', () => {
  it('draws sixteen cells in four rows of four, each row labelled, and none of the knobs view', () => {
    render('fm')
    expect(host.querySelector('.engine-panel')?.getAttribute('data-view')).toBe('k2')
    expect(rows()).toHaveLength(4)
    expect(cells()).toHaveLength(16)
    for (const row of rows()) expect(row.querySelectorAll('.k2-cell')).toHaveLength(4)
    expect(rows().map((row) => row.querySelector('.k2-row-label')?.textContent)).toEqual([
      'Encoders',
      'Pots 1',
      'Pots 2',
      'Pots 3',
    ])
    expect(host.querySelector('.group-row')).toBeNull()
    expect(host.querySelector('.envelope-view')).toBeNull()
    expect(host.querySelector('.module-title')).toBeNull()
    expect(host.querySelector('.slider-groups')).toBeNull()
  })

  it('puts the engine’s params in the K2’s order: the encoders first, then the pots row by row', () => {
    render('fm')
    const flat = flatPanelParams(getEngine('fm')).map((p) => p.id)
    const perRow = rows().map((row) => ids(row).map((id) => id))
    expect(perRow[0]).toEqual(flat.slice(0, 4))
    expect(perRow[1]).toEqual(flat.slice(4, 8))
    expect(perRow[2]).toEqual(flat.slice(8, 11))
  })

  it('keeps an empty cell in its place past the engine’s last param', () => {
    render('fm')
    // FM has eleven params: row 3 holds three, row 4 none.
    expect(cells().filter((cell) => cell.hasAttribute('data-empty'))).toHaveLength(5)
    expect(
      rows().map((row) =>
        [...row.querySelectorAll('.k2-cell')].map((cell) => cell.hasAttribute('data-empty')),
      ),
    ).toEqual([
      [false, false, false, false],
      [false, false, false, false],
      [false, false, false, true],
      [true, true, true, true],
    ])
  })

  it('draws a control as a normal knob, keeping .knob and the K2 data on the cell’s param', () => {
    render('fm')
    expect(host.querySelectorAll('.k2-cell .knob').length).toBeGreaterThan(0)
    expect(host.querySelector('.k2-cell .knob.slider')).toBeNull()
    // The K2 holds the page's params: the cells wear their slots.
    setK2({
      active: true,
      mode: 'engine',
      params: flatPanelParams(getEngine('fm')).map((p) => p.id),
    })
    expect(host.querySelector('.k2-cell .param[data-k2="1"]')).not.toBeNull()
  })

  it('a pick (the Drum’s piece) is one cell, not several', () => {
    render('drum')
    const piece = host.querySelector('.k2-cell .param[data-kind="choice"]')
    expect(piece).not.toBeNull()
    expect(piece?.closest('.k2-cell')).not.toBeNull()
    expect(cells()).toHaveLength(16)
  })

  it('has no pager for a one-page engine', () => {
    render('fm')
    expect(host.querySelector('.k2-pager')).toBeNull()
  })

  it('pages with the pager when no K2 is connected: sixteen params, then the rest, in the same cells', () => {
    render('subtractive')
    const flat = flatPanelParams(getEngine('subtractive')).map((p) => p.id)
    expect(pagerText()).toBe('Page 1 of 2')
    expect(ids()).toEqual(flat.slice(0, 16))
    expect(pager('Previous page').disabled).toBe(true)
    expect(pager('Next page').disabled).toBe(false)
    act(() => pager('Next page').click())
    expect(pagerText()).toBe('Page 2 of 2')
    expect(ids()).toEqual(flat.slice(16))
    expect(cells()).toHaveLength(16)
    expect(rows()[0]?.querySelectorAll('.k2-cell[data-empty]')).toHaveLength(0)
    expect(rows()[1]?.querySelectorAll('.k2-cell[data-empty]')).toHaveLength(4)
    expect(pager('Next page').disabled).toBe(true)
    act(() => pager('Previous page').click())
    expect(pagerText()).toBe('Page 1 of 2')
  })

  it('the pager’s buttons never take focus', () => {
    render('subtractive')
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    pager('Next page').dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
  })

  it('follows the K2’s page while it holds the engine’s params, and the pager only shows it', () => {
    render('subtractive')
    const flat = flatPanelParams(getEngine('subtractive')).map((p) => p.id)
    setK2({ active: true, mode: 'engine', paramPage: 1, paramPages: 2 })
    expect(pagerText()).toBe('Page 2 of 2')
    expect(ids()).toEqual(flat.slice(16))
    expect(pager('Previous page').disabled).toBe(true)
    expect(pager('Next page').disabled).toBe(true)
    setK2({ active: true, mode: 'engine', paramPage: 0, paramPages: 2 })
    expect(pagerText()).toBe('Page 1 of 2')
    expect(ids()).toEqual(flat.slice(0, 16))
  })

  it('the pager’s page is its own again once the K2 is not in Engine mode, or not there', () => {
    render('subtractive')
    const flat = flatPanelParams(getEngine('subtractive')).map((p) => p.id)
    act(() => pager('Next page').click())
    setK2({ active: true, mode: 'engine', paramPage: 0, paramPages: 2 })
    expect(ids()).toEqual(flat.slice(0, 16))
    setK2({ active: true, mode: 'mixer', paramPage: 0, paramPages: 2 })
    expect(ids()).toEqual(flat.slice(16))
    expect(pager('Next page').disabled).toBe(true)
    expect(pager('Previous page').disabled).toBe(false)
    setK2({ active: false, mode: 'engine', paramPage: 0, paramPages: 2 })
    expect(ids()).toEqual(flat.slice(16))
  })

  it('holds a stale K2 page to the pages the engine has', () => {
    render('fm')
    setK2({ active: true, mode: 'engine', paramPage: 1, paramPages: 2 })
    expect(cells()).toHaveLength(16)
    expect(ids()).toEqual(flatPanelParams(getEngine('fm')).map((p) => p.id))
  })

  it('the knobs view draws none of it', () => {
    render('fm', 'knobs')
    expect(host.querySelector('.k2-grid')).toBeNull()
    expect(host.querySelector('.group-row')).not.toBeNull()
  })
})
