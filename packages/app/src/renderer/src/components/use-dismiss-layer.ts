/**
 * Escape for floating layers (the Code drawer, the settings popover): one
 * window listener, and only the topmost open layer closes per press.
 */
import { useEffect, useLayoutEffect, useRef } from 'react'
import { createLayerStack } from '../lib/layers.js'

const layers = createLayerStack()
let listening = false

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  if (layers.dismissTop()) event.preventDefault()
}

/**
 * Call just before a layer closes: when focus is inside it (or already lost to
 * <body>), give it back to `to` — usually the control that opened the layer —
 * instead of letting it drop to <body> once the layer goes inert or unmounts.
 */
export function handBackFocus(layer: HTMLElement | null, to: HTMLElement | null): void {
  const active = document.activeElement
  if (!active || active === document.body || layer?.contains(active)) to?.focus()
}

/** While `open`, Escape calls `onDismiss` — unless a layer opened after this one is still open. */
export function useDismissLayer(open: boolean, onDismiss: () => void): void {
  const latest = useRef(onDismiss)
  useLayoutEffect(() => {
    latest.current = onDismiss
  })
  useEffect(() => {
    if (!open) return
    if (!listening) {
      window.addEventListener('keydown', onKeyDown)
      listening = true
    }
    return layers.push(() => latest.current())
  }, [open])
}
