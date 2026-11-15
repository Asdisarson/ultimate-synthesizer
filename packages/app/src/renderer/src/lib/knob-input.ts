/**
 * How the knob's inputs move it (pure, so it runs without a DOM). Every move is
 * a share of the knob's travel (0..1), so an `exp` param moves by a ratio and a
 * `lin` one by a share of its span:
 *
 *   drag   vertical, the full range in 200 px; up raises
 *   wheel  1% per notch; wheel-up raises
 *   keys   arrows ±1%, PgUp/PgDn ±10%, Home/End to the ends
 *   Shift  a tenth as far, on all of them
 *
 * Keys always move at least one step (a press is never rounded away). Drag and
 * the wheel are continuous, so they go through a NormTracker that keeps the
 * unrounded position between events — many small moves add up to a step.
 */
import { clampValue, fromNorm, type ParamRange, quantize, toNorm } from '@usyn/sc-core/engines'

export const DRAG_FULL_RANGE_PX = 200

/**
 * PROTOTYPE (#101, throwaway): the touch feel the iPad prototype switches
 * between (prototype-ipad/touch.ts sets these). `travelPx` is the drag for the
 * full range; `fine` is how a finger gets Shift's fine adjustment:
 *   sideways  slide the finger sideways off the knob: the further, the finer
 *   second    rest a second finger anywhere beside the controls
 *   slow      a slow drag is fine by itself
 */
export const protoTouch = {
  travelPx: DRAG_FULL_RANGE_PX,
  fine: 'off' as 'off' | 'sideways' | 'second' | 'slow',
  /** A finger rests beside the controls (touch.ts keeps it). */
  secondFinger: false,
}

/** The fine factor of one drag move: `across` px off the drag's axis, `along` px in `dtMs`. */
export function protoFine(across: number, along: number, dtMs: number): number {
  switch (protoTouch.fine) {
    case 'sideways':
      return Math.abs(across) < 50 ? 1 : Math.abs(across) < 130 ? 0.3 : 0.1
    case 'second':
      return protoTouch.secondFinger ? FINE_SCALE : 1
    case 'slow': {
      const speed = Math.abs(along) / Math.max(1, dtMs) // px per ms
      return speed < 0.12 ? 0.15 : speed < 0.35 ? 0.45 : 1
    }
    default:
      return 1
  }
}
/** Shift's fine factor. */
export const FINE_SCALE = 0.1
const ARROW_STEP = 0.01
const PAGE_STEP = 0.1
/**
 * One wheel notch in pixels: Chromium on macOS scrolls 40 px per wheel tick
 * (kScrollbarPixelsPerCocoaTick), as WebKit does per line. A trackpad moves
 * the knob in proportion to the pixels it reports.
 */
export const WHEEL_NOTCH_PX = 40
const WHEEL_PAGE_NOTCHES = 10
const DOM_DELTA_LINE = 1
const DOM_DELTA_PAGE = 2

/** A relative move (a share of the travel), or a jump to one end. */
export type KnobMove = { readonly by: number } | { readonly to: 'min' | 'max' }

/** The KeyboardEvent fields the knob reads. */
export interface KeyInput {
  readonly key: string
  readonly shiftKey: boolean
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
}

/** The WheelEvent fields the knob reads. */
export interface WheelInput {
  readonly deltaX: number
  readonly deltaY: number
  readonly deltaMode: number
  readonly shiftKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
}

const fine = (shift: boolean) => (shift ? FINE_SCALE : 1)

/** The knob's move for a key, or null for a key (or ⌘/Ctrl/Alt chord) it leaves to the app. */
export function keyMove(event: KeyInput): KnobMove | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  const scale = fine(event.shiftKey)
  switch (event.key) {
    case 'ArrowUp':
    case 'ArrowRight':
      return { by: ARROW_STEP * scale }
    case 'ArrowDown':
    case 'ArrowLeft':
      return { by: -ARROW_STEP * scale }
    case 'PageUp':
      return { by: PAGE_STEP * scale }
    case 'PageDown':
      return { by: -PAGE_STEP * scale }
    case 'Home':
      return { to: 'min' }
    case 'End':
      return { to: 'max' }
    default:
      return null
  }
}

/**
 * The share of the travel a wheel event moves the knob; 0 for one it leaves
 * alone (a sideways swipe, pinch-zoom, ⌘-scroll). macOS turns Shift+wheel
 * sideways, so with Shift held a deltaX stands in for a missing deltaY.
 */
export function wheelMove(event: WheelInput): number {
  if (event.ctrlKey || event.metaKey) return 0
  const delta = event.deltaY !== 0 ? event.deltaY : event.shiftKey ? event.deltaX : 0
  if (delta === 0) return 0
  const notches =
    event.deltaMode === DOM_DELTA_PAGE
      ? delta * WHEEL_PAGE_NOTCHES
      : event.deltaMode === DOM_DELTA_LINE
        ? delta
        : delta / WHEEL_NOTCH_PX
  return -notches * ARROW_STEP * fine(event.shiftKey)
}

/** The share of the travel a vertical drag of `dyPx` (screen pixels, down positive) moves. */
export function dragMove(dyPx: number, shift: boolean): number {
  return (-dyPx / protoTouch.travelPx) * fine(shift)
}

/** The PointerEvent fields a drag reads. */
export interface PointerPress {
  readonly pointerId: number
  readonly clientY: number
  /** Which button went down: 0 is the primary. */
  readonly button: number
}

export interface PointerMoveInput {
  readonly pointerId: number
  readonly clientY: number
  /** Buttons held now, as a bitmask: 1 is the primary. */
  readonly buttons: number
  readonly shiftKey: boolean
}

const PRIMARY_BUTTON = 0
const PRIMARY_BUTTONS_BIT = 1

/**
 * One knob drag: the pointer that pressed the primary button owns it until it
 * lets go. Another pointer (a second finger) can neither start a second drag
 * nor move or end this one, and a move that arrives with the primary button
 * already up ends it — a release the knob never saw must not keep turning it.
 */
export class DragGesture {
  #drag: { readonly pointerId: number; lastY: number; startX: number; lastT: number } | null = null
  readonly #onEnd: () => void

  /** `onEnd` runs once whenever a running drag ends, however it ends. */
  constructor(onEnd: () => void = () => {}) {
    this.#onEnd = onEnd
  }

  get active(): boolean {
    return this.#drag !== null
  }

  /** Starts a drag on a primary-button press, unless one is running; whether it started. */
  start(press: PointerPress): boolean {
    if (this.#drag || press.button !== PRIMARY_BUTTON) return false
    this.#drag = {
      pointerId: press.pointerId,
      lastY: press.clientY,
      startX: (press as { clientX?: number }).clientX ?? 0,
      lastT: performance.now(),
    }
    return true
  }

  /** The share of the travel this move turns the knob, or null when it isn't the drag's. */
  move(event: PointerMoveInput): number | null {
    const drag = this.#drag
    if (!drag || drag.pointerId !== event.pointerId) return null
    if ((event.buttons & PRIMARY_BUTTONS_BIT) === 0) {
      this.cancel()
      return null
    }
    const dy = event.clientY - drag.lastY
    drag.lastY = event.clientY
    // PROTOTYPE (#101): the finger's fine adjustment.
    const now = performance.now()
    const across = ((event as { clientX?: number }).clientX ?? drag.startX) - drag.startX
    const scale = protoFine(across, dy, now - drag.lastT)
    drag.lastT = now
    return dragMove(dy, event.shiftKey) * scale
  }

  /** Ends the drag — only when `pointerId` is the pointer that started it. */
  end(pointerId: number): void {
    if (this.#drag?.pointerId === pointerId) this.cancel()
  }

  /** Ends whatever drag runs (the window lost focus, the knob went away). */
  cancel(): void {
    if (!this.#drag) return
    this.#drag = null
    this.#onEnd()
  }
}

/**
 * Whether a knob change holds its param over main's echoes: a drag's move
 * does, and so does a one-off (wheel, key, double-click) made while a drag
 * runs — reporting it un-held would let main's echoes move the knob under the
 * pointer until the drag's next move. The drag's end releases it either way.
 */
export function holdsParam(drag: Pick<DragGesture, 'active'>, fromDrag: boolean): boolean {
  return fromDrag || drag.active
}

/**
 * Run `cancel` when `target` (the window) loses focus: the pointerup of a drag
 * let go outside the app, or under a dialog, may never arrive. Returns the detach.
 */
export function cancelOnBlur(target: EventTarget, cancel: () => void): () => void {
  target.addEventListener('blur', cancel)
  return () => target.removeEventListener('blur', cancel)
}

/**
 * `value` moved by `by` of the travel, on the step grid — at least one step
 * when `by` isn't zero, unless the value is already at that end.
 */
export function nudge(param: ParamRange, value: number, by: number): number {
  const current = quantize(param, value)
  if (by === 0) return current
  const next = quantize(param, fromNorm(param, toNorm(param, current) + by))
  if (next !== current) return next
  return quantize(param, clampValue(param, current + Math.sign(by) * param.step))
}

export function applyMove(param: ParamRange, value: number, move: KnobMove): number {
  if ('to' in move) return quantize(param, move.to === 'min' ? param.min : param.max)
  return nudge(param, value, move.by)
}

/**
 * The knob's unrounded position across a drag or a run of wheel events, so
 * moves smaller than a step accumulate instead of rounding back each time. A
 * value that changed elsewhere since the last move (a preset, a key press)
 * starts the position again from that value.
 */
export class NormTracker {
  readonly #param: ParamRange
  #norm = 0
  #value = Number.NaN

  constructor(param: ParamRange) {
    this.#param = param
  }

  /** The value `by` further along from `value` (clamped to the ends, on the step grid). */
  move(value: number, by: number): number {
    if (value !== this.#value) this.#norm = toNorm(this.#param, value)
    this.#norm = Math.min(1, Math.max(0, this.#norm + by))
    this.#value = quantize(this.#param, fromNorm(this.#param, this.#norm))
    return this.#value
  }
}
