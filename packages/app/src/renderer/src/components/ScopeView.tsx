/**
 * The Scope view: the live waveform and spectrum of what the instrument plays
 * (post-master), in place of the engine panel, at any window size and on every
 * engine. The rail's Scope item brings it and takes it away; the rail's engine
 * still plays. Freeze holds the picture on the frame last drawn, and a frozen
 * view watches nothing.
 *
 * The same canvas driver as the slot under the engine panel (#38,
 * scope-canvas.ts), given two screens: frames are drawn outside React, and
 * main taps and polls scsynth only while this view is up, visible and running.
 * Memoized with no props; it renders again only when Freeze changes.
 */
import { memo, useEffect, useRef, useState } from 'react'
import { mirror } from '../state/app-stores.js'
import { useRenderCount } from '../use-render-count.js'
import { usyn } from '../usyn-client.js'
import { createScopeView, type ScopeView as ScopeCanvasView } from './scope-canvas.js'

export const ScopeView = memo(function ScopeView() {
  useRenderCount('scope-view')
  const [frozen, setFrozen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const waveform = useRef<HTMLCanvasElement>(null)
  const spectrum = useRef<HTMLCanvasElement>(null)
  const view = useRef<ScopeCanvasView | null>(null)

  useEffect(() => {
    if (!root.current || !waveform.current || !spectrum.current) return
    const created = createScopeView(
      root.current,
      [
        { canvas: waveform.current, mode: 'scope' },
        { canvas: spectrum.current, mode: 'spectrum' },
      ],
      { frames: mirror.scope, watch: usyn.scope },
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

  return (
    <div className="scope-view" ref={root} data-shown="false" data-live="false">
      <section className="module scope-view-module" aria-label="Scope">
        <header className="scope-head">
          <h3 className="module-title">Output</h3>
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
          <canvas ref={waveform} role="img" aria-label="Live waveform of the output" />
          <span className="scope-idle">No signal — SuperCollider is off</span>
        </div>
        <h4 className="scope-screen-title">Spectrum</h4>
        <div className="scope-screen">
          <canvas
            ref={spectrum}
            role="img"
            aria-label="Live spectrum of the output, 20 Hz to 20 kHz"
          />
        </div>
      </section>
    </div>
  )
})
