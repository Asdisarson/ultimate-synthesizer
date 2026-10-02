/**
 * The Code drawer editor's own keys (pure, so it runs without a DOM): ⌘↩ or
 * Ctrl+↩ runs the code, and Esc leaves the editor — focus goes back to the
 * app, so musical typing plays again, while the drawer stays open. Every other
 * key types.
 */

/** The KeyboardEvent fields the editor reads. */
export interface EditorKey {
  readonly key: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly isComposing: boolean
}

export function editorKeyAction(event: EditorKey): 'run' | 'leave' | null {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') return 'run'
  // An Esc that cancels an IME composition belongs to the composition.
  if (event.key === 'Escape' && !event.isComposing) return 'leave'
  return null
}
