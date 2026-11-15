/**
 * A level fader under a finger (#110): the control surface's stand-in for the
 * native range input the Mac keeps. A native slider's thumb jumps to the
 * finger and cannot be told to stop (iOS ignores preventDefault on it), so
 * this is a `role="slider"` element with its own drag, as the knob has:
 *
 *   drag      relative — the value moves from where it is, nothing jumps to the
 *             finger; pointer-captured, one finger per fader (two faders under
 *             two fingers each keep their own), the full range in 320 px,
 *             slowed by sliding the finger off the fader's line (knob-input.ts)
 *   keys      arrows ±1 step, PgUp/PgDn ±10, Home/End (a hardware keyboard)
 *   dbl-tap   back to the default (0 dB)
 *
 * It holds no value of its own: every gesture reports the next one through
 * `onChange` — `held` for a drag (and a one-off made mid-drag), until
 * `onRelease` once, however the drag ends.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { type FaderRange, FaderTracker, faderKeyValue, snapFader } from '../lib/fader-input.js'
import {
  cancelOnBlur,
  DoubleTap,
  DragGesture,
  holdsParam,
  TOUCH_PROFILE,
} from '../lib/knob-input.js'

export interface TouchFaderProps {
  readonly range: FaderRange
  readonly value: number
  /** What a double-tap resets to. */
  readonly defaultValue: number
  readonly label: string
  /** The value as shown — read out as the slider's aria-valuetext. */
  readonly valueText: string
  readonly className?: string
  readonly onChange: (value: number, held: boolean) => void
  readonly onRelease: () => void
}

export function TouchFader({
  range,
  value,
  defaultValue,
  label,
  valueText,
  className,
  onChange,
  onRelease,
}: TouchFaderProps) {
  const latest = useRef({ value, onChange, onRelease })
  useLayoutEffect(() => {
    latest.current = { value, onChange, onRelease }
  })
  const [tracker] = useState(() => new FaderTracker(range))
  // State, not a memo: React may drop a memo, and the gesture must live as long as the fader.
  const [drag] = useState(
    () => new DragGesture(() => latest.current.onRelease(), TOUCH_PROFILE, 'x'),
  )
  const [tap] = useState(() => new DoubleTap())

  const report = useCallback(
    (next: number, fromDrag = false) => {
      const current = latest.current
      if (next === current.value) return
      // Until the parent re-renders, the next event builds on this value, not a stale prop.
      current.value = next
      current.onChange(next, holdsParam(drag, fromDrag))
    },
    [drag],
  )

  useEffect(() => {
    const detach = cancelOnBlur(window, () => drag.cancel())
    return () => {
      detach()
      drag.cancel()
    }
  }, [drag])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.start(event)) return // not the primary button, or a finger already holds it
    event.currentTarget.setPointerCapture(event.pointerId)
    tap.down(event.clientX, event.clientY, event.timeStamp)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const by = drag.move(event)
    if (drag.active) tap.move(event.clientX, event.clientY)
    if (!by) return
    report(tracker.move(latest.current.value, by), true)
  }

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    drag.end(event.pointerId)
    if (!drag.active) tap.cancel()
  }

  // The drag ends first, so a double-tap's reset is a one-off and not held.
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const owned = drag.active
    drag.end(event.pointerId)
    if (!owned || drag.active) return
    if (tap.up(event.clientX, event.clientY, event.timeStamp)) {
      report(snapFader(range, defaultValue))
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = faderKeyValue(range, latest.current.value, event)
    if (next === null) return
    event.preventDefault()
    report(next)
  }

  const share = (value - range.min) / (range.max - range.min)
  return (
    <div
      className={`touch-fader${className ? ` ${className}` : ''}`}
      role="slider"
      aria-orientation="horizontal"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={range.min}
      aria-valuemax={range.max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      style={{ '--fill': `${Math.min(1, Math.max(0, share)) * 100}%` } as CSSProperties}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      <span className="touch-fader-travel">
        <span className="touch-fader-track" />
        <span className="touch-fader-thumb" />
      </span>
    </div>
  )
}
