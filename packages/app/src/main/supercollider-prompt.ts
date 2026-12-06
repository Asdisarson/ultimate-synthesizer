/**
 * The app needs SuperCollider installed (README, Standalone app): it carries
 * none of its own. Someone who double-clicks the app on a Mac without it would
 * otherwise see only a failed boot in the post log.
 */

export interface SuperColliderPromptDeps {
  /** sc-core's `findSclang`: the path, or a throw when no sclang is installed. */
  readonly find: () => string
  /** Shows the sheet (Electron's dialog.showMessageBox); resolves with the button pressed. */
  readonly show: (options: Electron.MessageBoxOptions) => Promise<{ response: number }>
  /** Opens a page in the user's browser (Electron's shell.openExternal). */
  readonly open: (url: string) => Promise<void>
}

/** A constant: nothing a page or a file says ever reaches `open`. */
export const SUPERCOLLIDER_DOWNLOAD_URL = 'https://supercollider.github.io/downloads'

/** The sheet's buttons, in order: the download page is the default, Not now the cancel. */
export const MISSING_SUPERCOLLIDER_OPTIONS: Electron.MessageBoxOptions = {
  type: 'warning',
  message: 'SuperCollider is not installed',
  detail:
    'This app makes its sound with SuperCollider, which is free. Install it in Applications, then open this app again.',
  buttons: ['Get SuperCollider', 'Not now'],
  defaultId: 0,
  cancelId: 1,
}

/**
 * True when SuperCollider is missing, once the user has answered the sheet:
 * "Get SuperCollider" opens its download page. Asks nothing when it is installed.
 */
export async function askToInstallSuperCollider(deps: SuperColliderPromptDeps): Promise<boolean> {
  try {
    deps.find()
    return false
  } catch {
    const { response } = await deps.show({ ...MISSING_SUPERCOLLIDER_OPTIONS })
    if (response === 0) await deps.open(SUPERCOLLIDER_DOWNLOAD_URL)
    return true
  }
}
