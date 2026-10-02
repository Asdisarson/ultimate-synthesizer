/**
 * Structural sharing for the plain JSON values main sends. Every event
 * arrives as a fresh structured clone, so the rack's 30 Hz `engine` event
 * rebuilds every engine's params even when one knob moved. Sharing keeps each
 * unchanged branch at its previous reference — which is what lets selectors
 * hand back stable references and a component skip a re-render.
 */
export function shareEqual<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next
  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length
    const shared = next.map((item: unknown, i) => {
      const kept = shareEqual(prev[i], item)
      if (kept !== prev[i]) same = false
      return kept
    })
    return (same ? prev : shared) as T
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const keys = Object.keys(next)
    let same = keys.length === Object.keys(prev).length
    const shared: Record<string, unknown> = {}
    for (const key of keys) {
      const kept = shareEqual(prev[key], next[key])
      if (!Object.hasOwn(prev, key) || kept !== prev[key]) same = false
      shared[key] = kept
    }
    return (same ? prev : shared) as T
  }
  return next
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
