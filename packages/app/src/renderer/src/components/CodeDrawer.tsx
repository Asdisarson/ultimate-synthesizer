/**
 * The Code drawer: the sclang eval box over the post window. It stays mounted
 * while closed (hidden and inert), so a half-written snippet survives a toggle;
 * the post log itself lives in App, so it fills while the drawer is shut.
 */
import { EvalBox } from './EvalBox.js'
import { CloseIcon } from './icons.js'
import { OutputLog } from './OutputLog.js'

export function CodeDrawer({
  open,
  booted,
  lines,
  onClose,
}: {
  open: boolean
  booted: boolean
  lines: string[]
  onClose: () => void
}) {
  return (
    <aside className="code-drawer" data-open={open} inert={!open} aria-label="Code">
      <header className="drawer-head">
        <h2 className="drawer-title">Code</h2>
        <button
          type="button"
          className="button button-icon button-quiet"
          aria-label="Close code drawer"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </header>
      <EvalBox disabled={!booted} />
      <OutputLog lines={lines} />
    </aside>
  )
}
