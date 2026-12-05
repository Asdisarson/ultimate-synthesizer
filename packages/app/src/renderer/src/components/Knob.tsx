/**
 * The interactive knob: the approved KnobFace inside a `role="slider"` box the
 * size of the face. It holds no value of its own — every gesture reports the
 * next value (clamped, on the param's step grid) through `onChange`, and only
 * when it differs from `value`. A drag's moves report `held`, then
 * `onRelease` once, however the drag ends: pointerup, pointercancel, lost
 * capture, a move with the button already up, the window losing focus, or the
 * knob unmounting mid-drag (an MCP select swaps the panel) — a release it
 * missed would hold the param over main's values for good (#26).
 * lib/knob-input.ts has the gesture math:
 *
 *   drag      pointer-captured vertical drag, the full range in 200 px; one
 *             pointer at a time, and a move with the button up ends it
 *             (on the control surface, #110: a finger, 320 px, slowed by
 *             sliding sideways off the knob; two knobs under two fingers at
 *             once, each keeps its own pointer)
 *   wheel     1% per notch — a native non-passive listener, so the page can't scroll
 *   keys      arrows ±1%, PgUp/PgDn ±10%, Home/End; ⌘/Ctrl/Alt chords pass through
 *   Shift     a tenth as far (also mid-drag)
 *   dbl-click back to the param's default (a double-tap on the surface)
 *
 * In the sliders view (`face="slider"`) the same control lies flat: the drag
 * runs along the horizontal (right raises), everything else is as above.
 */
import { type ParamDef, quantize, toNorm } from '@usyn/sc-core/engines'
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  applyMove,
  cancelOnBlur,
  DoubleTap,
  DragGesture,
  holdsParam,
  keyMove,
  NormTracker,
  pageDragProfile,
  wheelMove,
} from '../lib/knob-input.js'
import { zeroNorm } from '../lib/param-display.js'
import { isSurface } from '../lib/surface-mode.js'
import { KnobFace, type KnobFaceProps } from './KnobFace.js'
import { SliderFace } from './SliderFace.js'

/** How the control is drawn: the round knob, or the sliders view's flat bar. */
export type ControlFace = 'knob' | 'slider'

export interface KnobProps {
  readonly param: ParamDef
  readonly value: number
  /** The value as the panel shows it — read out as the slider's aria-valuetext. */
  readonly valueText: string
  /** The id of the element naming the knob (its label). */
  readonly labelledBy: string
  /** `held`: a drag moved it and holds it until `onRelease`; else a one-off (wheel, key, reset). */
  readonly onChange: (value: number, held: boolean) => void
  /** The drag that moved it ended. */
  readonly onRelease?: () => void
  readonly mod?: KnobFaceProps['mod']
  /** A right-click (the knob's menu, #93). */
  readonly onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void
  /** Default: the knob. Fixed for the control's life (the panel remounts it with the view). */
  readonly face?: ControlFace
}

const suppress = (event: MouseEvent) => event.preventDefault()

export function Knob({
  param,
  value,
  valueText,
  labelledBy,
  onChange,
  onRelease,
  mod,
  onContextMenu,
  face = 'knob',
}: KnobProps) {
  const box = useRef<HTMLDivElement>(null)
  const tracker = useMemo(() => new NormTracker(param), [param])

  // Handlers read the props through this: the wheel listener is attached once,
  // and wheel / pointer events can arrive faster than React re-renders.
  const latest = useRef({ value, onChange, onRelease, tracker })
  useLayoutEffect(() => {
    latest.current = { value, onChange, onRelease, tracker }
  })

  // The surface page takes a finger (#110): its own travel and sideways fine, and a double-tap.
  const surface = isSurface()
  // State, not a memo: React may drop a memo, and the gesture must live as long as the knob.
  const [drag] = useState(
    () =>
      new DragGesture(
        () => latest.current.onRelease?.(),
        pageDragProfile(),
        face === 'slider' ? 'x' : 'y',
      ),
  )
  const [tap] = useState(() => new DoubleTap())

  // `fromDrag`: a drag's move. A one-off made mid-drag stays held (holdsParam).
  const report = useCallback(
    (next: number, fromDrag = false) => {
      const now = latest.current
      if (next === now.value) return
      // Until the parent re-renders, the next event builds on this value, not a stale prop.
      now.value = next
      now.onChange(next, holdsParam(drag, fromDrag))
    },
    [drag],
  )

  // The ends of a drag the knob's own pointer events can't see: the window
  // losing focus (a pointerup outside it, or under a dialog), and unmounting.
  useEffect(() => {
    const detach = cancelOnBlur(window, () => drag.cancel())
    return () => {
      detach()
      drag.cancel()
    }
  }, [drag])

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
    // Ctrl-click is the context menu on macOS: the menu opens, no drag starts under it.
    if (event.ctrlKey && onContextMenu) return
    if (!drag.start(event)) return // not the primary button, or a drag already runs
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    if (surface) tap.down(event.clientX, event.clientY, event.timeStamp)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const by = drag.move(event)
    if (surface && drag.active) tap.move(event.clientX, event.clientY)
    if (!by) return
    report(tracker.move(latest.current.value, by), true)
  }

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    drag.end(event.pointerId)
    if (surface && !drag.active) tap.cancel()
  }

  // A finger lifting: a second quick tap resets, like the Mac's double-click. The drag ends
  // first, so the reset is a one-off and not held over main's echoes.
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const owned = drag.active
    drag.end(event.pointerId)
    if (!surface || !owned || drag.active) return
    if (tap.up(event.clientX, event.clientY, event.timeStamp)) {
      report(quantize(param, param.default))
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = keyMove(event)
    if (!move) return
    event.preventDefault() // PgUp/PgDn/Home/End/arrows would scroll otherwise
    report(applyMove(param, latest.current.value, move))
  }

  return (
    // A WAI-ARIA slider: <input type="range"> can't draw this face or take a
    // drag along either axis on a log scale.
    <div
      ref={box}
      className={face === 'slider' ? 'knob slider' : 'knob'}
      role="slider"
      aria-orientation={face === 'slider' ? 'horizontal' : 'vertical'}
      tabIndex={0}
      aria-labelledby={labelledBy}
      aria-valuemin={param.min}
      aria-valuemax={param.max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={() => report(quantize(param, param.default))}
      onKeyDown={onKeyDown}
      // A press-and-hold is no menu on the surface: no MIDI learn there, no callout either.
      onContextMenu={surface ? suppress : onContextMenu}
    >
      {face === 'slider' ? (
        <SliderFace norm={toNorm(param, value)} origin={zeroNorm(param)} mod={mod} />
      ) : (
        <KnobFace norm={toNorm(param, value)} origin={zeroNorm(param)} mod={mod} />
      )}
    </div>
  )
}
