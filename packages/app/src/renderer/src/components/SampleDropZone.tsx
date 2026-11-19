/**
 * The sample module of the sampler and granular panels (#31): the sample the
 * engine plays — its overview with the start and end (sampler) or grain
 * position (granular) marked and draggable (SampleWave), its name and facts —
 * and the ways to load another: drop
 * a sound file anywhere on the module, or Load sample… (main's own file
 * dialog), or go back to the built-in sample.
 *
 * Everything shown is main's (lib/sample-view.ts): the loaded sample, or with
 * SC off the one the engine remembers. A load that fails leaves the current
 * sample playing and shown, with the reason inline. A dropped file reaches
 * main as its path (`webUtils.getPathForFile`, read inside the drop event);
 * main's rack checks it — absolute, a regular file, size, extension against
 * header — before anything is copied or scsynth reads it. A drop anywhere
 * else in the window does nothing (drop-guard.ts).
 *
 * The Sampler's slices (#132): the Slices row cuts the sample into a kit, in
 * equal parts or at its onsets, or clears the slices; with any, the overview
 * shows them in place of Start and End, and a drag moves a slice point. The
 * dragged point shows at once and is sent once, when the drag ends. The
 * granular engine has no slices.
 *
 * On the control surface (#110) the markers drag as on the Mac, and the rest
 * only shows: the sample's name and facts, and a kit's slices, which never
 * move there. Loading — a file dialog, a drop, the built-in — is the Mac's (a path
 * on the Mac), and so is cutting slices, so there are no actions, no Slices
 * row, no drop cue and no drop handlers.
 */
import { type EngineDef, SLICE_ENGINE } from '@usyn/sc-core/engines'
import { type DragEvent, useEffect, useRef, useState } from 'react'
import { commandError } from '../lib/preset-choice.js'
import {
  droppedFile,
  droppedPathError,
  formatChannels,
  formatDuration,
  sampleView,
} from '../lib/sample-view.js'
import { sliceCountStep, sliceView } from '../lib/slice-view.js'
import { isSurface } from '../lib/surface-mode.js'
import { useInstrument } from '../state/app-stores.js'
import { usyn } from '../usyn-client.js'
import { SampleWave, type WaveMarker } from './SampleWave.js'

/** What an equal division is asked for until the stepper says otherwise. */
const DEFAULT_SLICE_COUNT = 8

/** A drag that carries files (not text or a link from a page). */
const carriesFiles = (event: DragEvent): boolean => event.dataTransfer.types.includes('Files')

export function SampleDropZone({
  engine,
  markers,
  loop,
}: {
  engine: EngineDef
  /** The overview's markers (#114): the sampler's Start and End, or the granular Position. */
  markers: readonly WaveMarker[]
  /** The sampler's Loop: whether the stretch between Start and End repeats. */
  loop?: boolean
}) {
  const surface = isSurface()
  const sessionState = useInstrument((state) => state.app.sessionState)
  const loaded = useInstrument((state) => state.rack?.samples[engine.id])
  const stored = useInstrument((state) => state.rack?.storedSamples?.[engine.id])
  const unavailable = useInstrument((state) => state.rack?.unavailable[engine.id])
  const view = sampleView({ sessionState, loaded, stored, unavailable })
  const slices = useInstrument((state) => state.rack?.slices?.[engine.id])
  /**
   * The slice points under a drag: shown at once, sent once when it ends, and
   * shown until main's slices have moved (or the send failed), so the line
   * never jumps back in between.
   */
  const [dragged, setDragged] = useState<number[] | null>(null)
  const draggedNow = useRef<number[] | null>(null)
  const draggedSent = useRef(false)
  const dropDragged = () => {
    draggedNow.current = null
    draggedSent.current = false
    setDragged(null)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: main's slices changing is the cue; dropDragged reads only refs
  useEffect(() => {
    if (draggedSent.current) dropDragged()
  }, [slices])
  const kitView = sliceView(
    dragged && slices ? { ...slices, points: dragged } : slices,
    loaded?.frames,
  )
  const [sliceCount, setSliceCount] = useState(DEFAULT_SLICE_COUNT)

  /** What is in flight, as the status line says it; null when nothing is. */
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  // dragenter/dragleave fire for every child crossed: count them, so the
  // highlight doesn't flicker on and off inside the module.
  const dragDepth = useRef(0)

  // A new sample playing — from here, a preset, or Claude — settles the last error.
  const bufnum = loaded?.bufnum
  useEffect(() => {
    if (bufnum !== undefined) setError(null)
  }, [bufnum])

  /** Resolves true once `load` did, false (the reason shown inline) when it failed. */
  const run = async (load: () => Promise<unknown>, doing = 'Loading…'): Promise<boolean> => {
    setBusy(doing)
    setError(null)
    try {
      await load()
      return true
    } catch (err) {
      setError(commandError(err))
      return false
    } finally {
      setBusy(null)
    }
  }

  const dragSlices = (points: number[]) => {
    draggedNow.current = points
    draggedSent.current = false
    setDragged(points)
  }
  /** The drag ended: main gets the points, once. */
  const releaseSlices = () => {
    const points = draggedNow.current
    if (!points) return
    draggedSent.current = true
    void run(() => usyn.engine({ op: 'slices', action: 'set', points }), 'Moving the slice…').then(
      (sent) => {
        // Refused: back to where main has them. Otherwise main's slices moving drops the drag.
        if (!sent && draggedNow.current === points) dropDragged()
      },
    )
  }

  const loadPath = (path: string) =>
    run(() => usyn.engine({ op: 'loadSample', engine: engine.id, path }))

  const onDragEnter = (event: DragEvent) => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragOver(true)
  }
  const onDragOver = (event: DragEvent) => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (event: DragEvent) => {
    if (!carriesFiles(event)) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragOver(false)
  }
  const onDrop = (event: DragEvent) => {
    // Never Chromium's default (it would open the file in the window).
    event.preventDefault()
    dragDepth.current = 0
    setDragOver(false)
    // One load at a time, like the Load sample… button: an overlapping run
    // would clear this one's busy state (and its error) while it still runs.
    if (busy) return
    const file = droppedFile(event.dataTransfer.files)
    if (typeof file === 'string') {
      setError(file)
      return
    }
    // Inside the event: the File is only resolvable to its path while it lasts.
    const path = usyn.pathForFile(file)
    const refused = droppedPathError(path, file.name)
    if (refused) {
      setError(refused)
      return
    }
    if (!view.canLoad) {
      setError('Boot SuperCollider to load a sample')
      return
    }
    void loadPath(path)
  }

  const message = error ?? busy ?? view.status
  const messageRole = error ? 'alert' : 'status'
  return (
    <section
      className="module sample-area"
      aria-label="Sample"
      data-drag-over={dragOver}
      onDragEnter={surface ? undefined : onDragEnter}
      onDragOver={surface ? undefined : onDragOver}
      onDragLeave={surface ? undefined : onDragLeave}
      onDrop={surface ? undefined : onDrop}
    >
      <h3 className="module-title">Sample</h3>
      {/* On the title's line, so the module is no taller or wider for it. */}
      {engine.id === SLICE_ENGINE && (kitView.kit || !surface) && (
        <div className="sample-tools">
          {kitView.kit && (
            <span
              className="hint sample-kit"
              title="Each slice plays on its own key, from C1 up, at the speed it was recorded. Start, End and Root rest while there are slices."
            >
              {kitView.summary}
            </span>
          )}
          {kitView.stale && <span className="tag">Cut from another sample</span>}
          {!surface && (
            // biome-ignore lint/a11y/useSemanticElements: a fieldset lays its legend out on its border; this is one plain row
            <div className="sample-slices" role="group" aria-label="Slices">
              <span className="sample-slices-title" aria-hidden="true">
                Slices
              </span>
              <div className="stepper">
                <button
                  type="button"
                  className="stepper-button"
                  aria-label="Fewer slices"
                  disabled={sliceCount <= 1}
                  onClick={() => setSliceCount((count) => sliceCountStep(count, -1))}
                >
                  −
                </button>
                <span className="stepper-value sample-slices-count">{sliceCount}</span>
                <button
                  type="button"
                  className="stepper-button"
                  aria-label="More slices"
                  disabled={sliceCountStep(sliceCount, 1) === sliceCount}
                  onClick={() => setSliceCount((count) => sliceCountStep(count, 1))}
                >
                  +
                </button>
              </div>
              <button
                type="button"
                className="button"
                disabled={busy !== null}
                title="Cut the sample into that many slices of one length"
                onClick={() =>
                  void run(
                    () => usyn.engine({ op: 'slices', action: 'equal', count: sliceCount }),
                    'Cutting…',
                  )
                }
              >
                Cut in {sliceCount}
              </button>
              <button
                type="button"
                className="button"
                disabled={!view.canLoad || !loaded || busy !== null}
                title={
                  view.canLoad
                    ? 'Cut where the sample’s hits start (a WAV file)'
                    : 'Boot SuperCollider to find the onsets'
                }
                onClick={() =>
                  void run(() => usyn.engine({ op: 'slices', action: 'detect' }), 'Finding onsets…')
                }
              >
                Cut at onsets
              </button>
              <button
                type="button"
                className="button"
                aria-label="Clear slices"
                disabled={!kitView.kit || busy !== null}
                title="No slices: the sample plays whole again, from Start to End"
                onClick={() => void run(() => usyn.engine({ op: 'slices', action: 'clear' }))}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      )}
      <div className="sample-body">
        <SampleWave
          peaks={view.peaks}
          markers={markers}
          slices={{
            lines: kitView.lines,
            stale: kitView.stale,
            // Cutting slices is the Mac's: on the surface they only show.
            ...(surface ? {} : { onDrag: dragSlices, onRelease: releaseSlices }),
          }}
          loop={loop}
          name={view.name}
        >
          {dragOver && !surface && <span className="sample-drop-cue">Drop to load</span>}
          {message && (
            <span
              className="sample-message"
              role={messageRole}
              data-kind={error ? 'error' : 'status'}
              title={message}
            >
              {message}
            </span>
          )}
        </SampleWave>
        <div className="sample-info">
          <div className="sample-name">
            <span className="sample-file" title={view.path ?? view.name}>
              {view.name}
            </span>
            {view.builtIn && <span className="tag">Built-in</span>}
          </div>
          <dl className="sample-facts">
            <div>
              <dt>Length</dt>
              <dd>{view.facts ? formatDuration(view.facts.seconds) : '–'}</dd>
            </div>
            <div>
              <dt>Channels</dt>
              <dd>{view.facts ? formatChannels(view.facts.channels) : '–'}</dd>
            </div>
            <div>
              <dt>Rate</dt>
              <dd>{view.facts ? `${(view.facts.sampleRate / 1000).toFixed(1)} kHz` : '–'}</dd>
            </div>
          </dl>
          {!surface && (
            <div className="sample-actions">
              <button
                type="button"
                className="button"
                disabled={!view.canLoad || busy !== null}
                title={view.canLoad ? undefined : 'Boot SuperCollider to load a sample'}
                onClick={() =>
                  void run(async () => {
                    await usyn.pickSample(engine.id)
                  })
                }
              >
                Load sample…
              </button>
              {view.canReset && (
                <button
                  type="button"
                  className="button"
                  disabled={busy !== null}
                  title="Back to SuperCollider’s bundled sample (a11wlk01.wav)"
                  onClick={() =>
                    void run(() => usyn.engine({ op: 'loadSample', engine: engine.id, path: null }))
                  }
                >
                  Use built-in
                </button>
              )}
              {!view.canReset && <span className="hint">or drop a sound file here</span>}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
