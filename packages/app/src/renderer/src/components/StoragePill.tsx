/**
 * Engine state and presets aren't reaching the disk this session (#41): the
 * store could not open (`memory` — nothing is saved), or it left a file it
 * could not read as it is (`readOnly`), or it moved a bad file aside, where
 * the user's presets now are (`setAside`), or a save failed since (`unsaved`,
 * until one lands). Main says so in the snapshot, or in a `storage` event; the
 * header shows it as a pill beside the session's, the reason in its tooltip
 * and for screen readers. Non-modal and never focusable — no button, no
 * tabindex — so it takes no keys from musical typing. Nothing when saving works.
 */
import type { StorageNotice } from '../usyn-client.js'

const LABELS: Record<StorageNotice['kind'], string> = {
  memory: 'Not saving',
  readOnly: 'Read-only',
  setAside: 'File set aside',
  unsaved: 'Not saved',
}

export function StoragePill({ storage }: { storage: StorageNotice | null }) {
  if (!storage) return null
  return (
    <span
      className="session-pill storage-pill"
      data-kind={storage.kind}
      role="status"
      title={storage.detail}
    >
      <span className="session-dot" aria-hidden="true" />
      {LABELS[storage.kind]}
      <span className="visually-hidden">: {storage.detail}</span>
    </span>
  )
}
