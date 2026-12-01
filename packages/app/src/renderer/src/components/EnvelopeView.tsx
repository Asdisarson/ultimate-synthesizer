/**
 * The ADSR drawn from the engine's attack / decay / sustain / release, with
 * its three dots draggable (#114): the peak sideways for attack, the decay end
 * sideways for decay, the sustain end sideways for release, and the last two up
 * and down for sustain. The dot stays under the pointer (`dragAdsr`), short of
 * a param's range. It holds no value of its own: a drag reports each changed
 * param through `onDrag`, held like a knob's drag, then `onRelease` once per
 * param it moved, however the drag ends (pointerup, pointercancel, lost
 * capture, a mouse move with the button up, the window losing focus, an
 * unmount). One dot at a time. The dots take no focus and no keys: the knobs
 * beside the drawing are the envelope's accessible controls.
 *
 * A double-click on the drawing (a double-tap on the control surface) opens it
 * over the whole window, with the four values written out; Done, Escape or a
 * second double-click puts it back. It is the same element made large, so a
 * drag and its held params carry on, and it takes no focus either.
 */
import { type EngineId, type ParamDef, quantize } from '@usyn/sc-core/engines'
import { type PointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ADSR_NODES,
  type Adsr,
  type AdsrNode,
  adsrAreaPath,
  adsrLinePath,
  adsrLivePoint,
  adsrPoints,
  dragAdsr,
  nearestNode,
  type Point,
} from '../lib/envelope.js'
import { cancelOnBlur, DoubleTap } from '../lib/knob-input.js'
import { formatParamValue } from '../lib/param-display.js'
import { isSurface } from '../lib/surface-mode.js'
import { useInstrument } from '../state/app-stores.js'
import { engineVoicesSelector } from '../state/instrument.js'
import { useDismissLayer } from './use-dismiss-layer.js'

const BOX = { width: 240, height: 88, inset: 5 }

type AdsrId = keyof Adsr
const ADSR_IDS: readonly AdsrId[] = ['attack', 'decay', 'sustain', 'release']

export interface EnvelopeEdit {
  /** The four params' ranges and steps. */
  readonly params: Readonly<Record<AdsrId, ParamDef>>
  /** A drag moved the param; it is held until `onRelease`. */
  readonly onDrag: (id: AdsrId, value: number) => void
  /** The drag that moved the param ended. */
  readonly onRelease: (id: AdsrId) => void
}

export interface EnvelopeViewProps {
  readonly env: Adsr
  /** Without it the drawing is a display only. */
  readonly edit?: EnvelopeEdit
  /** The engine whose newest note travels the drawing as a dot (#216); none without it. */
  readonly live?: EngineId
}

/**
 * The live dot (#216): where the engine's newest note is on its envelope.
 * The window times the note itself — from when the voice appeared, and from
 * when its key came up — and moves the dot on animation frames through a ref,
 * so it re-renders nothing. No voice, no frames.
 */
function EnvelopeLive({ engine, env }: { engine: EngineId; env: Adsr }) {
  const select = useMemo(() => engineVoicesSelector(engine), [engine])
  const voices = useInstrument(select)
  const dot = useRef<HTMLSpanElement>(null)
  const times = useRef(new Map<number, { at: number; released: number | null }>())
  const latest = useRef(env)
  useLayoutEffect(() => {
    latest.current = env
  })

  useEffect(() => {
    const now = performance.now()
    const seen = times.current
    const ids = new Set(voices.map((voice) => voice.nodeId))
    for (const id of [...seen.keys()]) if (!ids.has(id)) seen.delete(id)
    for (const voice of voices) {
      const known = seen.get(voice.nodeId)
      if (!known) seen.set(voice.nodeId, { at: now, released: voice.gated ? null : now })
      else if (!voice.gated && known.released === null) known.released = now
    }
    if (seen.size === 0) {
      if (dot.current) dot.current.hidden = true
      return
    }
    let frame = 0
    const step = () => {
      const element = dot.current
      let newest: { at: number; released: number | null } | null = null
      for (const entry of seen.values()) if (!newest || entry.at >= newest.at) newest = entry
      const time = performance.now()
      const point = newest
        ? adsrLivePoint(
            latest.current,
            BOX,
            time - newest.at,
            newest.released === null ? null : time - newest.released,
          )
        : null
      if (element) {
        element.hidden = point === null
        if (point) {
          element.style.left = `${(point.x / BOX.width) * 100}%`
          element.style.top = `${(point.y / BOX.height) * 100}%`
        }
      }
      // Past its release the voice is still ringing out on scsynth for a moment: nothing to draw.
      if (point) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [voices])

  return <span ref={dot} className="envelope-live" hidden aria-hidden="true" />
}

interface DotDrag {
  readonly pointerId: number
  readonly node: AdsrNode
  /** From the dot's centre to where it was grabbed, in box units: no jump on the first move. */
  readonly grab: Point
  readonly moved: Set<AdsrId>
}

/**
 * The pointer in the box's units, whatever size the drawing is stretched to. Measured
 * inside the view's border, where the drawing and its dots are laid out.
 */
function boxPoint(view: Element, event: { clientX: number; clientY: number }): Point {
  const rect = view.getBoundingClientRect()
  return {
    x: ((event.clientX - rect.left - view.clientLeft) / (view.clientWidth || 1)) * BOX.width,
    y: ((event.clientY - rect.top - view.clientTop) / (view.clientHeight || 1)) * BOX.height,
  }
}

export function EnvelopeView({ env, edit, live }: EnvelopeViewProps) {
  // The plot: the drawing and its dots, and what a pointer is measured against.
  const view = useRef<HTMLDivElement>(null)
  const drag = useRef<DotDrag | null>(null)
  const [large, setLarge] = useState(false)
  useDismissLayer(large, () => setLarge(false))
  // A finger has no double-click that every browser reports (#110).
  const surface = isSurface()
  const [tap] = useState(() => new DoubleTap())
  const toggleLarge = () => setLarge((on) => !on)
  // Handlers read the props through this: pointer events can arrive faster than React re-renders.
  const latest = useRef({ env, edit })

  const endDrag = () => {
    const ended = drag.current
    if (!ended) return
    drag.current = null
    for (const id of ended.moved) latest.current.edit?.onRelease(id)
  }
  const end = useRef(endDrag)
  useLayoutEffect(() => {
    latest.current = { env, edit }
    end.current = endDrag
  })

  // The ends of a drag the dots' own pointer events can't see: the window losing focus, an unmount.
  useEffect(() => {
    const cancel = () => end.current()
    const detach = cancelOnBlur(window, cancel)
    return () => {
      detach()
      cancel()
    }
  }, [])

  const points = adsrPoints(env, BOX)
  const sustainY = points[2]?.y ?? BOX.height

  const onPointerDown = (event: PointerEvent<HTMLSpanElement>) => {
    // The primary button only; Ctrl-click is the context menu on macOS.
    if (!view.current || drag.current || event.button !== 0 || event.ctrlKey) return
    // Focus stays where it is: musical typing owns the keyboard.
    event.preventDefault()
    const pointer = boxPoint(view.current, event)
    // The nearest dot, not the one pressed: a neighbour's area may lie over it.
    const node = nearestNode(points, pointer)
    const at = points[ADSR_NODES.indexOf(node) + 1] ?? pointer
    drag.current = {
      pointerId: event.pointerId,
      node,
      grab: { x: pointer.x - at.x, y: pointer.y - at.y },
      moved: new Set(),
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent<HTMLSpanElement>) => {
    const active = drag.current
    const now = latest.current
    if (!view.current || !now.edit || active?.pointerId !== event.pointerId) return
    // A mouse whose button came up outside the window sends no pointerup.
    if (event.pointerType === 'mouse' && event.buttons === 0) return endDrag()
    const pointer = boxPoint(view.current, event)
    const target = { x: pointer.x - active.grab.x, y: pointer.y - active.grab.y }
    const next = dragAdsr(active.node, now.env, target, BOX)
    for (const [id, raw] of Object.entries(next) as [AdsrId, number][]) {
      const value = quantize(now.edit.params[id], raw)
      if (value === now.env[id]) continue
      // Until the parent re-renders, the next move builds on this value, not a stale prop.
      now.env = { ...now.env, [id]: value }
      active.moved.add(id)
      now.edit.onDrag(id, value)
    }
  }

  const onPointerEnd = (event: PointerEvent<HTMLSpanElement>) => {
    if (drag.current?.pointerId === event.pointerId) endDrag()
  }

  const plotHandlers = edit && {
    onDoubleClick: surface ? undefined : toggleLarge,
    ...(surface && {
      onPointerDown: (event: PointerEvent) =>
        tap.down(event.clientX, event.clientY, event.timeStamp),
      onPointerMove: (event: PointerEvent) => tap.move(event.clientX, event.clientY),
      onPointerUp: (event: PointerEvent) => {
        if (tap.up(event.clientX, event.clientY, event.timeStamp)) toggleLarge()
      },
      onPointerCancel: () => tap.cancel(),
    }),
  }

  return (
    <>
      {/* Holds the drawing's place in the row while it is large, so the knobs don't shift. */}
      {large && <div className="envelope-view" aria-hidden="true" />}
      <div
        className="envelope-view"
        data-editable={edit ? '' : undefined}
        data-large={large ? '' : undefined}
      >
        {large && edit && (
          <div className="envelope-large-head">
            <dl className="envelope-readout">
              {ADSR_IDS.map((id) => (
                <div key={id}>
                  <dt>{edit.params[id].label}</dt>
                  <dd>{formatParamValue(edit.params[id], env[id])}</dd>
                </div>
              ))}
            </dl>
            <button type="button" className="button" onClick={() => setLarge(false)}>
              Done
            </button>
          </div>
        )}
        <div className="envelope-plot" ref={view} {...plotHandlers}>
          <svg
            viewBox={`0 0 ${BOX.width} ${BOX.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line
              className="envelope-guide"
              x1={BOX.inset}
              x2={BOX.width - BOX.inset}
              y1={sustainY}
              y2={sustainY}
            />
            <path className="envelope-area" d={adsrAreaPath(points)} />
            <path className="envelope-line" d={adsrLinePath(points)} />
          </svg>
          {/* Nodes as HTML dots, so a stretched viewBox can't turn them into ovals. Keyed by
          name: a dot that moves must stay the same element, or it loses the pointer. */}
          {ADSR_NODES.map((node, index) => {
            const point = points[index + 1]
            if (!point) return null
            return (
              <span
                key={node}
                className="envelope-node"
                data-node={node}
                style={{
                  left: `${(point.x / BOX.width) * 100}%`,
                  top: `${(point.y / BOX.height) * 100}%`,
                }}
                {...(edit && {
                  onPointerDown,
                  onPointerMove,
                  onPointerUp: onPointerEnd,
                  onPointerCancel: onPointerEnd,
                  onLostPointerCapture: onPointerEnd,
                })}
              />
            )
          })}
          {live && <EnvelopeLive engine={live} env={env} />}
        </div>
      </div>
    </>
  )
}
