// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * The variant switcher for the #86 mixer prototype: a pill at the bottom
 * centre, ← label →, cycling A / B / C, with a demo-state button and a view
 * button (engine / mixer / mod). Arrow keys cycle only while nothing is
 * focused (the page body), so a knob, select or field keeps its own arrows;
 * ArrowLeft/Right play no note. It never takes focus on its own.
 */
import { useEffect } from 'react'
import {
  DEMOS,
  type ProtoParams,
  step,
  VARIANT_LABELS,
  VARIANTS,
  VIEWS,
  writeParams,
} from './proto-params.js'
import './PrototypeSwitcher.css'

export function PrototypeSwitcher({ variant, demo, view }: ProtoParams) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'ArrowLeft' && event.code !== 'ArrowRight') return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat) return
      const focused = document.activeElement
      if (focused && focused !== document.body && !focused.closest('.proto-switcher')) return
      writeParams({ variant: step(VARIANTS, variant, event.code === 'ArrowRight' ? 1 : -1) })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [variant])

  return (
    <nav className="proto-switcher" aria-label="Prototype variant">
      <span className="proto-switcher-tag">PROTOTYPE #86</span>
      <button
        type="button"
        aria-label="Previous variant"
        onClick={() => writeParams({ variant: step(VARIANTS, variant, -1) })}
      >
        ←
      </button>
      <span className="proto-switcher-label">{VARIANT_LABELS[variant]}</span>
      <button
        type="button"
        aria-label="Next variant"
        onClick={() => writeParams({ variant: step(VARIANTS, variant, 1) })}
      >
        →
      </button>
      <button
        type="button"
        className="proto-switcher-demo"
        title="Demo state"
        onClick={() => writeParams({ demo: step(DEMOS, demo, 1) })}
      >
        {demo}
      </button>
      <button
        type="button"
        className="proto-switcher-demo"
        title="View"
        onClick={() => writeParams({ view: step(VIEWS, view, 1) })}
      >
        {view}
      </button>
    </nav>
  )
}
