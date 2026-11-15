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
      audioDir: join(userSupport, 'audio'),
      userDataDir: null,
      controlPort: 47110,
      autoBoot: true,
      storeDebounceMs: null,
      audioOutputsFile: null,
      testAudioDevice: null,
      testSurfaceAddress: null,
      watchCable: true,
    })
  })

  it('roots every dir under USYN_APP_SUPPORT_DIR and leaves the control port 47110 to the user', () => {
    expect(resolveAppEnv({ USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' })).toEqual({
      supportDir: '/tmp/usyn-smoke',
      runDir: '/tmp/usyn-smoke/run',
      audioDir: '/tmp/usyn-smoke/audio',
      userDataDir: '/tmp/usyn-smoke/electron',
      controlPort: 0,
      autoBoot: true,
      storeDebounceMs: null,
      audioOutputsFile: null,
      testAudioDevice: null,
      testSurfaceAddress: null,
      watchCable: true,
    })
  })

  it('takes USYN_STORE_DEBOUNCE_MS in a hermetic instance only, and only a sane whole number of ms (#41)', () => {
    const hermetic = { USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' }
    expect(resolveAppEnv({ ...hermetic, USYN_STORE_DEBOUNCE_MS: '60000' }).storeDebounceMs).toBe(
      60_000,
    )
    expect(resolveAppEnv({ USYN_STORE_DEBOUNCE_MS: '60000' }).storeDebounceMs).toBeNull()
    for (const bad of ['', '0', '-5', '1.5', '60s', '600001']) {
      expect(
        resolveAppEnv({ ...hermetic, USYN_STORE_DEBOUNCE_MS: bad }).storeDebounceMs,
        bad,
      ).toBeNull()
    }
  })

  it('takes USYN_FAKE_AUDIO_OUTPUTS in a hermetic instance only, as an absolute path (#65 smoke seam)', () => {
    const hermetic = { USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' }
    expect(
      resolveAppEnv({ ...hermetic, USYN_FAKE_AUDIO_OUTPUTS: '/tmp/outputs.json' }).audioOutputsFile,
    ).toBe('/tmp/outputs.json')
    expect(
      resolveAppEnv({ ...hermetic, USYN_FAKE_AUDIO_OUTPUTS: 'rel/outputs.json' }).audioOutputsFile,
    ).toBe(resolve(process.cwd(), 'rel/outputs.json'))
    expect(resolveAppEnv({ ...hermetic, USYN_FAKE_AUDIO_OUTPUTS: '' }).audioOutputsFile).toBeNull()
    // The user's own instance always lists the real outputs.
    expect(
      resolveAppEnv({ USYN_FAKE_AUDIO_OUTPUTS: '/tmp/outputs.json' }).audioOutputsFile,
    ).toBeNull()
  })

  it('takes USYN_TEST_AUDIO_DEVICE in a hermetic instance only (#65, 65.7: smokes boot on BlackHole 16ch)', () => {
    const hermetic = { USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' }
    expect(
      resolveAppEnv({ ...hermetic, USYN_TEST_AUDIO_DEVICE: 'BlackHole 16ch' }).testAudioDevice,
    ).toBe('BlackHole 16ch')
    expect(resolveAppEnv({ ...hermetic, USYN_TEST_AUDIO_DEVICE: '' }).testAudioDevice).toBeNull()
    // The user's own instance never boots on it.
    expect(resolveAppEnv({ USYN_TEST_AUDIO_DEVICE: 'BlackHole 16ch' }).testAudioDevice).toBeNull()
  })

  it('takes a test surface address in a hermetic instance only, and only loopback', () => {
    const hermetic = { USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' }
    const surface = (env: NodeJS.ProcessEnv) => resolveAppEnv(env).testSurfaceAddress
    expect(surface({ ...hermetic, USYN_TEST_SURFACE_ADDRESS: '127.0.0.1' })).toBe('127.0.0.1')
    expect(surface({ ...hermetic, USYN_TEST_SURFACE_ADDRESS: '0.0.0.0' })).toBeNull()
    expect(surface({ ...hermetic, USYN_TEST_SURFACE_ADDRESS: '192.168.1.5' })).toBeNull()
    expect(surface({ USYN_TEST_SURFACE_ADDRESS: '127.0.0.1' })).toBeNull()
  })

  it('watches the cable unless a hermetic instance is told there is none', () => {
    const hermetic = { USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' }
    const watches = (env: NodeJS.ProcessEnv) => resolveAppEnv(env).watchCable
    expect(watches({})).toBe(true)
    expect(watches(hermetic)).toBe(true)
    expect(watches({ ...hermetic, USYN_TEST_SURFACE_ADDRESS: 'none' })).toBe(false)
    expect(watches({ ...hermetic, USYN_TEST_SURFACE_ADDRESS: '127.0.0.1' })).toBe(true)
    // Outside a hermetic instance the variable does nothing: the user's app always watches.
    expect(watches({ USYN_TEST_SURFACE_ADDRESS: 'none' })).toBe(true)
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
