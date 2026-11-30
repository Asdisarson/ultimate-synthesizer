// @vitest-environment happy-dom
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { attachMouseKeys, MOUSE_SOURCE } from './mouse-keys.js'

/**
 * The strip's listeners (#167), on a real element tree: the reducer's tests feed it
 * made-up keys and velocities, so these prove the DOM side hit-tests the key under
 * the pointer, reads its own box for the velocity, and wires every end path.
 */

const on = (note: number, velocity: number): EngineCommandInput => ({
  op: 'noteOn',
  note,
  velocity,
  source: MOUSE_SOURCE,
})
const off = (note: number): EngineCommandInput => ({ op: 'noteOff', note, source: MOUSE_SOURCE })
const releaseSource: EngineCommandInput = { op: 'releaseSource', source: MOUSE_SOURCE }

/** A box as getBoundingClientRect gives it; only top and height matter here. */
const box = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
  }) as DOMRect

let bed: HTMLDivElement
let sent: EngineCommandInput[]
let held: (readonly number[])[]
let detach: () => void

/**
 * C4 (0–40 px) and E4 (80–120 px) are white keys 100 px tall; C♯4 (25–55 px) is a black
 * key 60 px tall over them, so it is what the eye sees, and what is hit, above y 60.
 */
function key(note: number, rect: DOMRect): HTMLElement {
  const el = document.createElement('span')
  el.className = 'key'
  el.dataset.midi = String(note)
  el.getBoundingClientRect = () => rect
  bed.append(el)
  return el
}

beforeEach(() => {
  bed = document.createElement('div')
  bed.className = 'kb-bed'
  document.body.append(bed)
  const c4 = key(60, box(0, 0, 40, 100))
  const cs4 = key(61, box(25, 0, 30, 60))
  const d4 = key(62, box(40, 0, 40, 100))
  const e4 = key(64, box(80, 0, 40, 100))
  const outside = document.createElement('div')
  document.body.append(outside)
  document.elementFromPoint = (x: number, y: number) => {
    if (y < 0 || y > 100) return outside
    if (x >= 25 && x < 55 && y < 60) return cs4
    if (x < 40) return c4
    if (x < 80) return d4
    if (x < 120) return e4
    return outside
  }
  sent = []
  held = []
  detach = attachMouseKeys(bed, { send: (cmd) => sent.push(cmd), onHeld: (n) => held.push(n) })
})

afterEach(() => {
  detach()
  document.body.replaceChildren()
})

const pointer = (type: string, init: PointerEventInit = {}) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    ...init,
  })
const press = (x: number, y: number, init: PointerEventInit = {}) => {
  const event = pointer('pointerdown', { clientX: x, clientY: y, ...init })
  bed.dispatchEvent(event)
  return event
}

describe('attachMouseKeys (#167)', () => {
  it('a press plays the key under it at the velocity its height on that key gives (low is loud)', () => {
    press(10, 99)
    bed.dispatchEvent(pointer('pointerup', { buttons: 0 }))
    press(10, 0)
    bed.dispatchEvent(pointer('pointerup', { buttons: 0 }))
    expect(sent).toEqual([on(60, 126), off(60), on(60, 20), off(60)])
  })

  it('a black key reads its own box, so its bottom edge is loud, not the white key’s middle', () => {
    press(40, 59.9)
    expect(sent).toEqual([on(61, 127)])
  })

  it('takes the press it plays (no default: no focus change or selection), not another button’s', () => {
    expect(press(10, 50).defaultPrevented).toBe(true)
    bed.dispatchEvent(pointer('pointerup', { buttons: 0 }))
    expect(press(10, 50, { button: 2, buttons: 2 }).defaultPrevented).toBe(false)
    expect(sent).toEqual([on(60, 74), off(60)])
  })

  it('a drag walks every sample the browser coalesced into one move, so no crossed key is skipped', () => {
    press(10, 80)
    const move = pointer('pointermove', { clientX: 100, clientY: 80 })
    const samples = [50, 100].map((x) => pointer('pointermove', { clientX: x, clientY: 80 }))
    Object.defineProperty(move, 'getCoalescedEvents', { value: () => samples })
    bed.dispatchEvent(move)
    expect(sent).toEqual([on(60, 106), on(62, 106), off(60), on(64, 106), off(62)])
    expect(held.at(-1)).toEqual([64])
  })

  it('a move with no coalesced samples is its own sample', () => {
    press(10, 80)
    const move = pointer('pointermove', { clientX: 100, clientY: 80 })
    Object.defineProperty(move, 'getCoalescedEvents', { value: () => [] })
    bed.dispatchEvent(move)
    expect(sent).toEqual([on(60, 106), on(64, 106), off(60)])
  })

  it('a pointer cancel ends the note', () => {
    press(10, 80)
    bed.dispatchEvent(pointer('pointercancel', { buttons: 0 }))
    expect(sent).toEqual([on(60, 106), off(60)])
    expect(held.at(-1)).toEqual([])
  })

  it('a lost capture ends the note', () => {
    press(10, 80)
    bed.dispatchEvent(pointer('lostpointercapture', { buttons: 0 }))
    expect(sent).toEqual([on(60, 106), off(60)])
  })

  it('a pointer-up off the keys ends the note', () => {
    press(10, 80)
    bed.dispatchEvent(pointer('pointerup', { clientX: 10, clientY: -30, buttons: 0 }))
    expect(sent).toEqual([on(60, 106), off(60)])
  })

  it('a window blur ends the note and releases the source', () => {
    press(10, 80)
    window.dispatchEvent(new Event('blur'))
    expect(sent).toEqual([on(60, 106), off(60), releaseSource])
  })

  it('a hidden page ends the note and releases the source; a visible one ends nothing', () => {
    press(10, 80)
    const visibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    try {
      visibility('visible')
      expect(sent).toEqual([on(60, 106)])
      visibility('hidden')
      expect(sent).toEqual([on(60, 106), off(60), releaseSource])
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState
    }
  })

  it('a new press over a missed pointer-up ends the stale note before it plays', () => {
    press(10, 80)
    expect(press(100, 80).defaultPrevented).toBe(true)
    expect(sent).toEqual([on(60, 106), off(60), on(64, 106)])
  })

  it('detaching (the strip unmounting) ends the note, releases the source and stops listening', () => {
    press(10, 80)
    detach()
    expect(sent).toEqual([on(60, 106), off(60), releaseSource])
    press(10, 80)
    window.dispatchEvent(new Event('blur'))
    expect(sent).toHaveLength(3)
    detach = () => {}
  })
})
