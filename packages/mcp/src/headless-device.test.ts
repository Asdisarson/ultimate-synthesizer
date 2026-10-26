import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScDeviceError, ScSession } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessManager } from './headless.js'
import { mcpPathsUnder } from './paths.js'
import { fail } from './tool-result.js'

/** Headless SC and the audio output (65.6): always the system default, never a pin or the env. */
let dir: string
let manager: HeadlessManager

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mcp-headless-device-'))
  manager = new HeadlessManager(mcpPathsUnder(dir))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await manager.dispose().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

describe('headless SC on the system default output (#65, 65.6)', () => {
  it('boots with outputDevice null (explicit: USYN_TEST_AUDIO_DEVICE never applies)', async () => {
    const error = new ScDeviceError(null, 'startFailed', 'scsynth could not start it, 3 times')
    const create = vi.spyOn(ScSession, 'create').mockRejectedValue(error)

    await expect(manager.boot()).rejects.toBe(error)

    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({ outputDevice: null })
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
