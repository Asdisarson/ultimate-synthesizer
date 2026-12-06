// @vitest-environment happy-dom
import {
  defaultMixState,
  getEngine,
  type LearnTarget,
  type ParamDef,
  type PresetStatus,
} from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Knob } from '../components/Knob.js'
import { MasterSection } from '../components/MasterSection.js'
import { LevelFader } from '../components/mixer/LevelFader.js'
import { MacroBank } from '../components/mixer/MacroBank.js'
import { ParamControl } from '../components/ParamControl.js'
import { type PresetActions, PresetBar } from '../components/PresetBar.js'
import { SampleDropZone } from '../components/SampleDropZone.js'
import { mirror, mixEditor } from '../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../state/instrument.js'

/**
 * The shared components as the control surface draws them (#110): the page
 * root says `data-surface`, and what is the Mac's alone is not there.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const fm = getEngine('fm')
const cutoff = getEngine('subtractive').params.find((p) => p.id === 'cutoff') as ParamDef
const TARGET: LearnTarget = { kind: 'strip', engine: 'fm', control: 'levelDb' }
const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => defaultMixState())

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Element.prototype.setPointerCapture = () => {}
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  mirror.instrument.set(INITIAL_INSTRUMENT_STATE)
  document.documentElement.setAttribute('data-surface', '')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  act(() => root.unmount())
  host.remove()
  document.documentElement.removeAttribute('data-surface')
  mixEditor.flush()
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
})

function pointer(type: string, target: Element, id: number, x: number, y: number) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: id,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
      }),
    )
  })
}

describe('a knob under a finger', () => {
  function mount(values: Record<string, number>) {
    const changes: [string, number, boolean][] = []
    const releases: string[] = []
    const draw = () =>
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            ...['a', 'b'].map((id) =>
              createElement(Knob, {
                key: id,
                param: cutoff,
                value: values[id] as number,
                valueText: id,
                labelledBy: id,
                onChange: (value: number, held: boolean) => {
                  values[id] = value
                  changes.push([id, value, held])
                  draw()
                },
                onRelease: () => releases.push(id),
              }),
            ),
          ),
        )
      })
    draw()
    return { changes, releases, knobs: [...host.querySelectorAll<HTMLElement>('.knob')] }
  }

  it('turns by 320 px for the full range, and slower when the finger slides sideways', () => {
    const values = { a: 1000, b: 1000 }
    const { changes, knobs } = mount(values)
    const [a, b] = knobs as [HTMLElement, HTMLElement]
    pointer('pointerdown', a, 1, 100, 400)
    pointer('pointermove', a, 1, 100, 400 - 32)
    const straight = changes.at(-1)?.[1] as number
    pointer('pointerdown', b, 2, 100, 400)
    pointer('pointermove', b, 2, 200, 400 - 32) // 100 px off: ×0.3
    const slowed = changes.at(-1)?.[1] as number
    expect(straight).toBeGreaterThan(1000)
    // Both rose by a share of the travel (an exp scale): the slowed one by 0.3 of the other.
    expect(Math.log(slowed / 1000) / Math.log(straight / 1000)).toBeCloseTo(0.3, 1)
  })

  it('two knobs turn at once under two fingers, each held and released on its own', () => {
    const values = { a: 1000, b: 2000 }
    const { changes, releases, knobs } = mount(values)
    const [a, b] = knobs as [HTMLElement, HTMLElement]
    pointer('pointerdown', a, 1, 100, 400)
    pointer('pointerdown', b, 2, 500, 400)
    pointer('pointermove', a, 1, 100, 360)
    pointer('pointermove', b, 2, 500, 360)
    expect(changes.map(([id, , held]) => [id, held])).toEqual([
      ['a', true],
      ['b', true],
    ])
    pointer('pointerup', a, 1, 100, 360)
    expect(releases).toEqual(['a'])
    pointer('pointermove', b, 2, 500, 340)
    expect(changes.at(-1)?.[0]).toBe('b')
  })

  it('resets to the default on a double-tap, as a one-off', () => {
    const values = { a: 1000, b: 1000 }
    const { changes, knobs } = mount(values)
    const [a] = knobs as [HTMLElement]
    for (let i = 0; i < 2; i++) {
      pointer('pointerdown', a, 1, 100, 400)
      pointer('pointerup', a, 1, 100, 400)
    }
    expect(changes).toEqual([['a', cutoff.default, false]])
  })

  it('does not reset on two taps with a drag between them', () => {
    const values = { a: 1000, b: 1000 }
    const { changes, knobs } = mount(values)
    const [a] = knobs as [HTMLElement]
    pointer('pointerdown', a, 1, 100, 400)
    pointer('pointerup', a, 1, 100, 400)
    pointer('pointerdown', a, 1, 100, 400)
    pointer('pointermove', a, 1, 100, 340)
    pointer('pointerup', a, 1, 100, 340)
    expect(changes.every(([, value]) => value !== cutoff.default)).toBe(true)
  })

  it('opens no learn menu on a press-and-hold, and the callout is suppressed', () => {
    act(() => {
      root.render(
        createElement(ParamControl, {
          param: cutoff,
          value: 1000,
          onChange: () => {},
          onRelease: () => {},
          learnActions: { learn: vi.fn(), unlearn: vi.fn(), cancel: vi.fn() },
        }),
      )
    })
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => {
      host.querySelector('.knob')?.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(host.querySelector('.knob-menu')).toBeNull()
  })

  it('shows no learn badge or pulse for a mapped or waiting knob', () => {
    act(() => {
      root.render(
        createElement(ParamControl, {
          param: cutoff,
          value: 1000,
          onChange: () => {},
          onRelease: () => {},
          learn: {
            mapped: {
              channel: 1,
              controller: 74,
              target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
            },
            learning: true,
          },
          learnActions: { learn: vi.fn(), unlearn: vi.fn(), cancel: vi.fn() },
        }),
      )
    })
    expect(host.querySelector('.knob-midi')).toBeNull()
    expect(host.querySelector('.param')?.getAttribute('data-learning')).toBeNull()
    expect(host.querySelector('.param')?.getAttribute('data-midi')).toBeNull()
  })
})

describe('the mixer’s fader', () => {
  const EDIT = { kind: 'strip', engine: 'fm', control: 'levelDb' } as const
  const draw = (value: number) =>
    act(() => {
      root.render(
        createElement(LevelFader, { label: 'FM level', value, edit: EDIT, learnTarget: TARGET }),
      )
    })
  const fader = () => host.querySelector('[role="slider"]') as HTMLElement

  it('is the finger’s own fader with no native range, no learn menu and no badge', () => {
    draw(-12)
    expect(host.querySelector('input[type="range"]')).toBeNull()
    expect(fader().getAttribute('aria-valuenow')).toBe('-12')
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => {
      fader().dispatchEvent(event)
    })
    expect(host.querySelector('.knob-menu')).toBeNull()
  })

  it('goes through the mix editor: a drag sends the level, a double-tap sends 0 dB', () => {
    draw(-12)
    pointer('pointerdown', fader(), 1, 100, 20)
    pointer('pointermove', fader(), 1, 132, 20)
    expect(host.querySelector('.mixer-db')?.textContent).toBe('−2.5 dB')
    pointer('pointerup', fader(), 1, 132, 20)
    expect(invoke).toHaveBeenCalledWith('sc:mix', {
      action: 'set',
      strips: { fm: { levelDb: -2.5 } },
    })
    invoke.mockClear()
    for (let i = 0; i < 2; i++) {
      pointer('pointerdown', fader(), 1, 100, 20)
      pointer('pointerup', fader(), 1, 100, 20)
    }
    mixEditor.flush()
    expect(invoke).toHaveBeenCalledWith('sc:mix', { action: 'set', strips: { fm: { levelDb: 0 } } })
  })

  it('keeps showing the finger’s value while main reports another, until it lets go', () => {
    draw(-12)
    pointer('pointerdown', fader(), 1, 100, 20)
    pointer('pointermove', fader(), 1, 132, 20)
    draw(-40) // main's value, from the Mac, meanwhile
    expect(fader().getAttribute('aria-valuenow')).toBe('-2.5')
  })

  it('has the mixer’s hint say learn is done on the Mac', () => {
    act(() => {
      root.render(createElement(MacroBank))
    })
    expect(host.querySelector('.mixer-hint')?.textContent).toBe('MIDI learn is done on the Mac')
  })
})

describe('the master fader', () => {
  it('is the finger’s own fader, holding its value over main’s until every send answered', async () => {
    let answer!: () => void
    const onChange = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          answer = resolve
        }),
    )
    const draw = (db: number) =>
      act(() => {
        root.render(createElement(MasterSection, { db, onChange }))
      })
    draw(-6)
    const fader = host.querySelector('[role="slider"]') as HTMLElement
    expect(host.querySelector('input')).toBeNull()
    pointer('pointerdown', fader, 1, 100, 20)
    pointer('pointermove', fader, 1, 132, 20)
    expect(onChange).toHaveBeenLastCalledWith(3.5)
    draw(-40)
    expect(fader.getAttribute('aria-valuenow')).toBe('3.5')
    pointer('pointerup', fader, 1, 132, 20)
    // Released, but the send has not answered: still the finger's value.
    expect(fader.getAttribute('aria-valuenow')).toBe('3.5')
    await act(async () => {
      answer()
      for (let i = 0; i < 5; i++) await Promise.resolve()
    })
    expect(fader.getAttribute('aria-valuenow')).toBe('-40')
  })
})

describe('the preset bar', () => {
  const NONE: PresetStatus = { name: null, factory: false, dirty: false }
  const user = (name: string): PresetStatus => ({ name, factory: false, dirty: true })
  function bar(status: PresetStatus, userNames: string[] = []) {
    const actions: PresetActions = {
      pick: vi.fn(async () => {}),
      save: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    }
    act(() => {
      root.render(
        createElement(PresetBar, { engine: fm, status, params: undefined, userNames, actions }),
      )
    })
    return actions
  }
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  const click = async (label: string) => {
    await act(async () => {
      button(label)?.click()
    })
  }

  it('has no Delete, even on a preset of the user’s own', () => {
    bar(user('Mine'), ['Mine'])
    expect(button('Delete')).toBeUndefined()
    expect(host.querySelector('.button-danger')).toBeNull()
  })

  it('asks before Save overwrites a user preset, with the replace confirm Save as… uses', async () => {
    const actions = bar(user('Mine'), ['Mine'])
    await click('Save')
    expect(actions.save).not.toHaveBeenCalled()
    expect(host.querySelector('.preset-bar')?.getAttribute('data-mode')).toBe('replace')
    expect(host.textContent).toContain('Replace “Mine”?')
    await click('Replace')
    expect(actions.save).toHaveBeenCalledExactlyOnceWith('Mine')
  })

  it('Cancel on the confirm saves nothing', async () => {
    const actions = bar(user('Mine'), ['Mine'])
    await click('Save')
    await click('Cancel')
    expect(actions.save).not.toHaveBeenCalled()
    expect(host.querySelector('.preset-bar')?.getAttribute('data-mode')).toBe('idle')
  })

  it('on Init, Save still asks for a name, and uses no window.confirm', async () => {
    const confirm = vi.fn()
    window.confirm = confirm
    const actions = bar(NONE)
    await click('Save')
    expect(host.querySelector('input.preset-name')).not.toBeNull()
    expect(actions.save).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  })
})

/** The sampler's Start and End markers with spies for their drags. */
function samplerMarkers(values: { start: number; end: number }) {
  const engine = getEngine('sampler')
  return (['start', 'end'] as const).map((id) => ({
    param: engine.params.find((param) => param.id === id) as ParamDef,
    value: values[id],
    onDrag: vi.fn<(value: number) => void>(),
    onRelease: vi.fn<() => void>(),
  }))
}

/** A touch on the overview at `x` of its 400 px (happy-dom lays nothing out, so the box is given). */
function touch(plot: Element, type: string, x: number, y = 50): void {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, {
    pointerId: 7,
    pointerType: 'touch',
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: x,
    clientY: y,
    ctrlKey: false,
  })
  act(() => {
    plot.dispatchEvent(event)
  })
}

describe('the sample overview under a finger (#114)', () => {
  function overview(values = { start: 0.1, end: 0.9 }, loop = false) {
    const markers = samplerMarkers(values)
    act(() => {
      root.render(createElement(SampleDropZone, { engine: getEngine('sampler'), markers, loop }))
    })
    const plot = host.querySelector('.sample-plot') as HTMLElement
    plot.getBoundingClientRect = () => ({ left: 0, width: 400, top: 0, height: 100 }) as DOMRect
    plot.setPointerCapture = () => {}
    return { markers, plot }
  }

  it('shows Start and End, and tints the stretch between them only while Loop is on', () => {
    overview({ start: 0.25, end: 0.75 }, false)
    const flags = [...host.querySelectorAll('.sample-marker-label')].map((el) => el.textContent)
    expect(flags).toEqual(['Start', 'End'])
    expect(host.querySelector('.sample-loop')).toBeNull()
    overview({ start: 0.25, end: 0.75 }, true)
    const loop = host.querySelector('.sample-loop') as HTMLElement
    expect(loop.style.left).toBe('25%')
    expect(loop.style.width).toBe('50%')
  })

  it('a tap moves nothing', () => {
    const { markers, plot } = overview()
    touch(plot, 'pointerdown', 200)
    touch(plot, 'pointerup', 200)
    for (const marker of markers) {
      expect(marker.onDrag).not.toHaveBeenCalled()
      expect(marker.onRelease).not.toHaveBeenCalled()
    }
  })

  it('a finger that slides sideways takes the nearest marker, which then follows it; lifting releases once', () => {
    const { markers, plot } = overview()
    const [start, end] = markers
    touch(plot, 'pointerdown', 80) // 20% across: nearer Start (10%) than End (90%)
    touch(plot, 'pointermove', 84) // within the slop: still nothing
    expect(start?.onDrag).not.toHaveBeenCalled()
    touch(plot, 'pointermove', 160) // 40% across
    expect(start?.onDrag).toHaveBeenLastCalledWith(0.4)
    expect(end?.onDrag).not.toHaveBeenCalled()
    touch(plot, 'pointerup', 160)
    expect(start?.onRelease).toHaveBeenCalledTimes(1)
    expect(end?.onRelease).not.toHaveBeenCalled()
  })

  it('End follows a finger that starts nearer it, and never passes Start', () => {
    const { markers, plot } = overview()
    const [start, end] = markers
    touch(plot, 'pointerdown', 340) // 85% across: End's
    touch(plot, 'pointermove', 20) // dragged far left of Start (10%)
    expect(end?.onDrag).toHaveBeenLastCalledWith(0.11)
    expect(start?.onDrag).not.toHaveBeenCalled()
    touch(plot, 'pointercancel', 20) // the browser took the touch
    expect(end?.onRelease).toHaveBeenCalledTimes(1)
  })
})

describe('the sample module', () => {
  it('only shows the sample: no Load sample, no built-in, no drop cue, and a drop is not taken', () => {
    act(() => {
      root.render(
        createElement(SampleDropZone, {
          engine: getEngine('sampler'),
          markers: samplerMarkers({ start: 0, end: 1 }),
        }),
      )
    })
    expect(host.textContent).not.toContain('Load sample')
    expect(host.textContent).not.toContain('drop a sound file')
    expect(host.querySelector('.sample-actions')).toBeNull()
    expect(host.querySelector('.sample-file')).not.toBeNull()
    const over = new Event('dragenter', { bubbles: true, cancelable: true })
    Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'] } })
    act(() => {
      host.querySelector('.sample-area')?.dispatchEvent(over)
    })
    expect(over.defaultPrevented).toBe(false)
    expect(host.querySelector('.sample-drop-cue')).toBeNull()
  })

  it('shows a kit’s slices and never moves or cuts one: that is the Mac’s (#132)', () => {
    mirror.instrument.set({
      ...INITIAL_INSTRUMENT_STATE,
      rack: {
        samples: {},
        storedSamples: {},
        unavailable: {},
        slices: { sampler: { points: [0, 0.25, 0.5, 0.75], frames: null } },
      } as never,
    })
    act(() => {
      root.render(
        createElement(SampleDropZone, {
          engine: getEngine('sampler'),
          markers: samplerMarkers({ start: 0, end: 1 }),
        }),
      )
    })
    const lines = [...host.querySelectorAll<HTMLElement>('.sample-slice')]
    expect(lines.map((line) => line.textContent)).toEqual(['C1', 'C♯1', 'D1', 'D♯1'])
    expect(host.textContent).toContain('4 slices, C1 to D♯1')
    // No Slices row, and Start and End stand down as on the Mac.
    expect(host.querySelector('.sample-slices')).toBeNull()
    expect(host.querySelectorAll('.sample-marker')).toHaveLength(0)
    const plot = host.querySelector('.sample-plot') as HTMLElement
    plot.getBoundingClientRect = () => ({ left: 0, width: 400, top: 0, height: 100 }) as DOMRect
    plot.setPointerCapture = () => {}
    touch(plot, 'pointerdown', 110)
    touch(plot, 'pointermove', 180)
    touch(plot, 'pointerup', 180)
    expect(lines.map((line) => line.style.left)).toEqual(['0%', '25%', '50%', '75%'])
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sc:engine')).toEqual([])
  })
})
