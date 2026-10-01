import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { claimInstance, resolveAppEnv } from './app-paths.js'

const userSupport = join(homedir(), 'Library', 'Application Support', 'ultimate-synthesizer')

describe('resolveAppEnv', () => {
  it("uses the user's real support dirs, userData and well-known control port when unset", () => {
    expect(resolveAppEnv({})).toEqual({
      supportDir: userSupport,
      runDir: join(userSupport, 'run'),
      recordingsDir: join(userSupport, 'recordings'),
      userDataDir: null,
      controlPort: 47110,
      autoBoot: true,
    })
  })

  it('roots every dir under USYN_APP_SUPPORT_DIR and leaves the control port 47110 to the user', () => {
    expect(resolveAppEnv({ USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' })).toEqual({
      supportDir: '/tmp/usyn-smoke',
      runDir: '/tmp/usyn-smoke/run',
      recordingsDir: '/tmp/usyn-smoke/recordings',
      userDataDir: '/tmp/usyn-smoke/electron',
      controlPort: 0,
      autoBoot: true,
    })
  })

  it('makes a relative USYN_APP_SUPPORT_DIR absolute (app.setPath throws on relative paths)', () => {
    const env = resolveAppEnv({ USYN_APP_SUPPORT_DIR: '.run/hermetic' })
    expect(env.supportDir).toBe(resolve(process.cwd(), '.run/hermetic'))
    expect(env.userDataDir).toBe(resolve(process.cwd(), '.run/hermetic/electron'))
  })

  it('treats an empty USYN_APP_SUPPORT_DIR as unset', () => {
    expect(resolveAppEnv({ USYN_APP_SUPPORT_DIR: '' }).userDataDir).toBeNull()
  })

  it.each([
    ['1', false],
    ['true', false],
    ['0', true],
    ['false', true],
    ['', true],
  ])('USYN_NO_AUTOBOOT=%j → autoBoot %s', (value, autoBoot) => {
    expect(resolveAppEnv({ USYN_NO_AUTOBOOT: value }).autoBoot).toBe(autoBoot)
  })
})

/** Records the order Electron's app is touched in; the lock is granted or not as told. */
function fakeApp(lockGranted: boolean) {
  const calls: string[] = []
  return {
    calls,
    setPath: (name: string, path: string) => {
      calls.push(`setPath ${name} ${path}`)
    },
    requestSingleInstanceLock: () => {
      calls.push('requestSingleInstanceLock')
      return lockGranted
    },
  }
}

describe('claimInstance', () => {
  it('moves userData into the hermetic dir BEFORE taking the lock (the lock lives in userData)', () => {
    const app = fakeApp(true)
    const env = resolveAppEnv({ USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' })
    expect(claimInstance(app, env)).toBe(true)
    expect(app.calls).toEqual([
      'setPath userData /tmp/usyn-smoke/electron',
      'requestSingleInstanceLock',
    ])
  })

  it("leaves userData alone for the user's own instance and reports a lost lock", () => {
    const app = fakeApp(false)
    expect(claimInstance(app, resolveAppEnv({}))).toBe(false)
    expect(app.calls).toEqual(['requestSingleInstanceLock'])
  })
})
