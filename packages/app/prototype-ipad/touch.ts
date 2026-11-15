/**
 * PROTOTYPE (#101, throwaway): the options the user flips between on the iPad,
 * and the touch layer that makes them real without rewriting the components:
 *
 *   - options live in the URL (`?layout=reflow&fine=sideways…`), mirrored as
 *     `data-*` attributes on <html> so proto.css switches on them
 *   - faders (`input.fader`) get their own finger drag: relative (no jump to
 *     the finger), one finger each so two move at once, with the knob's fine modes
 *   - touch-and-hold opens the MIDI learn menu (a synthetic `contextmenu`)
 *   - double-tap resets (a synthetic `dblclick`), or is switched off
 */
import { protoFine, protoTouch } from '../src/renderer/src/lib/knob-input.js'

export const OPTIONS = {
  layout: ['mac', 'reflow', 'large'],
  travel: ['200', '320', '480'],
  fine: ['off', 'sideways', 'second', 'slow'],
  doubleTap: ['on', 'off'],
  learn: ['hold', 'mode', 'mac'],
  // The user's word (2026-11-15): no keyboard on the iPad, simpler than the Mac. Hidden, no option.
  macOnly: ['hidden'],
  conn: ['live', 'waiting', 'approval', 'connected', 'closed'],
  connStyle: ['cover', 'banner', 'card'],
} as const

export type OptionKey = keyof typeof OPTIONS
export type Options = { [K in OptionKey]: (typeof OPTIONS)[K][number] }

// The defaults are what the user chose on their iPad (2026-11-15, see README.md).
const DEFAULTS: Options = {
  layout: 'large', // the user's pick (2026-11-15)
  travel: '320',
  fine: 'sideways',
  doubleTap: 'on',
  learn: 'mac',
  macOnly: 'hidden',
  conn: 'live',
  connStyle: 'cover',
}

function read(): Options {
  const params = new URLSearchParams(location.search)
  const options = { ...DEFAULTS } as Record<OptionKey, string>
  for (const key of Object.keys(OPTIONS) as OptionKey[]) {
    const value = params.get(key)
    if (value && (OPTIONS[key] as readonly string[]).includes(value)) options[key] = value
  }
  return options as Options
}

let current = read()
/** Learn mode (learn=mode): the next tap on a knob or fader opens its menu. */
let learnArmed = false
const listeners = new Set<() => void>()

function apply(): void {
  const root = document.documentElement
  for (const [key, value] of Object.entries(current)) root.dataset[key] = value
  root.dataset.learnArmed = String(learnArmed)
  protoTouch.travelPx = Number(current.travel)
  protoTouch.fine = current.fine
  // "As on the Mac": the 11-inch landscape layout, scaled like a picture to the screen's width.
  root.style.setProperty('--proto-zoom', String(window.innerWidth / 1194))
}

export const proto = {
  get: (): Options => current,
  set<K extends OptionKey>(key: K, value: Options[K]): void {
    current = { ...current, [key]: value }
    const params = new URLSearchParams(location.search)
    params.set(key, value)
    history.replaceState(null, '', `?${params}`)
    apply()
    for (const listener of listeners) listener()
  },
  learnArmed: (): boolean => learnArmed,
  armLearn(on: boolean): void {
    learnArmed = on
    apply()
    for (const listener of listeners) listener()
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}

// ---- the touch layer -------------------------------------------------------------

const CONTROL = '.knob, input.fader'
const INTERACTIVE = `${CONTROL}, button, select, input, a, .proto-sheet`
const HOLD_MS = 550
const SLOP_PX = 9
const DOUBLE_TAP_MS = 320

const control = (target: EventTarget | null): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>(CONTROL) : null

function openMenu(element: HTMLElement, x: number, y: number): void {
  element.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
  )
}

/** One finger down: for the hold, the double-tap and a fader's drag. */
interface Finger {
  readonly element: HTMLElement | null
  readonly startX: number
  readonly startY: number
  lastX: number
  lastT: number
  moved: boolean
  hold: number | undefined
  /** A fader's unrounded value while this finger drags it. */
  value: number
}

const fingers = new Map<number, Finger>()
let lastTap: { element: HTMLElement; at: number } | null = null

function setFader(input: HTMLInputElement, value: number): void {
  const min = Number(input.min)
  const max = Number(input.max)
  const step = Number(input.step) || 1
  const next = Math.min(max, Math.max(min, Math.round(value / step) * step))
  if (next === Number(input.value)) return
  // React tracks the value through the native setter: set it there, then say so.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, next)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function restingFingers(touches: TouchList): boolean {
  for (const touch of touches) {
    if (!(touch.target instanceof Element) || !touch.target.closest(INTERACTIVE)) return true
  }
  return false
}

function onTouchStart(event: TouchEvent): void {
  protoTouch.secondFinger = restingFingers(event.touches)
  for (const touch of event.changedTouches) {
    const element = control(touch.target)
    const finger: Finger = {
      element,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastT: performance.now(),
      moved: false,
      hold: undefined,
      value: element instanceof HTMLInputElement ? Number(element.value) : 0,
    }
    fingers.set(touch.identifier, finger)
    if (!element) continue
    // Ours from here: no native slider jump, no text selection, no callout.
    if (element instanceof HTMLInputElement) event.preventDefault()
    if (current.learn === 'mode' && learnArmed) {
      event.preventDefault()
      event.stopPropagation()
      finger.moved = true
      openMenu(element, touch.clientX, touch.clientY)
      proto.armLearn(false)
      continue
    }
    if (current.learn === 'hold') {
      finger.hold = window.setTimeout(() => {
        if (!finger.moved) openMenu(element, finger.startX, finger.startY)
        finger.moved = true // not a tap any more
      }, HOLD_MS)
    }
  }
}

function onTouchMove(event: TouchEvent): void {
  for (const touch of event.changedTouches) {
    const finger = fingers.get(touch.identifier)
    if (!finger) continue
    const dx = touch.clientX - finger.startX
    const dy = touch.clientY - finger.startY
    if (!finger.moved && Math.hypot(dx, dy) > SLOP_PX) {
      finger.moved = true
      clearTimeout(finger.hold)
    }
    const input = finger.element
    if (!(input instanceof HTMLInputElement) || !finger.moved || input.disabled) continue
    event.preventDefault()
    const now = performance.now()
    const step = touch.clientX - finger.lastX
    const scale = protoFine(dy, step, now - finger.lastT)
    finger.lastX = touch.clientX
    finger.lastT = now
    const width = input.getBoundingClientRect().width || 1
    // The thumb follows the finger 1:1 at travel 200; a longer travel slows it like the knobs.
    const share = (step / width) * (200 / protoTouch.travelPx) * scale
    finger.value += share * (Number(input.max) - Number(input.min))
    finger.value = Math.min(Number(input.max), Math.max(Number(input.min), finger.value))
    setFader(input, finger.value)
  }
}

function onTouchEnd(event: TouchEvent): void {
  protoTouch.secondFinger = restingFingers(event.touches)
  for (const touch of event.changedTouches) {
    const finger = fingers.get(touch.identifier)
    fingers.delete(touch.identifier)
    if (!finger) continue
    clearTimeout(finger.hold)
    const element = finger.element
    if (!element) continue
    if (element instanceof HTMLInputElement) {
      // The mix editor lets go of the value on pointerup.
      element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    }
    if (finger.moved) continue
    const now = performance.now()
    if (lastTap && lastTap.element === element && now - lastTap.at < DOUBLE_TAP_MS) {
      lastTap = null
      if (current.doubleTap === 'on') {
        element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 99 }))
      }
    } else {
      lastTap = { element, at: now }
    }
  }
}

export function startTouchLayer(): void {
  apply()
  window.addEventListener('resize', apply)
  const opts = { capture: true, passive: false } as const
  document.addEventListener('touchstart', onTouchStart, opts)
  document.addEventListener('touchmove', onTouchMove, opts)
  document.addEventListener('touchend', onTouchEnd, opts)
  document.addEventListener('touchcancel', onTouchEnd, opts)
  // The browser's own double-click: only ours counts (detail 99), so "off" is off
  // and a reset never runs twice. A mouse on the Mac keeps its double-click.
  document.addEventListener(
    'dblclick',
    (event) => {
      const touchScreen = matchMedia('(pointer: coarse)').matches
      if (touchScreen && event.detail !== 99 && control(event.target)) event.stopPropagation()
    },
    true,
  )
  // Safari's own long-press callout and pinch zoom have no place on a control surface.
  document.addEventListener('gesturestart', (event) => event.preventDefault())
}
