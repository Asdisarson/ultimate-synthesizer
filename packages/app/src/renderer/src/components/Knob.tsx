/**
 * The interactive knob: the approved KnobFace inside a `role="slider"` box the
 * size of the face. It holds no value of its own — every gesture reports the
 * next value (clamped, on the param's step grid) through `onChange`, and only
 * when it differs from `value`. lib/knob-input.ts has the gesture math:
 *
 *   drag      pointer-captured vertical drag, the full range in 200 px
 *   wheel     1% per notch — a native non-passive listener, so the page can't scroll
 *   keys      arrows ±1%, PgUp/PgDn ±10%, Home/End; ⌘/Ctrl/Alt chords pass through
 *   Shift     a tenth as far (also mid-drag)
 *   dbl-click back to the param's default
 */
import type { ParamDef } from '@usyn/sc-core/engines'
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { applyMove, dragMove, keyMove, NormTracker, wheelMove } from '../lib/knob-input.js'
import { zeroNorm } from '../lib/param-display.js'
import { quantize, toNorm } from '../lib/param-math.js'
import { KnobFace, type KnobFaceProps } from './KnobFace.js'

export interface KnobProps {
  readonly param: ParamDef
  readonly value: number
  /** The value as the panel shows it — read out as the slider's aria-valuetext. */
  readonly valueText: string
  /** The id of the element naming the knob (its label). */
  readonly labelledBy: string
  readonly onChange: (value: number) => void
  readonly mod?: KnobFaceProps['mod']
}

export function Knob({ param, value, valueText, labelledBy, onChange, mod }: KnobProps) {
  const box = useRef<HTMLDivElement>(null)
  const tracker = useMemo(() => new NormTracker(param), [param])
  const drag = useRef<{ pointerId: number; lastY: number } | null>(null)

  // Handlers read the props through this: the wheel listener is attached once,
  // and wheel / pointer events can arrive faster than React re-renders.
  const latest = useRef({ value, onChange, tracker })
  useLayoutEffect(() => {
    latest.current = { value, onChange, tracker }
  })

  const report = useCallback((next: number) => {
    const now = latest.current
    if (next === now.value) return
    // Until the parent re-renders, the next event builds on this value, not a stale prop.
    now.value = next
    now.onChange(next)
  }, [])

  useEffect(() => {
    const element = box.current
    if (!element) return
    // React's onWheel is passive, so it can't stop the page scrolling under the knob.
    const onWheel = (event: WheelEvent) => {
      const by = wheelMove(event)
      if (by === 0) return
      event.preventDefault()
      report(latest.current.tracker.move(latest.current.value, by))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [report])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, lastY: event.clientY }
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    const dy = event.clientY - active.lastY
    if (dy === 0) return
    active.lastY = event.clientY
    report(tracker.move(latest.current.value, dragMove(dy, event.shiftKey)))
  }

  const endDrag = () => {
    drag.current = null
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = keyMove(event)
    if (!move) return
    event.preventDefault() // PgUp/PgDn/Home/End/arrows would scroll otherwise
    report(applyMove(param, latest.current.value, move))
  }

  return (
    // A WAI-ARIA slider: <input type="range"> can't draw this face or take a
    // vertical drag on a log scale.
    <div
      ref={box}
      className="knob"
      role="slider"
      tabIndex={0}
      aria-labelledby={labelledBy}
      aria-valuemin={param.min}
      aria-valuemax={param.max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={() => report(quantize(param, param.default))}
      onKeyDown={onKeyDown}
    >
      <KnobFace norm={toNorm(param, value)} origin={zeroNorm(param)} mod={mod} />
    </div>
  )
}
