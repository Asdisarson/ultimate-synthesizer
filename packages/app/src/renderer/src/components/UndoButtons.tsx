/**
 * Undo and redo beside the engine's name (#221): a step back and forward
 * through what changed the engine's knobs, also on Cmd+Z and Shift+Cmd+Z
 * outside a text field (in one, those keys are the field's own). It reads the
 * undo store's slice for this engine, so a step re-renders these two buttons.
 */
import type { EngineId } from '@usyn/sc-core/engines'
import { useEffect } from 'react'
import { undoActions, undoStore } from '../state/app-stores.js'
import { useStore } from '../state/store.js'
import { RedoIcon, UndoIcon } from './icons.js'

/** A field that edits text keeps Cmd+Z for itself. */
function editsText(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element?.tagName) return false
  return (
    element.isContentEditable ||
    element.tagName === 'TEXTAREA' ||
    (element.tagName === 'INPUT' && (element as HTMLInputElement).type !== 'range')
  )
}

export function UndoButtons({ engine }: { engine: EngineId }) {
  const canUndo = useStore(undoStore, (state) => state.undo.includes(engine))
  const canRedo = useStore(undoStore, (state) => state.redo.includes(engine))

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.code !== 'KeyZ') return
      if (editsText(event.target)) return
      event.preventDefault()
      if (event.shiftKey) undoActions.redo(engine)
      else undoActions.undo(engine)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [engine])

  return (
    <span className="engine-undo">
      <button
        type="button"
        className="engine-undo-button"
        data-action="undo"
        aria-label="Undo"
        title="Undo the last change to this engine (⌘Z)"
        disabled={!canUndo}
        onClick={() => undoActions.undo(engine)}
      >
        <UndoIcon />
      </button>
      <button
        type="button"
        className="engine-undo-button"
        data-action="redo"
        aria-label="Redo"
        title="Redo (⇧⌘Z)"
        disabled={!canRedo}
        onClick={() => undoActions.redo(engine)}
      >
        <RedoIcon />
      </button>
    </span>
  )
}
