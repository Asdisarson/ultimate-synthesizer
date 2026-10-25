import { describe, expect, it, vi } from 'vitest'
import {
  decidePermission,
  installPermissionHandlers,
  isAppPageUrl,
  type PermissionSession,
} from './permissions.js'

const APP_FILE = 'file:///Applications/usyn.app/Contents/Resources/app/out/renderer/index.html'
const DEV = 'http://localhost:5173/'

describe('decidePermission', () => {
  it.each([
    // [permission, from the app's own page, granted]
    ['midi', true, true],
    ['midi', false, false],
    // SysEx can rewrite a device's firmware/patches: never, not even for the app (D13).
    ['midiSysex', true, false],
    ['midiSysex', false, false],
    ['media', true, false],
    ['notifications', true, false],
    ['geolocation', true, false],
    ['clipboard-read', true, false],
    ['clipboard-sanitized-write', true, false],
    ['fullscreen', true, false],
    ['openExternal', true, false],
    ['pointerLock', true, false],
    ['keyboardLock', true, false],
    ['hid', true, false],
    ['serial', true, false],
    ['usb', true, false],
    ['fileSystem', true, false],
    ['unknown', true, false],
    ['', true, false],
  ])('%s from the app page = %s → %s', (permission, fromApp, granted) => {
    expect(decidePermission(permission, fromApp)).toBe(granted)
  })
})

describe('isAppPageUrl', () => {
  it.each([
    [APP_FILE, APP_FILE, true],
    [`${APP_FILE}#panel`, APP_FILE, true],
    [`${APP_FILE}?x=1`, APP_FILE, true],
    // Another file — a dropped file Chromium opened, /etc/hosts — is not the app.
    ['file:///etc/hosts', APP_FILE, false],
    [
      'file:///Applications/usyn.app/Contents/Resources/app/out/renderer/other.html',
      APP_FILE,
      false,
    ],
    ['https://example.com/', APP_FILE, false],
    // The dev server: its origin, any path (Vite serves modules beside the page).
    ['http://localhost:5173/', DEV, true],
    ['http://localhost:5173/src/main.tsx', DEV, true],
    ['http://localhost:5174/', DEV, false],
    ['http://127.0.0.1:5173/', DEV, false],
    ['https://localhost:5173/', DEV, false],
    ['', APP_FILE, false],
    ['not a url', APP_FILE, false],
    [APP_FILE, 'not a url', false],
  ])('%s against %s → %s', (url, appPage, expected) => {
    expect(isAppPageUrl(url, appPage)).toBe(expected)
  })
})

/** A session that records the two handlers it is given. */
function fakeSession() {
  const session = {
    request: null as Parameters<PermissionSession['setPermissionRequestHandler']>[0],
    check: null as Parameters<PermissionSession['setPermissionCheckHandler']>[0],
    setPermissionRequestHandler: vi.fn((handler) => {
      session.request = handler
    }),
    setPermissionCheckHandler: vi.fn((handler) => {
      session.check = handler
    }),
  }
  return session
}

describe('installPermissionHandlers', () => {
  const appContents = { id: 1 }
  const otherContents = { id: 2 }
  const setup = () => {
    const session = fakeSession()
    installPermissionHandlers(session as unknown as PermissionSession, {
      isAppContents: (contents) => contents === appContents,
      appPageUrl: APP_FILE,
    })
    return session
  }

  /** What the request handler answers, through its callback. */
  function request(
    session: ReturnType<typeof fakeSession>,
    contents: unknown,
    permission: string,
    details: { requestingUrl: string; isMainFrame: boolean },
  ): boolean | undefined {
    let granted: boolean | undefined
    session.request?.(
      contents as never,
      permission as never,
      (ok) => {
        granted = ok
      },
      details as never,
    )
    return granted
  }

  function check(
    session: ReturnType<typeof fakeSession>,
    contents: unknown,
    permission: string,
    details: { requestingUrl?: string; isMainFrame: boolean },
  ): boolean | undefined {
    return session.check?.(contents as never, permission as never, 'file:///', details as never)
  }

  const fromApp = { requestingUrl: APP_FILE, isMainFrame: true }

  it('installs both a request and a check handler (Chromium checks before it requests)', () => {
    const session = setup()
    expect(session.setPermissionRequestHandler).toHaveBeenCalledOnce()
    expect(session.setPermissionCheckHandler).toHaveBeenCalledOnce()
  })

  it('grants midi to the app window’s own page — on request and on check', () => {
    const session = setup()
    expect(request(session, appContents, 'midi', fromApp)).toBe(true)
    expect(check(session, appContents, 'midi', fromApp)).toBe(true)
  })

  it('denies midiSysex to the app page — on request and on check', () => {
    const session = setup()
    expect(request(session, appContents, 'midiSysex', fromApp)).toBe(false)
    expect(check(session, appContents, 'midiSysex', fromApp)).toBe(false)
  })

  it('denies every other permission to the app page', () => {
    const session = setup()
    for (const permission of ['media', 'notifications', 'geolocation', 'openExternal']) {
      expect(request(session, appContents, permission, fromApp)).toBe(false)
      expect(check(session, appContents, permission, fromApp)).toBe(false)
    }
  })

  it('denies midi to any other web contents, a sub frame, or another page', () => {
    const session = setup()
    expect(request(session, otherContents, 'midi', fromApp)).toBe(false)
    expect(check(session, otherContents, 'midi', fromApp)).toBe(false)
    const subFrame = { requestingUrl: APP_FILE, isMainFrame: false }
    expect(request(session, appContents, 'midi', subFrame)).toBe(false)
    expect(check(session, appContents, 'midi', subFrame)).toBe(false)
    const elsewhere = { requestingUrl: 'https://example.com/', isMainFrame: true }
    expect(request(session, appContents, 'midi', elsewhere)).toBe(false)
    expect(check(session, appContents, 'midi', elsewhere)).toBe(false)
  })

  it('denies a check with no web contents or no requesting URL', () => {
    const session = setup()
    expect(check(session, null, 'midi', fromApp)).toBe(false)
    expect(check(session, appContents, 'midi', { isMainFrame: true })).toBe(false)
  })
})
