/**
 * The Code drawer: the sclang eval box over the post window. It stays mounted
 * while closed (hidden and inert), so a half-written snippet survives a toggle;
 * the post log itself lives in App, so it fills while the drawer is shut.
 * Opening it takes no focus (the user's call, #13): musical typing keeps
 * playing until the editor is clicked, and Esc in the editor hands focus back
 * (`onLeaveEditor`) so the keys play again. App hands focus back on close.
 */
import type { Ref } from 'react'
import { EvalBox } from './EvalBox.js'
import { CloseIcon } from './icons.js'
import { OutputLog } from './OutputLog.js'

export function CodeDrawer({
  ref,
  open,
  booted,
  lines,
  onClose,
  onLeaveEditor,
}: {
  ref?: Ref<HTMLElement>
  open: boolean
  booted: boolean
  lines: string[]
  onClose: () => void
  onLeaveEditor: () => void
}) {
  return (
    <aside ref={ref} className="code-drawer" data-open={open} inert={!open} aria-label="Code">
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
      <EvalBox booted={booted} onLeave={onLeaveEditor} />
      <OutputLog lines={lines} />
    </aside>
  )
}
