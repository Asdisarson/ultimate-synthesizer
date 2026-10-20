/** The slice of WebContents the prompt reloads (tests pass a fake). */
interface ReloadableContents {
  isDestroyed(): boolean
  reload(): void
}

export interface ReloadPromptDeps {
  /** Shows the sheet (Electron's dialog.showMessageBox); resolves with the button pressed. */
  readonly show: (options: Electron.MessageBoxOptions) => Promise<{ response: number }>
  /** True once the app is quitting (index.ts's before-quit / will-quit). */
  readonly quitting: () => boolean
  readonly quit: () => void
}

/** The sheet's buttons, in order: Reload is the default, Quit the cancel. */
export const RELOAD_PROMPT_OPTIONS: Electron.MessageBoxOptions = {
  type: 'error',
  message: 'The window keeps crashing',
  detail: 'SuperCollider and your notes are safe. Reload the window, or quit the app.',
  buttons: ['Reload', 'Quit'],
  defaultId: 0,
  cancelId: 1,
}

/**
 * The window keeps crashing (recoverWhenRendererGone gave up): reload once more,
 * or quit. A quit that began while the sheet was open (Cmd+Q, SIGTERM) closes
 * the window, which dismisses the sheet: that answer is no one's, so it does
 * nothing — the quit already under way runs on (#33 review).
 */
export async function askToReload(
  contents: ReloadableContents,
  deps: ReloadPromptDeps,
): Promise<void> {
  const { response } = await deps.show({ ...RELOAD_PROMPT_OPTIONS })
  if (deps.quitting()) return
  if (response === 0 && !contents.isDestroyed()) contents.reload()
  else deps.quit()
}
