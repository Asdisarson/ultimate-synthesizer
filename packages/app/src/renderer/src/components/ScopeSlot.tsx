/**
 * The live display slot (#38): the room the engine panel leaves under itself
 * on a big window, filled with a spectrum or a triggered scope of what the
 * instrument plays (post-master). It shows only when that room is at least
 * SLOT_MIN_HEIGHT_PX — on engines without a sample on large windows, never
 * at 1280×800, where the panel already uses the whole height (that is the
 * knobs view: the performance view's panel is low, so there it shows on
 * every engine at every size, and the sliders view leaves it room on the
 * engines with few rows) — and it
 * watches (main taps and polls scsynth) only while shown in a visible window.
 *
 * Memoized with no props, so App re-rendering leaves it be; its frames are
 * drawn by scope-canvas.ts outside React. It renders again only when the mode
 * changes.
 */
import { memo, useEffect, useRef, useState } from 'react'
import { isSurface } from '../lib/surface-mode.js'
import { mirror, scopeWatch } from '../state/app-stores.js'
import { useRenderCount } from '../use-render-count.js'
import { MacroBank } from './mixer/MacroBank.js'
import { createScopeView, type ScopeMode, type ScopeView } from './scope-canvas.js'

const MODES: readonly { readonly id: ScopeMode; readonly label: string }[] = [
  { id: 'spectrum', label: 'Spectrum' },
  { id: 'scope', label: 'Scope' },
]

export const ScopeSlot = memo(function ScopeSlot() {
  useRenderCount('scope')
  const [mode, setMode] = useState<ScopeMode>('spectrum')
  const slot = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const view = useRef<ScopeView | null>(null)
  const initialMode = useRef(mode)

  useEffect(() => {
    if (!slot.current || !canvas.current) return
    const created = createScopeView(
      slot.current,
      [{ canvas: canvas.current, mode: initialMode.current }],
      { frames: mirror.scope, watch: scopeWatch.watcher() },
    )
    view.current = created
    return () => {
      created.dispose()
      view.current = null
    }
  }, [])

  useEffect(() => {
    view.current?.setMode(mode)
  }, [mode])

  return (
    <div className="scope-slot" ref={slot} data-shown="false" data-live="false">
      {/* Where the slot is too low for the display but a row high (#224): the macro knobs. */}
      {!isSurface() && (
        <div className="band-macros">
          <MacroBank />
        </div>
      )}
      <section className="module scope-module" aria-label="Output display">
        <header className="scope-head">
          <h3 className="module-title">Output</h3>
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
          <div className="segmented" role="group" aria-label="Display">
            {MODES.map((option) => (
              <button
                key={option.id}
                type="button"
                className="segment"
                data-selected={option.id === mode}
                aria-pressed={option.id === mode}
                onClick={() => setMode(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </header>
        <div className="scope-screen">
          <canvas
            ref={canvas}
            role="img"
            aria-label={
              mode === 'spectrum'
                ? 'Live spectrum of the output, 20 Hz to 20 kHz'
                : 'Live waveform of the output'
            }
          />
          <span className="scope-idle">No signal — SuperCollider is off</span>
        </div>
      </section>
    </div>
  )
})
