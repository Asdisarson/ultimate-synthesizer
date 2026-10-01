import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveAppEnv } from './app-paths.js'

const userSupport = join(homedir(), 'Library', 'Application Support', 'ultimate-synthesizer')

describe('resolveAppEnv', () => {
  it("uses the user's real support dirs and leaves userData alone when unset", () => {
    expect(resolveAppEnv({})).toEqual({
      supportDir: userSupport,
      runDir: join(userSupport, 'run'),
      recordingsDir: join(userSupport, 'recordings'),
      userDataDir: null,
      autoBoot: true,
    })
  })

  it('roots every dir, including Electron userData, under USYN_APP_SUPPORT_DIR', () => {
    expect(resolveAppEnv({ USYN_APP_SUPPORT_DIR: '/tmp/usyn-smoke' })).toEqual({
      supportDir: '/tmp/usyn-smoke',
      runDir: '/tmp/usyn-smoke/run',
      recordingsDir: '/tmp/usyn-smoke/recordings',
      userDataDir: '/tmp/usyn-smoke/electron',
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
