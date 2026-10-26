import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScDeviceError, ScSession, TEST_AUDIO_DEVICE_ENV } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'
import { fail } from './tool-result.js'

/**
 * Headless SC and the audio output (65.6): the system default, never a pin.
 * Test runs only (65.7): the smokes set USYN_TEST_AUDIO_DEVICE in a hermetic
 * run (USYN_APP_SUPPORT_DIR), and then it boots on that (BlackHole 16ch).
 */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-device-'))
  manager = new HeadlessManager(mcpPathsUnder(dir))
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await manager.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

describe('headless SC on the system default output (#65, 65.6)', () => {
  it('boots with outputDevice null (explicit: the system default) when USYN_TEST_AUDIO_DEVICE is unset', async () => {
    vi.stubEnv(TEST_AUDIO_DEVICE_ENV, '')
    const error = new ScDeviceError(null, 'startFailed', 'scsynth could not start it, 3 times')
    const create = vi.spyOn(ScSession, 'create').mockRejectedValue(error)

    await expect(manager.boot()).rejects.toBe(error)

    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({ outputDevice: null })
  })

  it('ignores USYN_TEST_AUDIO_DEVICE outside a hermetic run: no USYN_APP_SUPPORT_DIR, the system default (#65 ship)', async () => {
    vi.stubEnv('USYN_APP_SUPPORT_DIR', '')
    vi.stubEnv(TEST_AUDIO_DEVICE_ENV, 'BlackHole 16ch')
    const error = new ScDeviceError(null, 'startFailed', 'scsynth could not start it, 3 times')
    const create = vi.spyOn(ScSession, 'create').mockRejectedValue(error)

    await expect(manager.boot()).rejects.toBe(error)

    expect(create.mock.calls[0]?.[0]).toMatchObject({ outputDevice: null })
  })

  it('boots on USYN_TEST_AUDIO_DEVICE when a hermetic test run sets it (65.7: the smokes, BlackHole 16ch)', async () => {
    vi.stubEnv('USYN_APP_SUPPORT_DIR', dir)
    vi.stubEnv(TEST_AUDIO_DEVICE_ENV, 'BlackHole 16ch')
    const error = new ScDeviceError('BlackHole 16ch', 'missing', 'no such output')
    const create = vi.spyOn(ScSession, 'create').mockRejectedValue(error)

    await expect(manager.boot()).rejects.toBe(error)

    expect(create.mock.calls[0]?.[0]).toMatchObject({ outputDevice: 'BlackHole 16ch' })
  })

  it('an ScDeviceError comes back as a clear MCP error naming the device and the reason', () => {
    const result = fail(new ScDeviceError(null, 'startFailed', 'scsynth could not start it'))

    expect(result.isError).toBe(true)
    const payload = JSON.parse(result.content[0]?.text ?? '{}')
    expect(payload).toEqual({
      error: 'the system default audio output: scsynth could not start it',
      audioDevice: { device: null, reason: 'startFailed' },
    })
  })

  it('any other error keeps the plain shape', () => {
    expect(JSON.parse(fail(new Error('boom')).content[0]?.text ?? '{}')).toEqual({ error: 'boom' })
  })
})
