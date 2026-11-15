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
 * On the control surface (a finger, #110) the drag has its own profile: the
 * full range in 320 px, and sliding the finger sideways off the control slows
 * it — full speed within 50 px of where the drag began, ×0.3 up to 130 px,
 * ×0.1 beyond — and a double-tap resets. The default profile is the Mac's.
 *
 * Keys always move at least one step (a press is never rounded away). Drag and
 * the wheel are continuous, so they go through a NormTracker that keeps the
 * unrounded position between events — many small moves add up to a step.
 */
import { clampValue, fromNorm, type ParamRange, quantize, toNorm } from '@usyn/sc-core/engines'
import { isSurface } from './surface-mode.js'

export const DRAG_FULL_RANGE_PX = 200

/**
 * How a drag turns pixels into travel. `travelPx` is the drag for the full
 * range; `offsetFine` slows it by how far the pointer is off the drag's axis
 * from where the drag began: the last step whose `beyondPx` the offset exceeds
 * applies (sorted, nearest first). The mouse's has none.
 */
export interface DragProfile {
  readonly travelPx: number
  readonly offsetFine: readonly { readonly beyondPx: number; readonly scale: number }[]
}

/** The Mac's drag: 200 px for the full range, no sideways fine. */
export const MOUSE_PROFILE: DragProfile = { travelPx: DRAG_FULL_RANGE_PX, offsetFine: [] }

/** The control surface's drag, as the user chose it on their iPad (#101). */
export const TOUCH_PROFILE: DragProfile = {
  travelPx: 320,
  offsetFine: [
    { beyondPx: 50, scale: 0.3 },
    { beyondPx: 130, scale: 0.1 },
  ],
}

/** The drag profile of this page: the finger's on the control surface, else the mouse's. */
export function pageDragProfile(): DragProfile {
  return isSurface() ? TOUCH_PROFILE : MOUSE_PROFILE
}

/** The factor a pointer `acrossPx` off the drag's axis (either way) slows it by; 1 is full speed. */
export function offsetScale(profile: DragProfile, acrossPx: number): number {
  const across = Math.abs(acrossPx)
  let scale = 1
  for (const step of profile.offsetFine) if (across > step.beyondPx) scale = step.scale
  return scale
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

/**
 * The share of the travel a drag step moves: `alongPx` along the drag's axis
 * (positive raises), the pointer now `acrossPx` off the axis from where the
 * drag began. A knob's axis is vertical (up raises), a fader's horizontal.
 */
export function alongMove(
  alongPx: number,
  acrossPx: number,
  shift: boolean,
  profile: DragProfile = MOUSE_PROFILE,
): number {
  return (alongPx / profile.travelPx) * fine(shift) * offsetScale(profile, acrossPx)
}

/** The share of the travel a vertical drag of `dyPx` (screen pixels, down positive) moves. */
export function dragMove(
  dyPx: number,
  shift: boolean,
  profile: DragProfile = MOUSE_PROFILE,
  acrossPx = 0,
): number {
  return alongMove(-dyPx, acrossPx, shift, profile)
}

/** The PointerEvent fields a drag reads. */
export interface PointerPress {
  readonly pointerId: number
  /** Only a profile with a sideways fine reads it. */
  readonly clientX?: number
  readonly clientY: number
  /** Which button went down: 0 is the primary. */
  readonly button: number
}

export interface PointerMoveInput {
  readonly pointerId: number
  readonly clientX?: number
  readonly clientY: number
  /** Buttons held now, as a bitmask: 1 is the primary. */
  readonly buttons: number
  readonly shiftKey: boolean
}

const PRIMARY_BUTTON = 0
const PRIMARY_BUTTONS_BIT = 1

/**
 * One drag: the pointer that pressed the primary button owns it until it lets
 * go. Another pointer (a second finger) can neither start a second drag nor
 * move or end this one, and a move that arrives with the primary button
 * already up ends it — a release the control never saw must not keep turning
 * it. A knob drags along the vertical (up raises), a fader along the
 * horizontal (right raises); the `profile` says how far a pixel goes.
 */
export class DragGesture {
  #drag: {
    readonly pointerId: number
    readonly startX: number
    readonly startY: number
    lastX: number
    lastY: number
  } | null = null
  readonly #onEnd: () => void
  readonly #profile: DragProfile
  readonly #axis: 'x' | 'y'

  /** `onEnd` runs once whenever a running drag ends, however it ends. */
  constructor(
    onEnd: () => void = () => {},
    profile: DragProfile = MOUSE_PROFILE,
    axis: 'x' | 'y' = 'y',
  ) {
    this.#onEnd = onEnd
    this.#profile = profile
    this.#axis = axis
  }

  get active(): boolean {
    return this.#drag !== null
  }

  /** Starts a drag on a primary-button press, unless one is running; whether it started. */
  start(press: PointerPress): boolean {
    if (this.#drag || press.button !== PRIMARY_BUTTON) return false
    const x = press.clientX ?? 0
    this.#drag = {
      pointerId: press.pointerId,
      startX: x,
      startY: press.clientY,
      lastX: x,
      lastY: press.clientY,
    }
    return true
  }

  /** The share of the travel this move turns the control, or null when it isn't the drag's. */
  move(event: PointerMoveInput): number | null {
    const drag = this.#drag
    if (!drag || drag.pointerId !== event.pointerId) return null
    if ((event.buttons & PRIMARY_BUTTONS_BIT) === 0) {
      this.cancel()
      return null
    }
    const x = event.clientX ?? drag.lastX
    const y = event.clientY
    const dx = x - drag.lastX
    const dy = y - drag.lastY
    drag.lastX = x
    drag.lastY = y
    return this.#axis === 'y'
      ? alongMove(-dy, x - drag.startX, event.shiftKey, this.#profile)
      : alongMove(dx, y - drag.startY, event.shiftKey, this.#profile)
  }

  /** Ends the drag — only when `pointerId` is the pointer that started it. */
  end(pointerId: number): void {
    if (this.#drag?.pointerId === pointerId) this.cancel()
  }

  /** Ends whatever drag runs (the window lost focus, the control went away). */
  cancel(): void {
    if (!this.#drag) return
    this.#drag = null
    this.#onEnd()
  }
}

/** A tap moves no more than this (CSS px) between touching down and lifting. */
export const TAP_SLOP_PX = 9
/** A tap lasts no longer than this, and a second one follows within it (ms). */
export const DOUBLE_TAP_MS = 300
/** The second tap lands within this of the first (CSS px). */
export const DOUBLE_TAP_REACH_PX = 24

/**
 * Double-tap for one control (a finger has no double-click that every browser
 * reports): a press that stays within `TAP_SLOP_PX` and lifts within
 * `DOUBLE_TAP_MS` is a tap; a second one within `DOUBLE_TAP_MS` and
 * `DOUBLE_TAP_REACH_PX` of the first completes a double-tap. Times come from
 * the events (`event.timeStamp`), never a timer. One tracker per control, so
 * taps on two controls never pair up.
 */
export class DoubleTap {
  #down: { x: number; y: number; at: number; moved: boolean } | null = null
  #first: { x: number; y: number; at: number } | null = null

  down(x: number, y: number, at: number): void {
    this.#down = { x, y, at, moved: false }
  }

  /** The pointer moved: a press that wanders is no tap. */
  move(x: number, y: number): void {
    const down = this.#down
    if (down && Math.hypot(x - down.x, y - down.y) > TAP_SLOP_PX) down.moved = true
  }

  /** The press lifted at `at`: whether it completes a double-tap. */
  up(x: number, y: number, at: number): boolean {
    const down = this.#down
    this.#down = null
    if (!down || down.moved || at - down.at > DOUBLE_TAP_MS) {
      this.#first = null
      return false
    }
    const first = this.#first
    if (
      first &&
      at - first.at <= DOUBLE_TAP_MS &&
      Math.hypot(x - first.x, y - first.y) <= DOUBLE_TAP_REACH_PX
    ) {
      this.#first = null
      return true
    }
    this.#first = { x, y, at }
    return false
  }

  /** The press was cancelled (the browser took the touch): not a tap. */
  cancel(): void {
    this.#down = null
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
