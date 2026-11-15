// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LEVEL_FADER } from '../lib/fader-input.js'
import { TouchFader } from './TouchFader.js'

/**
 * The surface's level fader (#110) as a component: rendered into happy-dom and
 * driven by pointer events the way two fingers drive it.
 */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  // happy-dom has no pointer capture: the tests move pointers by hand.
  Element.prototype.setPointerCapture = () => {}
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

interface Spies {
  onChange: ReturnType<typeof vi.fn<(value: number, held: boolean) => void>>
  onRelease: ReturnType<typeof vi.fn<() => void>>
}

/** A fader that shows the value it is told, as a parent holding the state does. */
function render(start: number, spies?: Partial<Spies>) {
  const onChange = spies?.onChange ?? vi.fn<(value: number, held: boolean) => void>()
  const onRelease = spies?.onRelease ?? vi.fn<() => void>()
  let value = start
  const draw = () =>
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement(TouchFader, {
            range: LEVEL_FADER,
            value,
            defaultValue: 0,
            label: 'FM level',
            valueText: `${value} dB`,
            onChange: (next: number, held: boolean) => {
              value = next
              onChange(next, held)
              draw()
            },
            onRelease,
          }),
        ),
      )
    })
  draw()
  return { onChange, onRelease }
}

const faders = () => [...host.querySelectorAll<HTMLElement>('[role="slider"]')]
const fader = () => faders()[0] as HTMLElement

function pointer(type: string, target: Element, id: number, x: number, y: number, buttons = 1) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: id,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : buttons,
      }),
    )
  })
}

describe('TouchFader', () => {
  it('is a horizontal slider that reads out its value, and not a native range', () => {
    render(-12)
    expect(host.querySelector('input')).toBeNull()
    expect(fader().getAttribute('aria-orientation')).toBe('horizontal')
    expect(fader().getAttribute('aria-valuenow')).toBe('-12')
    expect(fader().getAttribute('aria-valuetext')).toBe('-12 dB')
    expect(fader().getAttribute('aria-label')).toBe('FM level')
  })

  it('drags relative to the value: pressing anywhere moves nothing, a slide moves it by travel', () => {
    const { onChange, onRelease } = render(-12)
    // Press at the far end of the track: no jump.
    pointer('pointerdown', fader(), 1, 300, 20)
    expect(onChange).not.toHaveBeenCalled()
    // 32 px along is a tenth of the 320 px travel: 9.6 dB of the 96 dB range, on the half-dB grid.
    pointer('pointermove', fader(), 1, 332, 20)
    expect(onChange).toHaveBeenLastCalledWith(-2.5, true)
    expect(onRelease).not.toHaveBeenCalled()
    pointer('pointerup', fader(), 1, 332, 20)
    expect(onRelease).toHaveBeenCalledOnce()
  })

  it('slows when the finger slides off the line: ×0.3 past 50 px, ×0.1 past 130 px', () => {
    const { onChange } = render(-48)
    pointer('pointerdown', fader(), 1, 100, 20)
    pointer('pointermove', fader(), 1, 132, 20 + 80) // 32 px along, 80 px off: 9.6 × 0.3
    expect(onChange).toHaveBeenLastCalledWith(-45, true)
    pointer('pointermove', fader(), 1, 164, 20 + 200) // 32 px more, 200 px off: 9.6 × 0.1
    expect(onChange).toHaveBeenLastCalledWith(-44, true)
  })

  it('moves two faders at once with two fingers, each its own', () => {
    const left = vi.fn<(value: number, held: boolean) => void>()
    const right = vi.fn<(value: number, held: boolean) => void>()
    let a = -12
    let b = -30
    const draw = () =>
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(TouchFader, {
              range: LEVEL_FADER,
              value: a,
              defaultValue: 0,
              label: 'A',
              valueText: '',
              onChange: (v: number, h: boolean) => {
                a = v
                left(v, h)
                draw()
              },
              onRelease: () => {},
            }),
            createElement(TouchFader, {
              range: LEVEL_FADER,
              value: b,
              defaultValue: 0,
              label: 'B',
              valueText: '',
              onChange: (v: number, h: boolean) => {
                b = v
                right(v, h)
                draw()
              },
              onRelease: () => {},
            }),
          ),
        )
      })
    draw()
    const [first, second] = faders() as [HTMLElement, HTMLElement]
    pointer('pointerdown', first, 1, 100, 20)
    pointer('pointerdown', second, 2, 400, 20)
    pointer('pointermove', first, 1, 132, 20)
    pointer('pointermove', second, 2, 368, 20)
    expect(left).toHaveBeenLastCalledWith(-2.5, true)
    expect(right).toHaveBeenLastCalledWith(-39.5, true)
  })

  it('lets a second finger on the same fader neither move nor end it', () => {
    const { onChange, onRelease } = render(-12)
    pointer('pointerdown', fader(), 1, 100, 20)
    pointer('pointerdown', fader(), 2, 200, 20)
    pointer('pointermove', fader(), 2, 232, 20)
    expect(onChange).not.toHaveBeenCalled()
    pointer('pointerup', fader(), 2, 232, 20)
    expect(onRelease).not.toHaveBeenCalled()
    pointer('pointermove', fader(), 1, 132, 20)
    expect(onChange).toHaveBeenCalledOnce()
  })

  it('resets to 0 dB on a double-tap, as a one-off and not held', () => {
    const { onChange, onRelease } = render(-12)
    const tap = () => {
      pointer('pointerdown', fader(), 1, 100, 20)
      pointer('pointerup', fader(), 1, 100, 20)
    }
    tap()
    expect(onChange).not.toHaveBeenCalled()
    tap()
    expect(onChange).toHaveBeenCalledExactlyOnceWith(0, false)
    expect(onRelease).toHaveBeenCalledTimes(2)
  })

  it('does not reset on a slide followed by a tap', () => {
    const { onChange } = render(-12)
    pointer('pointerdown', fader(), 1, 100, 20)
    pointer('pointermove', fader(), 1, 164, 20)
    pointer('pointerup', fader(), 1, 164, 20)
    onChange.mockClear()
    pointer('pointerdown', fader(), 1, 164, 20)
    pointer('pointerup', fader(), 1, 164, 20)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('moves by the arrows, the page keys and Home and End as a one-off', () => {
    const { onChange } = render(-12)
    const press = (key: string) =>
      act(() => {
        fader().dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        )
      })
    press('ArrowRight')
    expect(onChange).toHaveBeenLastCalledWith(-11.5, false)
    press('PageDown')
    expect(onChange).toHaveBeenLastCalledWith(-16.5, false)
    press('End')
    expect(onChange).toHaveBeenLastCalledWith(6, false)
  })

  it('opens no context menu on a press-and-hold', () => {
    render(-12)
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => {
      fader().dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
  })

  it('reports a release when it unmounts mid-drag, so nothing stays held', () => {
    const { onRelease } = render(-12)
    pointer('pointerdown', fader(), 1, 100, 20)
    act(() => root.unmount())
    expect(onRelease).toHaveBeenCalledOnce()
    root = createRoot(host)
  })
})
