import { type RefObject, useEffect, useRef } from 'react'
import type { AppSettings } from '../usyn-client.js'
import { Switch } from './Switch.js'

/**
 * App settings, anchored under the header's settings button. Closes on Escape
 * or a click outside it (the button itself toggles).
 */
export function SettingsPopover({
  settings,
  onAutoBoot,
  onClose,
  anchor,
}: {
  settings: AppSettings | null
  onAutoBoot: (on: boolean) => void
  onClose: () => void
  anchor: RefObject<HTMLElement | null>
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (ref.current?.contains(target) || anchor.current?.contains(target)) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer)
    }
  }, [onClose, anchor])

  return (
    <div ref={ref} className="popover settings-popover" role="dialog" aria-label="Settings">
      <h2 className="popover-title">Settings</h2>
      <div className="setting-row">
        <div className="setting-text">
          <span className="setting-name" id="setting-autoboot">
            Boot SuperCollider on launch
          </span>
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
