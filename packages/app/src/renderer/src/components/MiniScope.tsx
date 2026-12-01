/**
 * The header's mini scope: a small live waveform of the output that stays in
 * view while the knobs are turned, on every engine and in the mixer. A press
 * opens the Scope view, and it steps aside while that view is up (the big
 * picture is there, and may be reading one engine). Locked to the note like
 * the view's waveform, with no text: it is too small to carry any.
 *
 * The same canvas driver as the slot and the Scope view (scope-canvas.ts),
 * sharing main's one watch with whichever of them is up (`scopeWatch`). It
 * hides, and stops watching, when the header has no room left for it.
 */
import { memo, useEffect, useRef } from 'react'
import { mirror, scopeWatch, useView, viewActions } from '../state/app-stores.js'
import { selectScopeOpen } from '../state/view.js'
import { useRenderCount } from '../use-render-count.js'
import { createScopeView } from './scope-canvas.js'

/** Narrower or lower than this, the trace says nothing: the mini scope hides. */
export const MINI_SCOPE_MIN_WIDTH_PX = 72
export const MINI_SCOPE_MIN_HEIGHT_PX = 20
/** About 20 draws a second: it is always on, and a trace this small needs no more. */
const MINI_SCOPE_DRAW_INTERVAL_MS = 50

export const MiniScope = memo(function MiniScope() {
  useRenderCount('mini-scope')
  const scopeOpen = useView(selectScopeOpen)
  const root = useRef<HTMLButtonElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    if (scopeOpen || !root.current || !canvas.current) return
    const view = createScopeView(
      root.current,
      [{ canvas: canvas.current, mode: 'scope', lock: true }],
      { frames: mirror.scope, watch: scopeWatch.watcher() },
      {
        minWidth: MINI_SCOPE_MIN_WIDTH_PX,
        minHeight: MINI_SCOPE_MIN_HEIGHT_PX,
        bare: true,
        drawIntervalMs: MINI_SCOPE_DRAW_INTERVAL_MS,
        debug: (state) => {
          window.__usynMiniScope = state
        },
      },
    )
    return () => view.dispose()
  }, [scopeOpen])

  if (scopeOpen) return null
  return (
    <button
      type="button"
      className="mini-scope"
      ref={root}
      data-shown="false"
      data-live="false"
      title="The output, live. Open the Scope view"
      aria-label="Open the Scope view"
      onClick={viewActions.toggleScope}
    >
      <canvas ref={canvas} />
    </button>
  )
})
