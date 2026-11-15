/**
 * The iPad control surface's notice (#98, #111): an iPad on the cable and the
 * question about it, the link coming up, the address to bookmark, the pairing
 * code to compare, the iPad in use, or why it could not start. One that waits
 * for an answer hangs under the header beside the session pill, like the audio
 * output's (DeviceNotice); one that only says how things stand sits at the foot
 * of the rail, where it can stay all session without covering a control
 * (`surfaceNoticePlace`). Main decides the state; the window renders it and sends the button's
 * request back.
 *
 * Non-modal, and it never takes focus: buttons and a checkbox only, no
 * autofocus, and each lets go of focus once used, so the next keys play notes
 * (musical typing owns the keyboard). A state change is announced politely
 * (role="status") without moving focus.
 */
import { useState } from 'react'
import type { SurfaceNotice as Notice, SurfaceRequest } from '../../../shared/ipc-contract.js'
import {
  ALWAYS_LABEL,
  type NoticeSegment,
  surfaceNoticePlace,
  surfaceNoticeView,
} from '../state/surface-status.js'

function Segments({ parts }: { parts: readonly NoticeSegment[] }) {
  return parts.map((part, index) => {
    // The pieces are fixed per state and never reorder.
    const key = `${index}`
    if (typeof part === 'string') return part
    if ('code' in part) {
      return (
        <span key={key} className="surface-notice-code">
          {part.code}
        </span>
      )
    }
    return (
      <span key={key} className="surface-notice-url">
        {part.url}
      </span>
    )
  })
}

export function SurfaceNotice({
  notice,
  place,
  onRequest,
}: {
  notice: Notice | null
  /** Which of the notice's two places this is; it renders only the notices that belong there. */
  place: 'header' | 'rail'
  onRequest: (request: SurfaceRequest) => void
}) {
  // The checkbox is the notice's own, unchecked each time the question comes up.
  const [always, setAlways] = useState(false)
  if (always && notice?.kind !== 'ask') setAlways(false)
  if (!notice || surfaceNoticePlace(notice) !== place) return null
  const view = surfaceNoticeView(notice)
  return (
    <div
      className="surface-notice"
      data-place={place}
      data-kind={notice.kind}
      data-tone={view.tone}
      role="status"
      aria-live="polite"
    >
      <span className="session-dot" aria-hidden="true" />
      <div className="surface-notice-body">
        <span className="surface-notice-text">
          <Segments parts={view.segments} />
        </span>
        {view.hint && (
          <span className="surface-notice-hint">
            <Segments parts={view.hint} />
          </span>
        )}
      </div>
      {view.checkbox && (
        <label className="surface-notice-always">
          <input
            type="checkbox"
            checked={always}
            onChange={(event) => {
              setAlways(event.currentTarget.checked)
              event.currentTarget.blur()
            }}
          />
          {ALWAYS_LABEL}
        </label>
      )}
      {view.actions.map((action) => (
        <button
          key={action.key}
          type="button"
          className="device-notice-button surface-notice-button"
          data-action={action.key}
          data-quiet={action.quiet || undefined}
          onClick={(event) => {
            event.currentTarget.blur()
            onRequest(action.request(always))
          }}
        >
          {action.label}
        </button>
      ))}
    </div>
  )
}
