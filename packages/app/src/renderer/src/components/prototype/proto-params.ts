// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * The #86 mixer prototype's URL params, shared by App, the Header, the engine
 * panel and the switcher: `?proto=1&variant=A|B|C&demo=empty|busy|learning&view=engine|mixer|mod`.
 * Read and written with history.replaceState, so nothing navigates; a change is
 * announced on `proto-change` so every reader re-reads.
 */
import { createContext, useContext, useEffect, useState } from 'react'

export const VARIANTS = ['A', 'B', 'C'] as const
export const DEMOS = ['empty', 'busy', 'learning'] as const
export const VIEWS = ['engine', 'mixer', 'mod'] as const
export type Variant = (typeof VARIANTS)[number]
export type Demo = (typeof DEMOS)[number]
export type View = (typeof VIEWS)[number]

export interface ProtoParams {
  readonly on: boolean
  readonly variant: Variant
  readonly demo: Demo
  readonly view: View
}

export const VARIANT_LABELS: Record<Variant, string> = {
  A: 'A · Console',
  B: 'B · Rack rows',
  C: 'C · Strips + inspector',
}

const CHANGE_EVENT = 'proto-change'
const OFF: ProtoParams = { on: false, variant: 'A', demo: 'busy', view: 'engine' }

function readParams(): ProtoParams {
  const q = new URLSearchParams(window.location.search)
  if (q.get('proto') !== '1') return OFF
  return {
    on: true,
    variant: VARIANTS.find((v) => v === q.get('variant')) ?? 'A',
    demo: DEMOS.find((d) => d === q.get('demo')) ?? 'busy',
    view: VIEWS.find((v) => v === q.get('view')) ?? 'mixer',
  }
}

export function writeParams(next: Partial<Omit<ProtoParams, 'on'>>): void {
  const q = new URLSearchParams(window.location.search)
  q.set('proto', '1')
  if (next.variant) q.set('variant', next.variant)
  if (next.demo) q.set('demo', next.demo)
  if (next.view) q.set('view', next.view)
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

/** App provides the params; the Header and the engine panel read them without new props. */
export const ProtoContext = createContext<ProtoParams>(OFF)
export const useProto = (): ProtoParams => useContext(ProtoContext)

export function step<T>(list: readonly T[], current: T, by: number): T {
  const i = list.indexOf(current)
  return list[(i + by + list.length) % list.length] as T
}
