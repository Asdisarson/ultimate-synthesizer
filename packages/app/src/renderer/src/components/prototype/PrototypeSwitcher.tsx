// PROTOTYPE (#51) — throwaway; lives on branch proto/perf-strip only.
/**
 * The variant switcher for the #51 performance-strip prototype: a pill at the
 * bottom centre, ← label →, cycling none (the baseline) / A / B / C. It reads
 * and writes `?proto=1&variant=…&demo=…` with history.replaceState, so nothing
 * navigates. App renders it (and any strip) only when `proto=1` is present.
 *
 * Arrow keys cycle only while nothing is focused (the page body), so a knob,
 * select or field keeps its own arrows; ArrowLeft/Right play no note. It never
 * takes focus on its own and never prevents any other key.
 */
import { useEffect, useState } from 'react'
import { PerfStripProtoA } from './PerfStripProtoA.js'
import { PerfStripProtoB } from './PerfStripProtoB.js'
import { PerfStripProtoC } from './PerfStripProtoC.js'
import './PrototypeSwitcher.css'

const VARIANTS = ['none', 'A', 'B', 'C'] as const
const DEMOS = ['idle', 'running', 'midi-lost'] as const
type Variant = (typeof VARIANTS)[number]
type Demo = (typeof DEMOS)[number]
interface ProtoParams {
  on: boolean
  variant: Variant
  demo: Demo
}

const LABELS: Record<Variant, string> = {
  none: 'Baseline (no strip)',
  A: 'A · Hardware row',
  B: 'B · Summary pills',
  C: 'C · Arp lane',
}
/** Dispatched after every replaceState here, so App and the pill re-read the params. */
const CHANGE_EVENT = 'proto-change'

function readParams(): ProtoParams {
  const q = new URLSearchParams(window.location.search)
  const variant = VARIANTS.find((v) => v === q.get('variant')) ?? 'A'
  const demo = DEMOS.find((d) => d === q.get('demo')) ?? 'running'
  return { on: q.get('proto') === '1', variant, demo }
}

function writeParams(next: Partial<ProtoParams>): void {
  const q = new URLSearchParams(window.location.search)
  if (next.variant) q.set('variant', next.variant)
  if (next.demo) q.set('demo', next.demo)
  window.history.replaceState(null, '', `?${q.toString()}`)
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function useProtoParams(): ProtoParams {
  const [params, setParams] = useState(readParams)
  useEffect(() => {
    const sync = () => setParams(readParams())
    window.addEventListener(CHANGE_EVENT, sync)
    window.addEventListener('popstate', sync)
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync)
      window.removeEventListener('popstate', sync)
    }
  }, [])
  return params
}

/** The chosen variant, or nothing for the baseline. */
export function ProtoStrip({ variant, demo }: { variant: Variant; demo: Demo }) {
  if (variant === 'A') return <PerfStripProtoA demo={demo} />
  if (variant === 'B') return <PerfStripProtoB demo={demo} />
  if (variant === 'C') return <PerfStripProtoC demo={demo} />
  return null
}

function step<T>(list: readonly T[], current: T, by: number): T {
  const i = list.indexOf(current)
  return list[(i + by + list.length) % list.length] as T
}

export function PrototypeSwitcher({ variant, demo }: { variant: Variant; demo: Demo }) {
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
      <span className="proto-switcher-tag">PROTOTYPE #51</span>
      <button
        type="button"
        aria-label="Previous variant"
        onClick={() => writeParams({ variant: step(VARIANTS, variant, -1) })}
      >
        ←
      </button>
      <span className="proto-switcher-label">{LABELS[variant]}</span>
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
    </nav>
  )
}
