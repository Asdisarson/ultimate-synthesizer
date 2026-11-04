// @vitest-environment happy-dom
import { defaultMixState, type LearnTarget } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror, mixEditor } from '../../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../../state/instrument.js'
import type { MixEdit } from '../../state/mix-editor.js'
import { LevelFader } from './LevelFader.js'

/** A level fader (#96): readout, edits through the mix editor, learn menu. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => defaultMixState())

const EDIT: MixEdit = { kind: 'strip', engine: 'fm', control: 'levelDb' }
const TARGET: LearnTarget = { kind: 'strip', engine: 'fm', control: 'levelDb' }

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

afterEach(async () => {
  act(() => root.unmount())
  host.remove()
  mixEditor.flush()
  // Let main's answer land so no override outlives the test.
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
})

function render(value: number, learnTarget?: LearnTarget, meter?: number) {
  act(() => {
    root.render(
      createElement(LevelFader, { label: 'FM level', value, edit: EDIT, learnTarget, meter }),
    )
  })
}

const fader = () => host.querySelector('input[type="range"]') as HTMLInputElement
const readout = () => host.querySelector('.mixer-db')?.textContent

/** What a drag or a keyboard step does to a native range: set its value, fire `input`. */
function move(to: number) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setter?.call(fader(), String(to))
    fader().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function rightClick() {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  act(() => {
    fader().dispatchEvent(event)
  })
  return event
}

describe('LevelFader', () => {
  it('shows main’s level as text and as the range value', () => {
    render(-6)
    expect(readout()).toBe('−6.0 dB')
    expect(fader().value).toBe('-6')
    expect(fader().getAttribute('aria-label')).toBe('FM level')
    expect(fader().getAttribute('aria-valuetext')).toBe('−6.0 dB')
    render(0)
    expect(readout()).toBe('0.0 dB')
  })

  it('a move shows at once and goes out as one strip level set on the frame flush', () => {
    render(-12)
    move(-11.5)
    expect(readout()).toBe('−11.5 dB')
    expect(invoke).not.toHaveBeenCalled()
    mixEditor.flush()
    expect(invoke).toHaveBeenCalledTimes(1)
    const [channel, params] = invoke.mock.calls[0] as [
      string,
      { strips: { fm: { levelDb: number } } },
    ]
    expect(channel).toBe('sc:mix')
    expect(params).toEqual({ action: 'set', strips: { fm: { levelDb: -11.5 } } })
    expect(params.strips.fm.levelDb).toBeGreaterThan(-12)
  })

  it('several moves in a frame fold into one set with the last value', () => {
    render(-12)
    move(-11.5)
    move(-11)
    move(-10.5)
    mixEditor.flush()
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('sc:mix', {
      action: 'set',
      strips: { fm: { levelDb: -10.5 } },
    })
  })

  it('letting go of a key sends what waits at once', () => {
    render(-12)
    move(-11.5)
    expect(invoke).not.toHaveBeenCalled()
    act(() => {
      fader().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }))
    })
    expect(invoke).toHaveBeenCalledWith('sc:mix', {
      action: 'set',
      strips: { fm: { levelDb: -11.5 } },
    })
  })

  it('a double-click brings the level back to 0 dB', () => {
    render(-12)
    act(() => {
      fader().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(readout()).toBe('0.0 dB')
    mixEditor.flush()
    expect(invoke).toHaveBeenCalledWith('sc:mix', { action: 'set', strips: { fm: { levelDb: 0 } } })
  })

  it('a right-click opens the learn menu when it has a learn target, and Learn MIDI sends it', () => {
    render(-6, TARGET)
    const event = rightClick()
    expect(event.defaultPrevented).toBe(true)
    expect(host.querySelector('.knob-menu')).not.toBeNull()
    act(() => (host.querySelector('[data-action="learn"]') as HTMLButtonElement).click())
    expect(invoke).toHaveBeenCalledWith('sc:engine', { op: 'learn', target: TARGET }, undefined)
    expect(host.querySelector('.knob-menu')).toBeNull()
  })

  it('a right-click without a learn target opens no menu and keeps the native one', () => {
    render(-6)
    const event = rightClick()
    expect(event.defaultPrevented).toBe(false)
    expect(host.querySelector('.knob-menu')).toBeNull()
  })

  it('a mapped fader wears its controller’s number', () => {
    act(() =>
      mirror.instrument.set({
        ...INITIAL_INSTRUMENT_STATE,
        rack: {
          midiLearn: { mappings: [{ channel: 2, controller: 7, target: TARGET }], learning: null },
        } as never,
      }),
    )
    render(-6, TARGET)
    expect((host.querySelector('.mixer-level') as HTMLElement).dataset.midi).toBe('CC 7 · ch 2')
    expect(host.querySelector('.knob-midi')?.textContent).toBe('7')
  })

  it('with a meter id, a stereo meter under the track follows that strip in the meter frames; without one, no meter (#96)', () => {
    render(0)
    expect(host.querySelector('.strip-meter')).toBeNull()

    render(0, undefined, 1)
    const covers = () =>
      [...host.querySelectorAll('.strip-meter .meter-cover')].map(
        (el) => (el as HTMLElement).style.transform,
      )
    // No frame yet (SC off): two tracks, fully covered.
    expect(covers()).toEqual(['scaleX(1)', 'scaleX(1)'])

    // A frame with FM (strip 1) sounding and subtractive (strip 0) silent.
    act(() =>
      mirror.meter.set({
        peaks: [0.5, 0.5],
        rms: [0.2, 0.2],
        strips: [
          { peaks: [0, 0], rms: [0, 0] },
          { peaks: [0.5, 0.25], rms: [0.25, 0.125] },
        ],
      }),
    )
    const [left, right] = covers()
    expect(left).not.toBe('scaleX(1)')
    expect(right).not.toBe('scaleX(1)')
    expect(left).not.toBe(right)
    const peaks = [...host.querySelectorAll('.strip-meter .meter-peak')].map(
      (el) => (el as HTMLElement).dataset.on,
    )
    expect(peaks).toEqual(['true', 'true'])

    // A frame without the strips (none reported yet): covered again.
    act(() => mirror.meter.set({ peaks: [0.5, 0.5], rms: [0.2, 0.2] }))
    expect(covers()).toEqual(['scaleX(1)', 'scaleX(1)'])
  })
})
