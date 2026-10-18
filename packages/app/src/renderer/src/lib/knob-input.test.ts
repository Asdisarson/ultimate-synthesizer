import { getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import {
  applyMove,
  cancelOnBlur,
  DRAG_FULL_RANGE_PX,
  DragGesture,
  dragMove,
  holdsParam,
  type KeyInput,
  type KnobMove,
  keyMove,
  NormTracker,
  nudge,
  WHEEL_NOTCH_PX,
  type WheelInput,
  wheelMove,
} from './knob-input.js'
import { fromNorm, quantize, toNorm } from './param-math.js'

function paramOf(engineId: Parameters<typeof getEngine>[0], id: string): ParamDef {
  const param = getEngine(engineId).params.find((p) => p.id === id)
  if (!param) throw new Error(`no param ${engineId}.${id}`)
  return param
}

const cutoff = paramOf('subtractive', 'cutoff') // 30..18000 Hz, exp, step 1
const attack = paramOf('subtractive', 'attack') // 0.001..10 s, exp, step 0.001
const partials = paramOf('additive', 'partials') // 1..32, int
const tune = paramOf('sampler', 'tune') // −24..24 st, lin, step 0.01
const sub = paramOf('subtractive', 'sub') // 0..1, lin, step 0.001

function key(name: string, mods: Partial<Omit<KeyInput, 'key'>> = {}): KeyInput {
  return { key: name, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods }
}

function wheel(spec: Partial<WheelInput>): WheelInput {
  return {
    deltaX: 0,
    deltaY: 0,
    deltaMode: 0,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...spec,
  }
}

describe('keyMove', () => {
  it('moves 1% of the knob per arrow, up/right raising and down/left lowering', () => {
    expect(keyMove(key('ArrowUp'))).toEqual({ by: 0.01 })
    expect(keyMove(key('ArrowRight'))).toEqual({ by: 0.01 })
    expect(keyMove(key('ArrowDown'))).toEqual({ by: -0.01 })
    expect(keyMove(key('ArrowLeft'))).toEqual({ by: -0.01 })
  })

  it('moves 10% per page key', () => {
    expect(keyMove(key('PageUp'))).toEqual({ by: 0.1 })
    expect(keyMove(key('PageDown'))).toEqual({ by: -0.1 })
  })

  it('moves a tenth as far with Shift held', () => {
    const by = (move: KnobMove | null) => (move && 'by' in move ? move.by : Number.NaN)
    expect(by(keyMove(key('ArrowUp', { shiftKey: true })))).toBeCloseTo(0.001, 12)
    expect(by(keyMove(key('ArrowLeft', { shiftKey: true })))).toBeCloseTo(-0.001, 12)
    expect(by(keyMove(key('PageDown', { shiftKey: true })))).toBeCloseTo(-0.01, 12)
  })

  it('jumps to the ends on Home and End', () => {
    expect(keyMove(key('Home'))).toEqual({ to: 'min' })
    expect(keyMove(key('End'))).toEqual({ to: 'max' })
  })

  it('leaves every other key, and any ⌘ / Ctrl / Alt chord, to the rest of the app', () => {
    expect(keyMove(key('KeyA'))).toBeNull()
    expect(keyMove(key('Enter'))).toBeNull()
    expect(keyMove(key('Tab'))).toBeNull()
    expect(keyMove(key('ArrowUp', { metaKey: true }))).toBeNull()
    expect(keyMove(key('ArrowUp', { ctrlKey: true }))).toBeNull()
    expect(keyMove(key('Home', { altKey: true }))).toBeNull()
  })
})

describe('wheelMove', () => {
  it('moves 1% per wheel notch, wheel-up raising', () => {
    expect(wheelMove(wheel({ deltaY: -WHEEL_NOTCH_PX }))).toBeCloseTo(0.01, 12)
    expect(wheelMove(wheel({ deltaY: WHEEL_NOTCH_PX }))).toBeCloseTo(-0.01, 12)
    expect(wheelMove(wheel({ deltaY: -3 * WHEEL_NOTCH_PX }))).toBeCloseTo(0.03, 12)
  })

  it('is one Chromium-on-macOS wheel tick per notch (40 px)', () => {
    expect(WHEEL_NOTCH_PX).toBe(40)
  })

  it('moves 0.1% per notch with Shift held', () => {
    expect(wheelMove(wheel({ deltaY: -WHEEL_NOTCH_PX, shiftKey: true }))).toBeCloseTo(0.001, 12)
  })

  it('reads Shift+wheel turned sideways by macOS (deltaY 0, deltaX set)', () => {
    const sideways = wheel({ deltaX: -WHEEL_NOTCH_PX, shiftKey: true })
    expect(wheelMove(sideways)).toBeCloseTo(0.001, 12)
  })

  it('ignores a plain sideways swipe', () => {
    expect(wheelMove(wheel({ deltaX: -WHEEL_NOTCH_PX }))).toBe(0)
  })

  it('moves a trackpad in proportion to its pixels', () => {
    expect(wheelMove(wheel({ deltaY: -4 }))).toBeCloseTo(0.001, 12)
  })

  it('counts a line as a notch and a page as ten', () => {
    expect(wheelMove(wheel({ deltaY: -1, deltaMode: 1 }))).toBeCloseTo(0.01, 12)
    expect(wheelMove(wheel({ deltaY: -1, deltaMode: 2 }))).toBeCloseTo(0.1, 12)
  })

  it('leaves pinch-zoom and ⌘-scroll alone', () => {
    expect(wheelMove(wheel({ deltaY: -WHEEL_NOTCH_PX, ctrlKey: true }))).toBe(0)
    expect(wheelMove(wheel({ deltaY: -WHEEL_NOTCH_PX, metaKey: true }))).toBe(0)
  })
})

describe('dragMove', () => {
  it('spans the full range in 200 px of vertical drag, up raising', () => {
    expect(DRAG_FULL_RANGE_PX).toBe(200)
    expect(dragMove(-200, false)).toBeCloseTo(1, 12)
    expect(dragMove(20, false)).toBeCloseTo(-0.1, 12)
  })

  it('moves a tenth as far with Shift held', () => {
    expect(dragMove(-200, true)).toBeCloseTo(0.1, 12)
    expect(dragMove(10, true)).toBeCloseTo(-0.005, 12)
  })
})

describe('DragGesture', () => {
  const press = (pointerId: number, clientY: number, button = 0) => ({ pointerId, clientY, button })
  const at = (pointerId: number, clientY: number, buttons = 1, shiftKey = false) => ({
    pointerId,
    clientY,
    buttons,
    shiftKey,
  })

  it('holds the param for a one-off change (wheel, key, double-click) made while a drag runs — never un-holds it mid-drag', () => {
    const drag = new DragGesture()
    expect(holdsParam(drag, false)).toBe(false)
    expect(holdsParam(drag, true)).toBe(true)
    drag.start(press(1, 100))
    expect(holdsParam(drag, false)).toBe(true)
    drag.end(1)
    expect(holdsParam(drag, false)).toBe(false)
  })

  it('turns vertical moves of the pressing pointer into travel', () => {
    const drag = new DragGesture()
    expect(drag.start(press(1, 100))).toBe(true)
    expect(drag.move(at(1, 80))).toBeCloseTo(0.1, 12)
    expect(drag.move(at(1, 90, 1, true))).toBeCloseTo(-0.005, 12)
  })

  it('starts only on the primary button', () => {
    const drag = new DragGesture()
    expect(drag.start(press(1, 100, 2))).toBe(false)
    expect(drag.move(at(1, 80))).toBeNull()
  })

  it('ends when a move arrives with the primary button up (a release it never saw)', () => {
    const drag = new DragGesture()
    drag.start(press(1, 100))
    expect(drag.move(at(1, 50, 0))).toBeNull()
    expect(drag.move(at(1, 40, 1))).toBeNull()
    expect(drag.active).toBe(false)
  })

  it("ignores another pointer's press, moves and release while a drag runs", () => {
    const drag = new DragGesture()
    drag.start(press(1, 100))
    expect(drag.start(press(2, 300))).toBe(false)
    expect(drag.move(at(2, 200))).toBeNull()
    drag.end(2)
    expect(drag.active).toBe(true)
    expect(drag.move(at(1, 80))).toBeCloseTo(0.1, 12)
  })

  it('ends on its own pointer, and moves after that do nothing', () => {
    const drag = new DragGesture()
    drag.start(press(1, 100))
    drag.end(1)
    expect(drag.active).toBe(false)
    expect(drag.move(at(1, 50))).toBeNull()
    expect(drag.start(press(2, 10))).toBe(true)
  })

  // The panel holds a dragged param over main's echoes until the drag ends (#26):
  // every way a drag can end must report it, or the param stays masked for good.
  describe('reports every end of a drag, once', () => {
    const setupEnds = () => {
      const ends = vi.fn()
      const drag = new DragGesture(ends)
      drag.start(press(1, 100))
      return { drag, ends }
    }

    it('on its own pointer’s release (pointerup / pointercancel / lost capture)', () => {
      const { drag, ends } = setupEnds()
      drag.end(1)
      drag.end(1)
      expect(ends).toHaveBeenCalledOnce()
    })

    it('on a move that arrives with the button already up (a release it never saw)', () => {
      const { drag, ends } = setupEnds()
      drag.move(at(1, 90))
      expect(ends).not.toHaveBeenCalled()
      drag.move(at(1, 80, 0))
      drag.move(at(1, 70, 0))
      expect(ends).toHaveBeenCalledOnce()
    })

    it('on cancel (window blur, unmount), whatever pointer holds it', () => {
      const { drag, ends } = setupEnds()
      drag.cancel()
      drag.cancel()
      expect(drag.active).toBe(false)
      expect(ends).toHaveBeenCalledOnce()
      // A move with the button still down after the cancel does not hold it again.
      expect(drag.move(at(1, 50))).toBeNull()
    })

    it('not for another pointer’s release, nor when no drag runs', () => {
      const { drag, ends } = setupEnds()
      drag.end(2)
      expect(ends).not.toHaveBeenCalled()
      const idle = vi.fn()
      const none = new DragGesture(idle)
      none.end(1)
      none.cancel()
      none.move(at(1, 10, 0))
      expect(idle).not.toHaveBeenCalled()
    })
  })
})

describe('cancelOnBlur', () => {
  it('cancels when the window loses focus, until detached', () => {
    const target = new EventTarget()
    const cancel = vi.fn()
    const detach = cancelOnBlur(target, cancel)
    target.dispatchEvent(new Event('focus'))
    expect(cancel).not.toHaveBeenCalled()
    target.dispatchEvent(new Event('blur'))
    expect(cancel).toHaveBeenCalledOnce()
    detach()
    target.dispatchEvent(new Event('blur'))
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('nudge', () => {
  it('moves an exp param by a ratio, a lin param by a share of its span', () => {
    expect(nudge(cutoff, 2000, 0.01)).toBe(Math.round(2000 * 600 ** 0.01))
    expect(nudge(sub, 0.5, 0.01)).toBe(0.51)
    expect(nudge(tune, 0, 0.1)).toBe(4.8)
    expect(nudge(tune, 0, -0.1)).toBe(-4.8)
  })

  it('always moves at least one step, so a press is never swallowed by rounding', () => {
    // 1% of 1..32 is 0.31 of a partial.
    expect(nudge(partials, 16, 0.01)).toBe(17)
    expect(nudge(partials, 16, -0.01)).toBe(15)
    // 1% up from 1 ms is 1.1 ms — still the 1 ms step.
    expect(nudge(attack, 0.001, 0.01)).toBe(0.002)
    // 0.1% up from 30 Hz is 30.2 Hz.
    expect(nudge(cutoff, 30, 0.001)).toBe(31)
  })

  it('stops at the ends', () => {
    expect(nudge(partials, 32, 0.01)).toBe(32)
    expect(nudge(partials, 1, -0.01)).toBe(1)
    expect(nudge(cutoff, 18_000, 0.1)).toBe(18_000)
    expect(nudge(attack, 0.001, -0.01)).toBe(0.001)
  })

  it('lands on the step grid', () => {
    const next = nudge(sub, 0.3, 0.001)
    expect(next).toBe(0.301)
  })
})

describe('applyMove', () => {
  it('jumps to min and max', () => {
    expect(applyMove(cutoff, 2000, { to: 'min' })).toBe(30)
    expect(applyMove(cutoff, 2000, { to: 'max' })).toBe(18_000)
  })

  it('nudges by a relative move', () => {
    expect(applyMove(partials, 16, { by: 0.01 })).toBe(17)
  })
})

describe('NormTracker (drag and wheel)', () => {
  it('accumulates moves smaller than a step until they add up to one', () => {
    const tracker = new NormTracker(partials)
    let value = 16
    const seen: number[] = []
    for (let i = 0; i < 4; i++) {
      value = tracker.move(value, 0.005) // 0.155 of a partial each
      seen.push(value)
    }
    expect(seen).toEqual([16, 16, 16, 17])
  })

  it('follows the travel continuously, not from the rounded value', () => {
    const tracker = new NormTracker(cutoff)
    let value = 1000
    for (let px = 0; px < 100; px++) value = tracker.move(value, dragMove(-1, false))
    expect(value).toBe(quantize(cutoff, fromNorm(cutoff, toNorm(cutoff, 1000) + 0.5)))
  })

  it('starts again from a value changed elsewhere (a preset, a key press)', () => {
    const tracker = new NormTracker(cutoff)
    tracker.move(1000, 0.2)
    const next = tracker.move(5000, 0.01)
    expect(next).toBe(quantize(cutoff, fromNorm(cutoff, toNorm(cutoff, 5000) + 0.01)))
  })

  it('stops at the ends without banking the overshoot', () => {
    const tracker = new NormTracker(sub)
    const top = tracker.move(0.9, 0.5)
    expect(top).toBe(1)
    // Straight back down: no dead zone while an overshoot unwinds.
    expect(tracker.move(top, -0.01)).toBe(0.99)
  })
})
