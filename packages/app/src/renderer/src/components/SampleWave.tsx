/**
 * The sample's overview with its markers, each draggable: the sampler's Start
 * and End, between which the sample plays (and, with Loop on, repeats: the
 * stretch is tinted), or the granular engine's grain Position. A mouse press
 * anywhere on the overview puts the nearest marker there and it follows the
 * pointer (`waveFraction`, `nearestMarker`); under a finger the marker follows
 * once the finger has moved sideways, so a touch that scrolls the panel, or a
 * tap, never moves one. Start stays before End (`boundMarker`).
 *
 * It holds no value of its own: a drag reports each new value through the
 * marker's `onDrag`, held like a knob's drag, then `onRelease` once, however
 * the drag ends (pointerup, pointercancel, lost capture, a mouse move with the
 * button up, the window losing focus, an unmount). It takes no focus and no
 * keys: the knob of the same param is the accessible control.
 *
 * A double-click on the overview (a double-tap on the control surface) opens
 * it over the whole window, with the markers' values and the sample's name
 * written out; Done, Escape or a second double-click puts it back. The
 * double-click itself leaves the markers where they were. It is the same
 * element made large, like the envelope's (EnvelopeView).
 *
 * A kit (#132): given the Sampler's slices, the overview shows a line where
 * each one starts, flagged with its note, in place of the markers (Start and
 * End do not move a slice voice), and a pointer drags the nearest slice point
 * the same way. A drag reports the whole list of points, the dragged one short
 * of its neighbours (`sliceDragged`).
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
import { type SliceLine, sliceDragged } from '../lib/slice-view.js'
import { isSurface } from '../lib/surface-mode.js'
import { boundMarker, nearestMarker, waveFraction, waveformPath } from '../lib/waveform.js'
import { useDismissLayer } from './use-dismiss-layer.js'

/** The overview's own units; the SVG stretches to the box. */
const WAVE_BOX = { width: 1000, height: 100 }
/** Two markers stay this far apart, of the overview's width: Start never reaches End. */
const MARKER_GAP = 0.01

export interface WaveMarker {
  /** The marker's param: its id, label, range and step. */
  readonly param: ParamDef
  readonly value: number
  /** A drag moved the marker; the param is held until `onRelease`. Without both, it only shows. */
  readonly onDrag?: (value: number) => void
  /** The drag that moved it ended. */
  readonly onRelease?: () => void
}

/** A kit's slices on the overview (#132). */
export interface WaveSlices {
  /** A line where each slice starts, in order, with the note that plays it. */
  readonly lines: readonly SliceLine[]
  /** Cut from another sample than the one loaded: drawn as such. */
  readonly stale?: boolean
  /** A drag moved a slice point: every point, the dragged one in its new place. Without both, they only show. */
  readonly onDrag?: (points: number[]) => void
  /** The drag that moved it ended. */
  readonly onRelease?: () => void
}

export interface SampleWaveProps {
  readonly peaks: readonly number[] | null
  /** One marker (a position), or two in order (a start and an end: what plays is between them). */
  readonly markers: readonly WaveMarker[]
  /** With any line, the overview is a kit's: the slices show and drag, the markers do not. */
  readonly slices?: WaveSlices
  /** With two markers: whether the stretch between them repeats. */
  readonly loop?: boolean
  /** The sample's name, shown when the overview is large. */
  readonly name: string
  /** What lies over the overview: the drop cue, the status line. */
  readonly children?: ReactNode
}

const fraction = (marker: WaveMarker) =>
  Math.min(1, Math.max(0, toNorm(marker.param, marker.value)))

/**
 * What a pointer drags on the overview, whichever it is: the markers, each a
 * param's value, or a kit's slice points, each already a place across it.
 */
interface Handles {
  readonly editable: boolean
  /** Each handle's value as the props give it. */
  readonly values: number[]
  /** Where each handle is, 0–1 across the overview, for these values. */
  positions(values: readonly number[]): number[]
  /** The value handle `index` takes when a pointer asks it to go to `at`. */
  valueAt(index: number, at: number, values: readonly number[]): number
  /** Handle `index` moved: `values` is every handle's now. */
  drag(index: number, values: readonly number[]): void
  release(index: number): void
}

function markerHandles(markers: readonly WaveMarker[]): Handles {
  const positions = (values: readonly number[]) =>
    markers.map((marker, index) => toNorm(marker.param, values[index] ?? marker.value))
  return {
    editable: markers.some((marker) => marker.onDrag),
    values: markers.map((marker) => marker.value),
    positions,
    valueAt(index, at, values) {
      const marker = markers[index]
      // A marker that only shows stays where it is.
      if (!marker?.onDrag) return values[index] ?? at
      const bounded = boundMarker(index, at, positions(values), MARKER_GAP)
      return quantize(marker.param, fromNorm(marker.param, bounded))
    },
    drag: (index, values) => markers[index]?.onDrag?.(values[index] as number),
    release: (index) => markers[index]?.onRelease?.(),
  }
}

function sliceHandles(slices: WaveSlices): Handles {
  return {
    editable: slices.onDrag !== undefined,
    values: slices.lines.map((line) => line.at),
    positions: (values) => [...values],
    valueAt: (index, at, values) => sliceDragged(values, index, at)[index] as number,
    drag: (_index, values) => slices.onDrag?.([...values]),
    release: () => slices.onRelease?.(),
  }
}

export function SampleWave({ peaks, markers, slices, loop, name, children }: SampleWaveProps) {
  const plot = useRef<HTMLDivElement>(null)
  /**
   * The pointer on the overview: the marker it took and where it went down,
   * whether that marker follows it yet (a finger's first sideways move starts
   * that), and whether it has moved the value.
   */
  const drag = useRef<{
    pointerId: number
    index: number
    downX: number
    following: boolean
    moved: boolean
  } | null>(null)
  // A kit's overview: its slices take the markers' place, on screen and under the pointer.
  const kit = slices !== undefined && slices.lines.length > 0
  const handles = kit ? sliceHandles(slices) : markerHandles(markers)
  const editable = handles.editable
  const [large, setLarge] = useState(false)
  useDismissLayer(large, () => setLarge(false))
  // A finger has no double-click that every browser reports (#110).
  const surface = isSurface()
  const [tap] = useState(() => new DoubleTap())

  // Handlers read the props through this: pointer events can arrive faster than React re-renders.
  const latest = useRef({ handles, values: handles.values })
  /**
   * The values before the press that may turn out to be a double-click's first,
   * when that press was, and whether it went on to drag: a press right after a
   * drag starts a new gesture, not a double-click.
   */
  const before = useRef({
    values: latest.current.values,
    at: Number.NEGATIVE_INFINITY,
    dragged: false,
  })

  const endDrag = () => {
    const ended = drag.current
    if (!ended) return
    drag.current = null
    if (ended.moved) latest.current.handles.release(ended.index)
  }
  const end = useRef(endDrag)
  useLayoutEffect(() => {
    latest.current = { handles, values: handles.values }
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

  /** A double-click opened or closed the large view: its presses were no edit, so the markers go back. */
  const toggleLarge = () => {
    setLarge((on) => !on)
    const now = latest.current
    if (!now.handles.editable) return
    now.values.forEach((value, index) => {
      const was = before.current.values[index]
      if (was === undefined || was === value) return
      now.values[index] = was
      now.handles.drag(index, now.values)
      now.handles.release(index)
    })
  }

  /** How far across the overview the pointer is, 0–1. */
  const across = (event: PointerEvent): number => {
    const rect = plot.current?.getBoundingClientRect()
    return rect ? waveFraction(event.clientX, rect.left, rect.width) : 0
  }

  /** The dragged marker (or slice point) goes under the pointer, short of its neighbour. */
  const follow = (event: PointerEvent) => {
    const now = latest.current
    const active = drag.current
    if (!active || !now.handles.editable || now.values[active.index] === undefined) return
    const next = now.handles.valueAt(active.index, across(event), now.values)
    if (next === now.values[active.index]) return
    // Until the parent re-renders, the next move builds on this value, not a stale prop.
    now.values[active.index] = next
    active.moved = true
    now.handles.drag(active.index, now.values)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (surface) tap.down(event.clientX, event.clientY, event.timeStamp)
    // The primary button only; Ctrl-click is the context menu on macOS.
    if (!editable || drag.current || event.button !== 0 || event.ctrlKey) return
    // Focus stays where it is: musical typing owns the keyboard.
    event.preventDefault()
    const now = latest.current
    // A second press soon after the first is a double-click's: what to go back to stays the first's.
    if (before.current.dragged || event.timeStamp - before.current.at > DOUBLE_TAP_MS) {
      before.current = { values: [...now.values], at: event.timeStamp, dragged: false }
    }
    const index = nearestMarker(now.handles.positions(now.values), across(event))
    const mouse = event.pointerType === 'mouse'
    drag.current = {
      pointerId: event.pointerId,
      index,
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
    if (surface && editable && tap.up(event.clientX, event.clientY, event.timeStamp)) toggleLarge()
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (surface) tap.cancel()
    if (drag.current?.pointerId === event.pointerId) endDrag()
  }

  const at = kit ? [] : markers.map(fraction)
  // What plays: from the first marker on, and with a second one only up to it; of a kit, from its first slice on.
  const from = kit ? (slices.lines[0]?.at ?? 0) : (at[0] ?? 0)
  const to = at.length > 1 ? (at[1] ?? 1) : 1
  const tint = useId()
  return (
    <>
      {/* Holds the overview's place in the module while it is large, so nothing shifts. */}
      {large && <div className="sample-wave" aria-hidden="true" />}
      <div
        className="sample-wave"
        data-editable={editable ? '' : undefined}
        data-large={large ? '' : undefined}
      >
        {large && (
          <div className="sample-large-head">
            <dl className="sample-readout">
              {kit ? (
                <div>
                  <dt>Slices</dt>
                  <dd>{slices.lines.length}</dd>
                </div>
              ) : (
                markers.map((marker) => (
                  <div key={marker.param.id}>
                    <dt>{marker.param.label}</dt>
                    <dd>{formatParamValue(marker.param, marker.value)}</dd>
                  </div>
                ))
              )}
              {loop !== undefined && (
                <div>
                  <dt>Loop</dt>
                  <dd>{loop ? 'On' : 'Off'}</dd>
                </div>
              )}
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
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer's shortcut to the markers' knobs, which are the controls a keyboard or a screen reader uses */}
        <div
          className="sample-plot"
          ref={plot}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerEnd}
          onLostPointerCapture={onPointerEnd}
          onDoubleClick={editable && !surface ? toggleLarge : undefined}
        >
          {/* The stretch that repeats, tinted behind the waveform. */}
          {loop && at.length > 1 && (
            <span
              className="sample-loop"
              style={{ left: `${from * 100}%`, width: `${Math.max(0, to - from) * 100}%` }}
            />
          )}
          <svg
            viewBox={`0 0 ${WAVE_BOX.width} ${WAVE_BOX.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {/* Dimmed outside what plays, full inside it: a hard stop at each marker. */}
            <defs>
              <linearGradient
                id={tint}
                gradientUnits="userSpaceOnUse"
                x1={0}
                x2={WAVE_BOX.width}
                y1={0}
                y2={0}
              >
                <stop className="sample-shape-before" offset={from} />
                <stop className="sample-shape-after" offset={from} />
                <stop className="sample-shape-after" offset={to} />
                <stop className="sample-shape-before" offset={to} />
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
          {/* A kit's slices: a line where each starts. Start and End are the markers; these are not. */}
          {kit &&
            slices.lines.map((line, index) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: a slice is its place in the kit, and a drag never reorders them
                key={index}
                className="sample-slice"
                data-slice={index}
                data-stale={slices.stale ? '' : undefined}
                style={{ left: `${line.at * 100}%` }}
              >
                <span className="sample-slice-label">{line.label}</span>
              </span>
            ))}
          {(kit ? [] : markers).map((marker, index) => (
            <span
              key={marker.param.id}
              className="sample-marker"
              data-marker={marker.param.id}
              // The last of two closes the stretch: its flag hangs on the inside, to its left.
              data-side={index > 0 ? 'end' : undefined}
              style={{ left: `${(at[index] ?? 0) * 100}%` }}
            >
              <span className="sample-marker-label">{marker.param.label}</span>
            </span>
          ))}
        </div>
        {children}
      </div>
    </>
  )
}
