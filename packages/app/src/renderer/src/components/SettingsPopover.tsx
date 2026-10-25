import { type Ref, type RefObject, useEffect } from 'react'
import type { AppSettings } from '../usyn-client.js'
import { Switch } from './Switch.js'

/**
 * App settings, anchored under the header's settings button — a disclosure,
 * not a dialog: the button carries aria-expanded / aria-controls, focus stays
 * on it when it opens, and the settings follow it in the Tab order. A click
 * outside closes it; Escape goes through the header's dismiss layer.
 */
export function SettingsPopover({
  ref,
  id,
  settings,
  onAutoBoot,
  onClose,
  anchor,
}: {
  ref?: Ref<HTMLDivElement>
  id: string
  settings: AppSettings | null
  onAutoBoot: (on: boolean) => void
  onClose: () => void
  anchor: RefObject<HTMLElement | null>
}) {
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      const popover = document.getElementById(id)
      if (popover?.contains(target) || anchor.current?.contains(target)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [id, onClose, anchor])

  return (
    <div ref={ref} id={id} className="popover settings-popover">
      <h2 className="popover-title">Settings</h2>
      <div className="setting-row">
        <div className="setting-text">
          <span className="setting-name">Boot SuperCollider on launch</span>
          <span className="setting-hint">Starts the audio server as soon as the window opens.</span>
        </div>
        <Switch
          checked={settings?.autoBoot ?? true}
          label="Boot SuperCollider on launch"
          disabled={settings === null}
          onChange={onAutoBoot}
        />
      </div>
    </div>
  )
}
