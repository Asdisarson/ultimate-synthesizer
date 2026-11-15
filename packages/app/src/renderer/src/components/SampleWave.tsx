/**
 * The sample's overview with its start (sampler) or grain position (granular)
 * marker, and the marker draggable: a mouse press anywhere on the overview puts
 * the marker there and it follows the pointer (`waveFraction`); under a finger
 * it follows once the finger has moved sideways, so a touch that scrolls the
 * panel or a tap never moves it. It holds no value
 * of its own: a drag reports each new value through `onDrag`, held like a
 * knob's drag, then `onRelease` once, however the drag ends (pointerup,
 * pointercancel, lost capture, a mouse move with the button up, the window
 * losing focus, an unmount). It takes no focus and no keys: the knob of the
 * same param is the accessible control.
 *
 * A double-click on the overview (a double-tap on the control surface) opens
 * it over the whole window, with the marker's value and the sample's name
 * written out; Done, Escape or a second double-click puts it back. The
 * double-click itself leaves the marker where it was. It is the same element
 * made large, like the envelope's (EnvelopeView).
 */
import { fromNorm, type ParamDef, quantize, toNorm } from '@usyn/sc-core/engines'
import {
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { cancelOnBlur, DOUBLE_TAP_MS, DoubleTap, TAP_SLOP_PX } from '../lib/knob-input.js'
import { formatParamValue } from '../lib/param-display.js'
import { isSurface } from '../lib/surface-mode.js'
import { waveFraction, waveformPath } from '../lib/waveform.js'
import { useDismissLayer } from './use-dismiss-layer.js'

/** The overview's own units; the SVG stretches to the box. */
const WAVE_BOX = { width: 1000, height: 100 }

export interface MarkerEdit {
  /** The marker's param: its range and step. */
  readonly param: ParamDef
  /** A drag moved the marker; the param is held until `onRelease`. */
  readonly onDrag: (value: number) => void
  /** The drag that moved it ended. */
  readonly onRelease: () => void
}

export interface SampleWaveProps {
  readonly peaks: readonly number[] | null
  /** The marker's flag: "Start" or "Position". */
  readonly marker: string
  /** The marker's value. */
  readonly value: number
  /** The sample's name, shown when the overview is large. */
  readonly name: string
  /** Without it the overview is a display only. */
  readonly edit?: MarkerEdit
  /** What lies over the overview: the drop cue, the status line. */
  readonly children?: ReactNode
}

export function SampleWave({ peaks, marker, value, name, edit, children }: SampleWaveProps) {
  const plot = useRef<HTMLDivElement>(null)
  /**
   * The pointer on the overview: where it went down, whether the marker follows
   * it yet (a finger's first sideways move starts that), and whether it has
   * moved the value.
   */
  const drag = useRef<{
    pointerId: number
    downX: number
    following: boolean
    moved: boolean
  } | null>(null)
  /**
   * The value before the press that may turn out to be a double-click's first,
   * when that press was, and whether it went on to drag: a press right after a
   * drag starts a new gesture, not a double-click.
   */
  const before = useRef({ value, at: Number.NEGATIVE_INFINITY, dragged: false })
  const [large, setLarge] = useState(false)
  useDismissLayer(large, () => setLarge(false))
  // A finger has no double-click that every browser reports (#110).
  const surface = isSurface()
  const [tap] = useState(() => new DoubleTap())
  /** A double-click opened or closed the large view: its presses were no edit, so the marker goes back. */
  const toggleLarge = () => {
    setLarge((on) => !on)
    const now = latest.current
    if (!now.edit || before.current.value === now.value) return
    now.value = before.current.value
    now.edit.onDrag(now.value)
    now.edit.onRelease()
  }

  // Handlers read the props through this: pointer events can arrive faster than React re-renders.
  const latest = useRef({ value, edit })
  const endDrag = () => {
    const ended = drag.current
    if (!ended) return
    drag.current = null
    if (ended.moved) latest.current.edit?.onRelease()
  }
  const end = useRef(endDrag)
  useLayoutEffect(() => {
    latest.current = { value, edit }
    end.current = endDrag
  })

  // The ends of a drag the overview's own pointer events can't see: the window losing focus, an unmount.
  useEffect(() => {
    const cancel = () => end.current()
    const detach = cancelOnBlur(window, cancel)
    return () => {
      detach()
      cancel()
    }
  }, [])

  /** The marker goes under the pointer: the param's value that far along its range. */
  const follow = (event: PointerEvent) => {
    const now = latest.current
    const active = drag.current
    if (!plot.current || !now.edit || !active) return
    const rect = plot.current.getBoundingClientRect()
    const next = quantize(
      now.edit.param,
      fromNorm(now.edit.param, waveFraction(event.clientX, rect.left, rect.width)),
    )
    if (next === now.value) return
    // Until the parent re-renders, the next move builds on this value, not a stale prop.
    now.value = next
    active.moved = true
    now.edit.onDrag(next)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (surface) tap.down(event.clientX, event.clientY, event.timeStamp)
    // The primary button only; Ctrl-click is the context menu on macOS.
    if (!edit || drag.current || event.button !== 0 || event.ctrlKey) return
    // Focus stays where it is: musical typing owns the keyboard.
    event.preventDefault()
    // A second press soon after the first is a double-click's: what to go back to stays the first's.
    if (before.current.dragged || event.timeStamp - before.current.at > DOUBLE_TAP_MS) {
      before.current = { value: latest.current.value, at: event.timeStamp, dragged: false }
    }
    const mouse = event.pointerType === 'mouse'
    drag.current = {
      pointerId: event.pointerId,
      downX: event.clientX,
      following: mouse,
      moved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    if (mouse) follow(event)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (surface) tap.move(event.clientX, event.clientY)
    if (drag.current?.pointerId !== event.pointerId) return
    // A mouse whose button came up outside the window sends no pointerup.
    if (event.pointerType === 'mouse' && event.buttons === 0) return endDrag()
    const active = drag.current
    const sideways = Math.abs(event.clientX - active.downX) > TAP_SLOP_PX
    if (sideways) before.current.dragged = true
    // A finger: the marker follows once it has moved sideways, not on a tap or a scroll.
    if (!active.following && !sideways) return
    active.following = true
    follow(event)
  }

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === event.pointerId) endDrag()
    if (surface && edit && tap.up(event.clientX, event.clientY, event.timeStamp)) toggleLarge()
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (surface) tap.cancel()
    if (drag.current?.pointerId === event.pointerId) endDrag()
  }

  const param = edit?.param
  const at = Math.min(1, Math.max(0, param ? toNorm(param, value) : value))
  const tint = useId()
  return (
    <>
      {/* Holds the overview's place in the module while it is large, so nothing shifts. */}
      {large && <div className="sample-wave" aria-hidden="true" />}
      <div
        className="sample-wave"
        data-editable={edit ? '' : undefined}
        data-large={large ? '' : undefined}
      >
        {large && param && (
          <div className="sample-large-head">
            <dl className="sample-readout">
              <div>
                <dt>{marker}</dt>
                <dd>{formatParamValue(param, value)}</dd>
              </div>
              <div>
                <dt>Sample</dt>
                <dd>{name}</dd>
              </div>
            </dl>
            <button type="button" className="button" onClick={() => setLarge(false)}>
              Done
            </button>
          </div>
        )}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer's shortcut to the marker's knob, which is the control a keyboard or a screen reader uses */}
        <div
          className="sample-plot"
          ref={plot}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerEnd}
          onLostPointerCapture={onPointerEnd}
          onDoubleClick={edit && !surface ? toggleLarge : undefined}
        >
          <svg
            viewBox={`0 0 ${WAVE_BOX.width} ${WAVE_BOX.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {/* Dimmed before the marker, full after it: one hard stop at the marker. */}
            <defs>
              <linearGradient
                id={tint}
                gradientUnits="userSpaceOnUse"
                x1={0}
                x2={WAVE_BOX.width}
                y1={0}
                y2={0}
              >
                <stop className="sample-shape-before" offset={at} />
                <stop className="sample-shape-after" offset={at} />
              </linearGradient>
            </defs>
            <line
              className="sample-axis"
              x1={0}
              x2={WAVE_BOX.width}
              y1={WAVE_BOX.height / 2}
              y2={WAVE_BOX.height / 2}
            />
            {peaks && <path d={waveformPath(peaks, WAVE_BOX)} fill={`url(#${tint})`} />}
          </svg>
          <span className="sample-marker" style={{ left: `${at * 100}%` }}>
            <span className="sample-marker-label">{marker}</span>
          </span>
        </div>
        {children}
      </div>
    </>
  )
}
