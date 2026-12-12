import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readLiveLockfile, readLockfile, writeLockfile } from './lockfile.js'

// The stale lockfile's owner is found dead; while that is decided, the restarted app
// renames its own lockfile into place.
const hooks = vi.hoisted(() => ({ onPidCheck: null as null | (() => Promise<void>) }))
vi.mock('../session.js', () => ({
  isPidAlive: (): boolean => {
    void hooks.onPidCheck?.()
    return false
  },
}))

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-lockfile-race-'))
})

afterEach(async () => {
  hooks.onPidCheck = null
  await rm(dir, { recursive: true, force: true })
})

const stale = {
  pid: 999_999_9,
  port: 47110,
  token: 'the-stale-token',
  startedAt: new Date().toISOString(),
  version: 1,
}

describe('readLiveLockfile against a restarting app', () => {
  it('leaves a fresh lockfile that landed after the stale one was read', async () => {
    await writeLockfile(dir, stale)
    const fresh = { ...stale, pid: process.pid, token: 'the-fresh-token' }
    // Awaiting the write inside the pid check is not possible (it is sync), so the write
    // finishes before readLiveLockfile's next await resumes.
    hooks.onPidCheck = () => writeLockfile(dir, fresh)
    expect(await readLiveLockfile(dir)).toBeNull()
    expect(await readLockfile(dir)).toEqual(fresh)
  })
})
