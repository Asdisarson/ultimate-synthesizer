import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLiveLockfile, readLockfile, removeLockfile, writeLockfile } from './lockfile.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-lockfile-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const valid = {
  pid: process.pid,
  port: 47110,
  token: 'a-very-secret-token',
  startedAt: new Date().toISOString(),
  version: 1,
}

describe('lockfile', () => {
  it('round-trips a valid lockfile', async () => {
    await writeLockfile(dir, valid)
    expect(await readLockfile(dir)).toEqual(valid)
  })

  it('returns null when absent', async () => {
    expect(await readLockfile(dir)).toBeNull()
  })

  it('returns null for malformed content', async () => {
    await writeLockfile(dir, valid)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'control.json'), 'not json at all')
    expect(await readLockfile(dir)).toBeNull()
  })

  it('rejects schema violations (missing token)', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'control.json'), JSON.stringify({ ...valid, token: undefined }))
    expect(await readLockfile(dir)).toBeNull()
  })

  it('readLiveLockfile passes through when the pid is alive', async () => {
    await writeLockfile(dir, valid)
    expect(await readLiveLockfile(dir)).toEqual(valid)
  })

  it('readLiveLockfile deletes stale files from dead pids', async () => {
    await writeLockfile(dir, { ...valid, pid: 999_999_9 })
    expect(await readLiveLockfile(dir)).toBeNull()
    expect(await readLockfile(dir)).toBeNull()
  })

  it('removeLockfile is idempotent', async () => {
    await removeLockfile(dir)
    await writeLockfile(dir, valid)
    await removeLockfile(dir)
    expect(await readLockfile(dir)).toBeNull()
  })
})
