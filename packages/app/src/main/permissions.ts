/**
 * The app's web permissions (#29, D13): the window's own page gets Web MIDI
 * without SysEx (`midi`), and nothing else ever — not `midiSysex` (SysEx can
 * rewrite a device's firmware or patches), not the camera, notifications or
 * anything a page could otherwise ask for. Electron grants every permission
 * when no handler is set, so both handlers are installed: Chromium checks a
 * permission (the check handler) before it requests one (the request handler).
 */

/** The slice of Electron's Session the handlers go on (tests pass a fake). */
export interface PermissionSession {
  setPermissionRequestHandler(
    handler:
      | ((
          webContents: unknown,
          permission: string,
          callback: (granted: boolean) => void,
          details: { readonly requestingUrl?: string; readonly isMainFrame?: boolean },
        ) => void)
      | null,
  ): void
  setPermissionCheckHandler(
    handler:
      | ((
          webContents: unknown,
          permission: string,
          requestingOrigin: string,
          details: { readonly requestingUrl?: string; readonly isMainFrame?: boolean },
        ) => boolean)
      | null,
  ): void
}

/**
 * The Chromium command-line switch Web MIDI needs (`app.commandLine.appendSwitch`,
 * before ready). Chromium's `BlockMidiByDefault` (on in Electron 44) sends EVERY
 * `requestMIDIAccess` — `{ sysex: false }` too — to the request handler as
 * `midiSysex`, so MIDI could only be granted together with SysEx (verified in
 * the app: denied, `{ sysex: false }` is refused; granted, `{ sysex: true }`
 * gets `sysexEnabled`). With the feature off, plain MIDI asks for `midi` and
 * SysEx for `midiSysex`, which the handlers below tell apart (app smoke).
 */
export const MIDI_WITHOUT_SYSEX_SWITCH = ['disable-features', 'BlockMidiByDefault'] as const

/** Pure: `midi` for the app's own page, and nothing else for anyone. */
export function decidePermission(permission: string, isAppWebContents: boolean): boolean {
  return isAppWebContents && permission === 'midi'
}

/**
 * Whether `url` is the app's page (`appPageUrl`, what main loaded): the same
 * file for a built app (another file — one dropped on the window, say — is
 * not), the same origin for the dev server (which serves modules beside it).
 */
export function isAppPageUrl(url: string, appPageUrl: string): boolean {
  let page: URL
  let app: URL
  try {
    page = new URL(url)
    app = new URL(appPageUrl)
  } catch {
    return false
  }
  if (app.protocol === 'file:') {
    return page.protocol === 'file:' && page.host === app.host && page.pathname === app.pathname
  }
  return page.origin === app.origin
}

export interface PermissionPolicy {
  /** Whether a web contents is the app's own window (not a later one, not a webview). */
  isAppContents(contents: unknown): boolean
  /** The page main loads into the window (a file URL, or the dev server's). */
  readonly appPageUrl: string
}

/**
 * Install the request and check handlers on `session`. A permission is the
 * app's only from its window's main frame, on its own page; a check with no
 * web contents or no requesting URL (a cross-origin sub frame) is denied.
 */
export function installPermissionHandlers(
  session: PermissionSession,
  policy: PermissionPolicy,
): void {
  const fromApp = (
    contents: unknown,
    details: { readonly requestingUrl?: string; readonly isMainFrame?: boolean },
  ): boolean =>
    contents !== null &&
    contents !== undefined &&
    policy.isAppContents(contents) &&
    details.isMainFrame === true &&
    typeof details.requestingUrl === 'string' &&
    isAppPageUrl(details.requestingUrl, policy.appPageUrl)

  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(decidePermission(permission, fromApp(contents, details)))
  })
  session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    decidePermission(permission, fromApp(contents, details)),
  )
}
