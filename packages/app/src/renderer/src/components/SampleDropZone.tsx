/**
 * The sample module of the sampler and granular panels (#31): the sample the
 * engine plays — its overview with the start (sampler) or grain position
 * (granular) marked, its name and facts — and the ways to load another: drop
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
 * On the control surface (#110) it only shows: the sample's overview, name and
 * facts. Loading — a file dialog, a drop, the built-in — is the Mac's (a path
 * on the Mac), so there are no actions, no drop cue and no drop handlers.
 */
import type { EngineDef } from '@usyn/sc-core/engines'
import { type DragEvent, useEffect, useId, useRef, useState } from 'react'
import { commandError } from '../lib/preset-choice.js'
import {
  droppedFile,
  droppedPathError,
  formatChannels,
  formatDuration,
  sampleView,
} from '../lib/sample-view.js'
import { isSurface } from '../lib/surface-mode.js'
import { waveformPath } from '../lib/waveform.js'
import { useInstrument } from '../state/app-stores.js'
import { usyn } from '../usyn-client.js'

/** The overview's own units; the SVG stretches to the box. */
const WAVE_BOX = { width: 1000, height: 100 }

/** A drag that carries files (not text or a link from a page). */
const carriesFiles = (event: DragEvent): boolean => event.dataTransfer.types.includes('Files')

export function SampleDropZone({
  engine,
  marker,
  markerAt,
}: {
  engine: EngineDef
  marker: string
  markerAt: number
}) {
  const surface = isSurface()
  const sessionState = useInstrument((state) => state.app.sessionState)
  const loaded = useInstrument((state) => state.rack?.samples[engine.id])
  const stored = useInstrument((state) => state.rack?.storedSamples?.[engine.id])
  const unavailable = useInstrument((state) => state.rack?.unavailable[engine.id])
  const view = sampleView({ sessionState, loaded, stored, unavailable })

  const [busy, setBusy] = useState(false)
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

  const run = async (load: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await load()
    } catch (err) {
      setError(commandError(err))
    } finally {
      setBusy(false)
    }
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

  const at = Math.min(1, Math.max(0, markerAt))
  const tint = useId()
  const message = error ?? (busy ? 'Loading…' : view.status)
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
      <div className="sample-body">
        <div className="sample-wave">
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
            {view.peaks && <path d={waveformPath(view.peaks, WAVE_BOX)} fill={`url(#${tint})`} />}
          </svg>
          <span className="sample-marker" style={{ left: `${at * 100}%` }}>
            <span className="sample-marker-label">{marker}</span>
          </span>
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
        </div>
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
                disabled={!view.canLoad || busy}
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
                  disabled={busy}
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
