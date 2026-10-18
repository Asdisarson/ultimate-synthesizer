import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { holdFileLock, withFileLock } from './file-lock.js'

/** withFileLock on a real temp dir; "another process" is a lock file this test plants. */

/** Pass-through fs with one hook: run code just before a rename (reset after every test). */
const fsHooks = vi.hoisted(() => ({
  beforeRename: null as ((from: string, to: string) => Promise<void>) | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      await fsHooks.beforeRename?.(String(from), String(to))
      return actual.rename(from, to)
    },
  }
})

let dir: string
let lockPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-file-lock-'))
  lockPath = join(dir, 'data.json.lock')
})

afterEach(async () => {
  vi.useRealTimers()
  fsHooks.beforeRename = null
  await rm(dir, { recursive: true, force: true })
})

/** A pid no process has any more: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (typeof child.pid !== 'number') throw new Error('could not spawn a child')
  return child.pid
}

async function plant(holder: unknown, ageMs = 0): Promise<void> {
  await writeFile(lockPath, typeof holder === 'string' ? holder : JSON.stringify(holder))
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs)
    await utimes(lockPath, then, then)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('withFileLock', () => {
  it('holds the lock file (naming this process) while fn runs, and removes it after', async () => {
    const result = await withFileLock(lockPath, async () => {
      const holder = JSON.parse(await readFile(lockPath, 'utf8')) as { pid: number }
      expect(holder.pid).toBe(process.pid)
      return 42
    })
    expect(result).toBe(42)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('creates the directory the lock lives in', async () => {
    const nested = join(dir, 'not', 'yet', 'there.lock')
    await withFileLock(nested, async () => {
      expect(existsSync(nested)).toBe(true)
    })
  })

  it('releases when fn throws, and rethrows', async () => {
    await expect(
      withFileLock(lockPath, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('takes turns inside one process without polling (no timer runs)', async () => {
    vi.useFakeTimers()
    const order: string[] = []
    const first = withFileLock(lockPath, async () => {
      order.push('first in')
      await readFile(lockPath, 'utf8') // a real I/O turn while the lock is held
      order.push('first out')
    })
    const second = withFileLock(lockPath, async () => {
      order.push('second in')
    })
    await Promise.all([first, second])
    expect(order).toEqual(['first in', 'first out', 'second in'])
  })

  it('waits while another live process holds the lock, then takes it', async () => {
    await plant({ pid: process.pid, nonce: 'another-process' })
    let ran = false
    const locked = withFileLock(lockPath, async () => {
      ran = true
    })
    await sleep(120)
    expect(ran).toBe(false)
    await rm(lockPath)
    await locked
    expect(ran).toBe(true)
  })

  it('gives up after timeoutMs, naming the holder, and leaves its lock alone', async () => {
    await plant({ pid: process.pid, nonce: 'another-process' })
    await expect(withFileLock(lockPath, async () => {}, { timeoutMs: 150 })).rejects.toThrow(
      new RegExp(`held by pid ${process.pid}`),
    )
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      nonce: 'another-process',
    })
  })

  it('takes over a lock whose process is gone', async () => {
    await plant({ pid: deadPid(), nonce: 'crashed' })
    let ran = false
    await withFileLock(
      lockPath,
      async () => {
        ran = true
      },
      { timeoutMs: 1000 },
    )
    expect(ran).toBe(true)
    expect(await readdir(dir)).toEqual([])
  })

  it('takes over a lock older than staleMs even if its process lives', async () => {
    await plant({ pid: process.pid, nonce: 'hung' }, 60_000)
    let ran = false
    await withFileLock(
      lockPath,
      async () => {
        ran = true
      },
      { staleMs: 10_000, timeoutMs: 1000 },
    )
    expect(ran).toBe(true)
    expect(await readdir(dir)).toEqual([])
  })

  it('waits on an unreadable lock while it is young, and takes it over once it is old', async () => {
    await plant('')
    await expect(withFileLock(lockPath, async () => {}, { timeoutMs: 150 })).rejects.toThrow(/held/)
    await plant('', 60_000)
    let ran = false
    await withFileLock(
      lockPath,
      async () => {
        ran = true
      },
      { staleMs: 10_000, timeoutMs: 1000 },
    )
    expect(ran).toBe(true)
  })

  it('a takeover that moved a fresh lock (taken since it looked) puts that lock back', async () => {
    await plant({ pid: deadPid(), nonce: 'crashed' })
    // Between our look at the stale lock and our rename, another process took it over.
    fsHooks.beforeRename = async (from, to) => {
      if (from !== lockPath || !to.includes('.stale-')) return
      fsHooks.beforeRename = null
      await rm(lockPath)
      await plant({ pid: process.pid, nonce: 'fresh' })
    }
    let ran = false
    await expect(
      withFileLock(
        lockPath,
        async () => {
          ran = true
        },
        { timeoutMs: 200 },
      ),
    ).rejects.toThrow(/held by pid/)
    expect(ran).toBe(false)
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      nonce: 'fresh',
    })
    expect(await readdir(dir)).toEqual(['data.json.lock'])
  })

  it('never removes a lock it no longer owns', async () => {
    await withFileLock(lockPath, async () => {
      // Judged stale and taken over by someone else while fn ran.
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: 'took-over' }))
    })
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      nonce: 'took-over',
    })
  })
})

/** A live process that is not this one; killed after the test. */
function liveOtherPid(): number {
  const child: ChildProcess = spawn('sleep', ['30'], { stdio: 'ignore' })
  if (typeof child.pid !== 'number') throw new Error('could not spawn a child')
  others.push(child)
  return child.pid
}
const others: ChildProcess[] = []
afterEach(() => {
  for (const child of others.splice(0)) child.kill('SIGKILL')
})

describe('holdFileLock — a lock held for as long as its holder lives', () => {
  it('takes a free lock and keeps it until release; meanwhile anyone else is refused, told who holds it', async () => {
    const first = await holdFileLock(lockPath)
    if (!('held' in first)) throw new Error('a free lock was refused')
    // Even this process, under another nonce, is "anyone else": two sessions in one app.
    expect(await holdFileLock(lockPath)).toEqual({ heldBy: { pid: process.pid } })
    await first.held.release()
    expect(existsSync(lockPath)).toBe(false)
    const second = await holdFileLock(lockPath)
    expect('held' in second).toBe(true)
  })

  it('never ages out: a lock its live holder took an hour ago is still refused', async () => {
    const pid = liveOtherPid()
    await plant({ pid, nonce: 'long-session' }, 3_600_000)
    expect(await holdFileLock(lockPath)).toEqual({ heldBy: { pid } })
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({ pid, nonce: 'long-session' })
  })

  it('takes over a lock whose holder is gone (a crashed session)', async () => {
    await plant({ pid: deadPid(), nonce: 'crashed' })
    const result = await holdFileLock(lockPath)
    expect('held' in result).toBe(true)
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ pid: process.pid })
  })

  it('refuses a lock with no holder written yet while it is young, takes it over once it is old', async () => {
    await plant('')
    expect(await holdFileLock(lockPath)).toEqual({ heldBy: {} })
    await plant('', 60_000)
    expect('held' in (await holdFileLock(lockPath))).toBe(true)
  })

  it('release never removes a lock someone else holds now', async () => {
    const result = await holdFileLock(lockPath)
    if (!('held' in result)) throw new Error('a free lock was refused')
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: 'took-over' }))
    await result.held.release()
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      nonce: 'took-over',
    })
  })
})
