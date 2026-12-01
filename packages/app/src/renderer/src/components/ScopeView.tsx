/**
 * The Scope view: the live waveform and spectrum of what the instrument plays
 * (post-master), in place of the engine panel, at any window size and on every
 * engine. The rail's Scope item brings it and takes it away; the rail's engine
 * still plays. Its list picks what is shown: the output, or one engine's voices
 * before its inserts (main moves the tap; leaving the view puts it back on the
 * output, which is what the slot under the panel shows). The waveform locks to
 * the note: two cycles of it whenever the sound has a steady pitch. Freeze
 * holds the picture on the frame last drawn, and a frozen view watches nothing.
 *
 * The same canvas driver as the slot under the engine panel (#38,
 * scope-canvas.ts), given two screens: frames are drawn outside React, and
 * main taps and polls scsynth only while this view is up, visible and running.
 * Memoized with no props; it renders again only when Freeze changes.
 */
import type { ScopeSource } from '@usyn/sc-core'
import { ENGINES } from '@usyn/sc-core/engines'
import { memo, useEffect, useRef, useState } from 'react'
import { mirror, scopeWatch, useView, viewActions } from '../state/app-stores.js'
import { selectScopeSource } from '../state/view.js'
import { useRenderCount } from '../use-render-count.js'
import { usyn } from '../usyn-client.js'
import { ChevronIcon } from './icons.js'
import { createScopeView, type ScopeView as ScopeCanvasView } from './scope-canvas.js'

const sendSource = (source: ScopeSource) => {
  usyn.scopeSource(source).catch((err: unknown) => {
    console.error(
      `[usyn] could not point the scope at ${source}: ${err instanceof Error ? err.message : String(err)}`,
    )
  })
}

export const ScopeView = memo(function ScopeView() {
  useRenderCount('scope-view')
  const [frozen, setFrozen] = useState(false)
  const source = useView(selectScopeSource)
  const root = useRef<HTMLDivElement>(null)
  const waveform = useRef<HTMLCanvasElement>(null)
  const spectrum = useRef<HTMLCanvasElement>(null)
  const view = useRef<ScopeCanvasView | null>(null)

  useEffect(() => {
    if (!root.current || !waveform.current || !spectrum.current) return
    const created = createScopeView(
      root.current,
      [
        { canvas: waveform.current, mode: 'scope', lock: true },
        { canvas: spectrum.current, mode: 'spectrum' },
      ],
      { frames: mirror.scope, watch: scopeWatch.watcher() },
    )
    view.current = created
    return () => {
      created.dispose()
      view.current = null
    }
  }, [])

  useEffect(() => {
    view.current?.setFrozen(frozen)
  }, [frozen])

  // Main's tap follows the pick while the view is up, and goes back to the output with it.
  useEffect(() => {
    sendSource(source)
  }, [source])
  useEffect(() => () => sendSource('output'), [])

  return (
    <div className="scope-view" ref={root} data-shown="false" data-live="false">
      <section className="module scope-view-module" aria-label="Scope">
        <header className="scope-head">
          <label className="scope-source">
            <span className="visually-hidden">Scope source</span>
            <select
              value={source}
              aria-label="Scope source"
              onChange={(event) => {
                const next = event.currentTarget.value as ScopeSource
                // Let go of focus: the keys are musical typing's.
                event.currentTarget.blur()
                // A held picture is the old source's: a new source runs.
                setFrozen(false)
                viewActions.setScopeSource(next)
              }}
            >
              <option value="output">Output</option>
              {ENGINES.map((engine) => (
                <option key={engine.id} value={engine.id}>
                  {engine.label}
                </option>
              ))}
            </select>
            <ChevronIcon />
          </label>
          <button
            type="button"
            className="segment scope-freeze"
            data-selected={frozen}
            aria-pressed={frozen}
            title={frozen ? 'Let the picture run again' : 'Hold the picture still'}
            onClick={() => setFrozen((on) => !on)}
          >
            Freeze
          </button>
        </header>
        <h4 className="scope-screen-title">Waveform</h4>
        <div className="scope-screen">
          <canvas ref={waveform} role="img" aria-label="Live waveform" />
          <span className="scope-idle">No signal — SuperCollider is off</span>
        </div>
        <h4 className="scope-screen-title">Spectrum</h4>
        <div className="scope-screen">
          <canvas ref={spectrum} role="img" aria-label="Live spectrum, 20 Hz to 20 kHz" />
        </div>
      </section>
    </div>
  )
})
