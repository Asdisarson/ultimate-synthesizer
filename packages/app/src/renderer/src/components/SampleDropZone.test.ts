// @vitest-environment happy-dom
import { getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror } from '../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../state/instrument.js'
import { SampleDropZone } from './SampleDropZone.js'

/**
 * The sample module on the Mac with the Sampler's slices (#132): the overview
 * shows where each slice starts and lets a pointer drag it, and the Slices row
 * cuts the sample. What the surface shows of it is in surface-components.test.ts.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const sampler = getEngine('sampler')
const invoke = vi.fn(async (_channel: string, ..._args: unknown[]): Promise<unknown> => ({}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockReset()
  invoke.mockImplementation(async () => ({}))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
})

const LOADED = {
  name: 'break.wav',
  path: '/Users/someone/break.wav',
  isDefault: false,
  format: 'wav',
  sampleRate: 44_100,
  channels: 1,
  frames: 88_200,
  seconds: 2,
  bufnum: 257,
}

/** Main's state as the module reads it: SC ready, a sample loaded, these slices. */
function state(
  slices: { points: number[]; frames: number | null } | undefined,
  opts: { ready?: boolean } = {},
): void {
  const ready = opts.ready ?? true
  mirror.instrument.set({
    ...INITIAL_INSTRUMENT_STATE,
    app: { ...INITIAL_INSTRUMENT_STATE.app, sessionState: ready ? 'ready' : 'off' },
    rack: {
      samples: ready ? { sampler: LOADED, granular: LOADED } : {},
      storedSamples: {},
      unavailable: {},
      slices: slices ? { sampler: slices } : {},
    } as never,
  })
}

function mount(engine = sampler): HTMLElement {
  const markers = (engine.id === 'sampler' ? ['start', 'end'] : ['position']).map((id) => ({
    param: engine.params.find((param) => param.id === id) as ParamDef,
    value: id === 'end' ? 1 : 0,
    onDrag: vi.fn<(value: number) => void>(),
    onRelease: vi.fn<() => void>(),
  }))
  act(() => {
    root.render(createElement(SampleDropZone, { engine, markers }))
  })
  const plot = host.querySelector('.sample-plot') as HTMLElement
  plot.getBoundingClientRect = () => ({ left: 0, width: 400, top: 0, height: 100 }) as DOMRect
  plot.setPointerCapture = () => {}
  return plot
}

/** A mouse event on the overview at `x` of its 400 px. */
function mouse(plot: Element, type: string, x: number): void {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, {
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: x,
    clientY: 50,
    ctrlKey: false,
  })
  act(() => {
    plot.dispatchEvent(event)
  })
}

const button = (name: string | RegExp): HTMLButtonElement => {
  const found = [...host.querySelectorAll('button')].find((el) => {
    const label = el.getAttribute('aria-label') ?? el.textContent ?? ''
    return typeof name === 'string' ? label === name : name.test(label)
  })
  if (!found) throw new Error(`no button ${name}`)
  return found
}
const click = async (name: string | RegExp): Promise<void> => {
  await act(async () => {
    button(name).click()
  })
}
const sliceLines = () => [...host.querySelectorAll<HTMLElement>('.sample-slice')]
const engineCommands = () =>
  invoke.mock.calls.filter(([channel]) => channel === 'sc:engine').map(([, cmd]) => cmd)

describe('the overview of a kit', () => {
  it('shows a line where each slice starts, flagged with its note, in place of Start and End', () => {
    state({ points: [0, 0.25, 0.5, 0.75], frames: null })
    mount()
    expect(sliceLines().map((line) => line.style.left)).toEqual(['0%', '25%', '50%', '75%'])
    expect(sliceLines().map((line) => line.textContent)).toEqual(['C1', 'C♯1', 'D1', 'D♯1'])
    expect(host.querySelectorAll('.sample-marker')).toHaveLength(0)
    expect(host.textContent).toContain('4 slices, C1 to D♯1')
  })

  it('without slices it is the overview as ever: Start and End, and no slice line', () => {
    state(undefined)
    mount()
    expect(sliceLines()).toEqual([])
    expect(host.querySelectorAll('.sample-marker')).toHaveLength(2)
  })

  it('a mouse press takes the nearest slice point, it follows the pointer, and the release sends it once', () => {
    state({ points: [0, 0.25, 0.5, 0.75], frames: null })
    const plot = mount()
    mouse(plot, 'pointerdown', 120) // 30% across: the second point's (25%)
    expect(sliceLines()[1]?.style.left).toBe('30%')
    mouse(plot, 'pointermove', 160)
    expect(sliceLines()[1]?.style.left).toBe('40%')
    expect(engineCommands()).toEqual([])
    mouse(plot, 'pointerup', 160)
    expect(engineCommands()).toEqual([{ op: 'slices', action: 'set', points: [0, 0.4, 0.5, 0.75] }])
  })

  it('a dragged point stops short of the next one', () => {
    state({ points: [0, 0.25, 0.5, 0.75], frames: null })
    const plot = mount()
    mouse(plot, 'pointerdown', 104)
    mouse(plot, 'pointermove', 390)
    expect(sliceLines()[1]?.style.left).toBe('49.5%')
    mouse(plot, 'pointerup', 390)
  })

  it('a press that moves nothing sends nothing', () => {
    state({ points: [0, 0.25, 0.5, 0.75], frames: null })
    const plot = mount()
    mouse(plot, 'pointerdown', 100)
    mouse(plot, 'pointerup', 100)
    expect(engineCommands()).toEqual([])
  })

  it('marks slices cut from another sample as stale, and says so', () => {
    state({ points: [0, 0.3], frames: 1000 })
    mount()
    expect(sliceLines().every((line) => line.hasAttribute('data-stale'))).toBe(true)
    expect(host.textContent).toContain('Cut from another sample')
  })
})

describe('the Slices row', () => {
  it('cuts the sample into as many equal slices as the stepper says', async () => {
    state(undefined)
    mount()
    await click('More slices')
    await click('Cut in 9')
    await click('Fewer slices')
    await click('Fewer slices')
    await click('Cut in 7')
    expect(engineCommands()).toEqual([
      { op: 'slices', action: 'equal', count: 9 },
      { op: 'slices', action: 'equal', count: 7 },
    ])
  })

  it('cuts at the onsets, and shows why when that fails', async () => {
    state(undefined)
    mount()
    await click('Cut at onsets')
    expect(engineCommands()).toEqual([{ op: 'slices', action: 'detect' }])
    invoke.mockImplementation(async () => {
      throw new Error(
        "Error invoking remote method 'sc:engine': Error: found no onsets to cut break.wav at",
      )
    })
    await click('Cut at onsets')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'found no onsets to cut break.wav at',
    )
  })

  it('needs SuperCollider for the onsets, not for an equal division', () => {
    state(undefined, { ready: false })
    mount()
    expect(button('Cut at onsets').disabled).toBe(true)
    expect(button('Cut in 8').disabled).toBe(false)
  })

  it('Clear is there to press only while there are slices, and clears them', async () => {
    state(undefined)
    mount()
    expect(button('Clear slices').disabled).toBe(true)
    state({ points: [0, 0.5], frames: null })
    mount()
    expect(button('Clear slices').disabled).toBe(false)
    await click('Clear slices')
    expect(engineCommands()).toEqual([{ op: 'slices', action: 'clear' }])
  })

  it('a drag main refuses goes back to where main has the slices, with the reason shown', async () => {
    state({ points: [0, 0.25, 0.5, 0.75], frames: null })
    const plot = mount()
    invoke.mockImplementation(async () => {
      throw new Error('the engine store is disposed')
    })
    mouse(plot, 'pointerdown', 120)
    await act(async () => {
      mouse(plot, 'pointerup', 120)
    })
    expect(sliceLines()[1]?.style.left).toBe('25%')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('disposed')
  })

  it('a dragged point stays put after the release until main’s slices have moved', async () => {
    state({ points: [0, 0.25, 0.5, 0.75], frames: null })
    const plot = mount()
    mouse(plot, 'pointerdown', 120)
    await act(async () => {
      mouse(plot, 'pointerup', 120)
    })
    // Main has answered the command; its state event is not in yet.
    expect(sliceLines()[1]?.style.left).toBe('30%')
    act(() => state({ points: [0, 0.3, 0.5, 0.75], frames: 88_200 }))
    expect(sliceLines()[1]?.style.left).toBe('30%')
    // And from then on main's word stands.
    act(() => state({ points: [0, 0.4, 0.5, 0.75], frames: 88_200 }))
    expect(sliceLines()[1]?.style.left).toBe('40%')
  })

  it('is the Sampler’s alone: the granular engine has no slices', () => {
    state(undefined)
    mount(getEngine('granular'))
    expect(host.querySelector('.sample-slices')).toBeNull()
    expect(host.textContent).not.toContain('Cut at onsets')
  })
})
