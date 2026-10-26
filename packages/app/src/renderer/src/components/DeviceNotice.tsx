/**
 * What's wrong with the audio output (#65), anchored to the session pill and
 * hanging under the header (no room in it at 1280 px): a pinned output missing
 * at boot ("Use <default> this time" / "Change device…"), an output gone
 * mid-session or one that would not start (Reboot), or a degraded boot
 * (Dismiss). Main raises and clears it, in the snapshot
 * and as `deviceNotice` events; the window only renders it and sends the
 * button's choice back.
 *
 * Non-modal, and it never takes focus: buttons only, no autofocus, and a
 * button lets go of focus once clicked, so the next keys play notes
 * (musical typing owns the keyboard).
 */
import { type DeviceAction, deviceNoticeView } from '../lib/audio-output.js'
import type { DeviceNotice as Notice } from '../usyn-client.js'

export function DeviceNotice({
  notice,
  onAction,
}: {
  notice: Notice | null
  onAction: (action: DeviceAction) => void
}) {
  if (!notice) return null
  const view = deviceNoticeView(notice)
  return (
    <div
      className="device-notice"
      data-kind={notice.kind}
      data-tone={view.tone}
      role="status"
      title={view.detail ?? undefined}
    >
      <span className="session-dot" aria-hidden="true" />
      <span className="device-notice-text">
        {view.text}
        {view.detail && <span className="visually-hidden">. {view.detail}</span>}
      </span>
      {view.actions.map(({ action, label }) => (
        <button
          key={action}
          type="button"
          className="device-notice-button"
          data-action={action}
          onClick={(event) => {
            event.currentTarget.blur()
            onAction(action)
          }}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
