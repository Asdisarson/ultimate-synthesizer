/**
 * Escape closes one layer at a time — the topmost (most recently opened) of
 * the drawer and the popover — instead of every layer listening on window and
 * all closing together. Owners push a dismiss callback while open and pop it
 * when they close.
 */

export interface LayerStack {
  /** Registers an open layer; the returned function unregisters it (idempotent). */
  push(dismiss: () => void): () => void
  /** Dismisses the topmost layer; false when none is open. */
  dismissTop(): boolean
  size(): number
}

export function createLayerStack(): LayerStack {
  // Entries are wrapper objects, so the same callback can be open twice.
  const layers: Array<{ readonly dismiss: () => void }> = []
  return {
    push(dismiss) {
      const entry = { dismiss }
      layers.push(entry)
      return () => {
        const at = layers.indexOf(entry)
        if (at >= 0) layers.splice(at, 1)
      }
    },
    dismissTop() {
      const top = layers.at(-1)
      if (!top) return false
      top.dismiss()
      return true
    },
    size: () => layers.length,
  }
}
