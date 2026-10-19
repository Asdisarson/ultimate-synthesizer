import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { withFileLock } from './file-lock.js'
import {
  DebouncedJsonWriter,
  type JsonLoadOutcome,
  mergeJsonFile,
  openJsonFile,
  readJsonFile,
  writeJsonFileAtomic,
} from './json-file.js'

/**
 * Pass-through fs, with hooks for what a real disk does rarely and can't be
 * staged reliably (EIO on read, a failed rename) and a log of the calls that
 * make a write durable. Hooks are reset after every test.
 */
const fsHooks = vi.hoisted(() => ({
  /** Throw from here to fail a readFile of that path. */
  beforeReadFile: null as ((path: string) => void) | null,
  /** Throw (or reject) from here to fail that rename; return a promise to hold it. */
  beforeRename: null as ((from: string, to: string) => void | Promise<void>) | null,
  /** When an array: FileHandle.sync and rename calls, in order. */
  log: null as string[] | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (async (path: string, ...rest: unknown[]) => {
      fsHooks.beforeReadFile?.(String(path))
      return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest)
    }) as typeof actual.readFile,
    rename: async (from: string, to: string) => {
      await fsHooks.beforeRename?.(String(from), String(to))
      fsHooks.log?.push(`rename ${from} -> ${to}`)
      return actual.rename(from, to)
    },
    open: (async (path: string, ...rest: unknown[]) => {
      const handle = await (actual.open as (...args: unknown[]) => Promise<FileHandleLike>)(
        path,
        ...rest,
      )
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        fsHooks.log?.push(`sync ${path}`)
        return sync()
      }
      return handle
    }) as typeof actual.open,
  }
})

interface FileHandleLike {
  sync(): Promise<void>
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-json-file-'))
})

afterEach(async () => {
  vi.useRealTimers()
  fsHooks.beforeReadFile = null
  fsHooks.beforeRename = null
  fsHooks.log = null
  await rm(dir, { recursive: true, force: true })
})

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: staged by the test`), { code })
}

const schema = z.object({ count: z.number().int(), label: z.string().default('none') })
const defaults = () => ({ count: 0, label: 'default' })

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'))
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Watches a promise settle without leaving its rejection unhandled. */
function track(promise: Promise<unknown>): {
  readonly state: 'pending' | 'resolved' | 'rejected'
  readonly error: unknown
  readonly settled: Promise<void>
} {
  const tracked = {
    state: 'pending' as 'pending' | 'resolved' | 'rejected',
    error: undefined as unknown,
    settled: Promise.resolve(),
  }
  tracked.settled = promise.then(
    () => {
      tracked.state = 'resolved'
    },
    (err: unknown) => {
      tracked.state = 'rejected'
      tracked.error = err
    },
  )
  return tracked
}

/** Lets I/O callbacks and every queued microtask run. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Waits real time (call it on real timers) — long enough for a write already
 * started to run all its I/O (mkdir, open, write, sync, close, rename) and land.
 * One turn is not: a disk check that soon runs before such a write's rename.
 */
function realWait(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Records every rename onto `path` from here on — each one replaces the file there. */
function recordRenamesOnto(path: string): readonly string[] {
  const renames: string[] = []
  fsHooks.beforeRename = (from, to) => {
    if (to === path) renames.push(`${from} -> ${to}`)
  }
  return renames
}

describe('readJsonFile', () => {
  it('returns the defaults, and creates nothing, when the file does not exist', async () => {
    const path = join(dir, 'settings.json')

    const result = await readJsonFile(path, schema, defaults)

    expect(result).toEqual({
      value: { count: 0, label: 'default' },
      outcome: { status: 'missing' },
    })
    expect(await readdir(dir)).toEqual([])
  })

  it('returns the schema-parsed value of a valid file', async () => {
    const path = join(dir, 'settings.json')
    await writeFile(path, '{"count": 3}')

    const result = await readJsonFile(path, schema, defaults)

    expect(result).toEqual({ value: { count: 3, label: 'none' }, outcome: { status: 'loaded' } })
  })

  it('quarantines a corrupt file to .corrupt-<ts> and returns the defaults', async () => {
    const path = join(dir, 'settings.json')
    await writeFile(path, '{"count": 3,')

    const result = await readJsonFile(path, schema, defaults)

    expect(result.value).toEqual({ count: 0, label: 'default' })
    expect(result.outcome).toMatchObject({ status: 'quarantined', reason: 'corrupt' })
    const movedTo = result.outcome.status === 'quarantined' ? result.outcome.movedTo : null
    expect(movedTo).toMatch(/[/\\]settings\.json\.corrupt-\d{4}-\d\d-\d\dT[\d-]+Z$/)
    expect(await readFile(movedTo as string, 'utf8')).toBe('{"count": 3,')
    expect(existsSync(path)).toBe(false)
  })

  it('quarantines a file that is JSON but fails the schema', async () => {
    const path = join(dir, 'settings.json')
    await writeFile(path, '{"count": "three"}')

    const result = await readJsonFile(path, schema, defaults)

    expect(result.value).toEqual({ count: 0, label: 'default' })
    expect(result.outcome).toMatchObject({ status: 'quarantined', reason: 'invalid' })
    expect(await readdir(dir)).toEqual([expect.stringMatching(/^settings\.json\.corrupt-/)])
  })

  it('reports an unreadable path without moving it', async () => {
    const path = join(dir, 'settings.json')
    await mkdir(path)

    const result = await readJsonFile(path, schema, defaults)

    expect(result.value).toEqual({ count: 0, label: 'default' })
    expect(result.outcome.status).toBe('unreadable')
    expect(await readdir(dir)).toEqual(['settings.json'])
  })
})

describe('writeJsonFileAtomic', () => {
  it('writes the value as JSON, creating missing parent dirs', async () => {
    const path = join(dir, 'a', 'b', 'state.json')

    await writeJsonFileAtomic(path, { count: 7 })

    expect(await readJson(path)).toEqual({ count: 7 })
  })

  it('replaces the file by rename instead of rewriting it in place', async () => {
    const path = join(dir, 'state.json')
    await writeJsonFileAtomic(path, { count: 1 })
    const before = await stat(path)

    await writeJsonFileAtomic(path, { count: 2 })

    expect((await stat(path)).ino).not.toBe(before.ino)
    expect(await readJson(path)).toEqual({ count: 2 })
    expect(await readdir(dir)).toEqual(['state.json'])
  })

  it('syncs the temp file to disk before renaming it over the target', async () => {
    const path = join(dir, 'state.json')
    fsHooks.log = []

    await writeJsonFileAtomic(path, { count: 1 })

    // Without the sync, a crash after the rename can leave the target empty or torn.
    const [synced, renamed, ...rest] = fsHooks.log
    const tmp = synced?.replace(/^sync /, '') ?? ''
    expect(synced).toMatch(/^sync .*state\.json\.\d+-[0-9a-f]{8}\.tmp$/)
    expect(renamed).toBe(`rename ${tmp} -> ${path}`)
    expect(rest).toEqual([])
  })

  it('removes its temp file when the final rename fails', async () => {
    const path = join(dir, 'state.json')
    await mkdir(path) // a directory where the file should go — rename fails
    await writeFile(join(path, 'keep'), 'x')

    await expect(writeJsonFileAtomic(path, { count: 1 })).rejects.toThrow()

    expect(await readdir(dir)).toEqual(['state.json'])
  })
})

describe('openJsonFile', () => {
  it('loads the value and hands back a writer that saves to the same file', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, '{"count": 3}')

    const { value, outcome, writer } = await openJsonFile(path, schema, defaults, {
      debounceMs: 60_000,
    })
    writer.save({ ...value, count: 4 })
    await writer.flush()

    expect(outcome).toEqual({ status: 'loaded' })
    expect(writer.readOnly).toBe(false)
    expect(await readJson(path)).toEqual({ count: 4, label: 'none' })
  })

  it.each([
    ['missing', async () => {}],
    ['quarantined', (path: string) => writeFile(path, '{"count": 3,')],
  ])('saves over a %s file — nothing unread is left at the path', async (_label, stage) => {
    const path = join(dir, 'state.json')
    await stage(path)

    const { writer } = await openJsonFile(path, schema, defaults, { debounceMs: 60_000 })
    writer.save({ count: 1 })
    await writer.flush()

    expect(await readJson(path)).toEqual({ count: 1 })
  })

  // Both read-only tests run the debounce window out on fake timers (the
  // timer-driven save is the path every knob move takes), then switch to real
  // timers and wait (realWait) before looking at the disk: a write a timer
  // started does its I/O in the threadpool, and would rename over the user's
  // file only after that. The disk is checked first, so a writer that writes
  // anyway fails there; `pending` then pins that the value is held, not handed
  // to a write. After flush rejects, a second real wait outlasts the debounce
  // window again, so a write that flush arms is caught too.
  it('never replaces a file it could not read: saves are held and flush rejects', async () => {
    const path = join(dir, 'state.json')
    const users = '{"count": 42, "label": "the user\'s"}'
    await writeFile(path, users)
    fsHooks.beforeReadFile = (read) => {
      if (read === path) throw errnoError('EIO') // a transient read error at load
    }
    const onError = vi.fn()

    const { value, outcome, writer } = await openJsonFile(path, schema, defaults, {
      debounceMs: 10,
      onError,
    })
    expect(outcome.status).toBe('unreadable')
    expect(value).toEqual({ count: 0, label: 'default' })
    expect(writer.readOnly).toBe(true)

    fsHooks.beforeReadFile = null
    const renames = recordRenamesOnto(path)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    writer.save({ count: 1 })
    writer.save({ count: 2 })
    vi.advanceTimersByTime(10 + 1) // past the debounce window
    vi.useRealTimers()
    await realWait() // a write the timer started would land in this time

    expect(renames).toEqual([])
    expect(await readdir(dir)).toEqual(['state.json'])
    expect(await readFile(path, 'utf8')).toBe(users)
    expect(writer.pending).toBe(true) // still held, never handed to a write

    await expect(writer.flush()).rejects.toThrow(/not saved.*could not be read/)
    await realWait() // past the debounce window again, in real time

    expect(renames).toEqual([])
    expect(await readdir(dir)).toEqual(['state.json'])
    expect(await readFile(path, 'utf8')).toBe(users)
    expect(writer.pending).toBe(true)
    // Reported once, not on every knob move.
    expect(onError).toHaveBeenCalledOnce()
  })

  it('never replaces a bad file it could not set aside', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, '{"count": 3,')
    fsHooks.beforeRename = (from) => {
      if (from === path) throw errnoError('EACCES') // the quarantine rename
    }

    const { outcome, writer } = await openJsonFile(path, schema, defaults, {
      debounceMs: 10,
      onError: () => {},
    })
    expect(outcome).toMatchObject({ status: 'quarantined', reason: 'corrupt', movedTo: null })
    expect(writer.readOnly).toBe(true)

    const renames = recordRenamesOnto(path)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    writer.save({ count: 1 })
    vi.advanceTimersByTime(10 + 1) // past the debounce window
    vi.useRealTimers()
    await realWait() // a write the timer started would land in this time

    expect(renames).toEqual([])
    expect(await readdir(dir)).toEqual(['state.json'])
    expect(await readFile(path, 'utf8')).toBe('{"count": 3,')
    expect(writer.pending).toBe(true)

    await expect(writer.flush()).rejects.toThrow(/not saved.*could not be set aside/)
    await realWait() // past the debounce window again, in real time

    expect(renames).toEqual([])
    expect(await readdir(dir)).toEqual(['state.json'])
    expect(await readFile(path, 'utf8')).toBe('{"count": 3,')
    expect(writer.pending).toBe(true)
  })

  it('a held writer with nothing saved flushes cleanly', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, '{"count": 3}')
    fsHooks.beforeReadFile = () => {
      throw errnoError('EMFILE')
    }

    const { writer } = await openJsonFile(path, schema, defaults)

    await expect(writer.flush()).resolves.toBeUndefined()
  })
})

describe('DebouncedJsonWriter', () => {
  it('coalesces saves inside the debounce window into one write of the latest value', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100 })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(99)
    writer.save({ count: 2 }) // restarts the window
    vi.advanceTimersByTime(99)
    expect(writer.pending).toBe(true)

    vi.advanceTimersByTime(1)
    expect(writer.pending).toBe(false)
    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 2 })
  })

  it('flush writes a pending value at once', async () => {
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 60_000 })

    writer.save({ count: 5 })
    await writer.flush()

    expect(writer.pending).toBe(false)
    expect(await readJson(path)).toEqual({ count: 5 })
  })

  it('flush with nothing pending writes nothing', async () => {
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 10 })

    await writer.flush()

    expect(existsSync(path)).toBe(false)
  })

  it('flush waits for a write already in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100 })

    writer.save({ count: 9 })
    vi.advanceTimersByTime(100) // the write starts; nothing is on disk until it completes
    expect(existsSync(path)).toBe(false)

    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 9 })
  })

  it('reports a failed background write through onError, and a later save still lands', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    await mkdir(path)
    await writeFile(join(path, 'keep'), 'x')
    const onError = vi.fn()
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100, onError })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(100)
    // The value is still unsaved, so flush retries it — and says it failed.
    await expect(writer.flush()).rejects.toThrow()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error)

    await rm(path, { recursive: true })
    writer.save({ count: 2 })
    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 2 })
  })

  it('flush retries a value whose background write failed, and resolves once it is on disk', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    let diskFull = true
    fsHooks.beforeRename = (_from, to) => {
      if (to === path && diskFull) throw errnoError('ENOSPC')
    }
    const onError = vi.fn()
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100, onError })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(100)
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
    expect(writer.pending).toBe(true)

    diskFull = false
    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 1 })
    expect(writer.pending).toBe(false)
  })

  it('flush rejects, never resolves, while a failed background write still cannot land', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    fsHooks.beforeRename = (_from, to) => {
      if (to === path) throw errnoError('EIO')
    }
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100, onError: () => {} })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(100) // the background write starts, and will fail

    await expect(writer.flush()).rejects.toThrow(/EIO/)
    expect(existsSync(path)).toBe(false)
  })

  it('a newer save wins over an older value whose write failed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const path = join(dir, 'state.json')
    let failNext = true
    fsHooks.beforeRename = (_from, to) => {
      if (to === path && failNext) {
        failNext = false
        throw errnoError('EIO')
      }
    }
    const writer = new DebouncedJsonWriter(path, { debounceMs: 100, onError: () => {} })

    writer.save({ count: 1 })
    vi.advanceTimersByTime(100) // write of 1 starts (and fails)
    writer.save({ count: 2 })
    vi.advanceTimersByTime(100) // write of 2 queues behind it

    await writer.flush()
    expect(await readJson(path)).toEqual({ count: 2 })
    expect(writer.pending).toBe(false)
  })

  it('flush rejects when the write it starts fails', async () => {
    const path = join(dir, 'state.json')
    await mkdir(path)
    await writeFile(join(path, 'keep'), 'x')
    const onError = vi.fn()
    const writer = new DebouncedJsonWriter(path, { debounceMs: 60_000, onError })

    writer.save({ count: 1 })

    await expect(writer.flush()).rejects.toThrow()
    expect(onError).not.toHaveBeenCalled()
  })

  it('concurrent flushes both wait for the write, and both reject when it cannot land', async () => {
    const path = join(dir, 'state.json')
    const atRename = deferred()
    const gate = deferred()
    fsHooks.beforeRename = async (_from, to) => {
      if (to !== path) return
      atRename.resolve()
      await gate.promise
      throw errnoError('EIO') // every write onto the target fails, retries included
    }
    const writer = new DebouncedJsonWriter(path, { debounceMs: 60_000, onError: () => {} })

    writer.save({ count: 1 })
    const first = track(writer.flush())
    const second = track(writer.flush())
    try {
      await atRename.promise
      await nextTurn()
      // Nothing is on disk yet, so neither flush may have resolved.
      expect(existsSync(path)).toBe(false)
      expect(second.state).toBe('pending')
      expect(first.state).toBe('pending')
    } finally {
      gate.resolve()
    }

    await Promise.all([first.settled, second.settled])
    expect(first.state).toBe('rejected')
    expect(second.state).toBe('rejected')
    expect(String(first.error)).toMatch(/EIO/)
    expect(String(second.error)).toMatch(/EIO/)
    expect(existsSync(path)).toBe(false)
    expect(writer.pending).toBe(true)
  })

  it('flush resolves only once a value saved while it waits is on disk too', async () => {
    const path = join(dir, 'state.json')
    /** Each rename onto the target waits here until the test releases it. */
    const held: Array<() => void> = []
    fsHooks.beforeRename = (_from, to) =>
      to === path ? new Promise<void>((release) => held.push(release)) : undefined
    const writer = new DebouncedJsonWriter(path, { debounceMs: 10, onError: () => {} })

    writer.save({ count: 1 })
    const flushed = track(writer.flush())
    try {
      await vi.waitFor(() => expect(held).toHaveLength(1)) // the write of 1 is at its rename
      writer.save({ count: 2 })
      await vi.waitFor(() => expect(writer.pending).toBe(false)) // its timer queued the write of 2
      held[0]?.()
      await vi.waitFor(() => expect(held).toHaveLength(2)) // 1 landed; 2 is at its rename
      await nextTurn()
      // The last saved value (2) is not on disk yet.
      expect(flushed.state).toBe('pending')
    } finally {
      for (const release of held) release()
      fsHooks.beforeRename = null
    }

    await flushed.settled
    expect(flushed.state).toBe('resolved')
    expect(await readJson(path)).toEqual({ count: 2 })
  })
})

describe('DebouncedJsonWriter with a write function', () => {
  it('hands each write to it instead of writing the file, and retries a failed one on flush', async () => {
    const path = join(dir, 'state.json')
    const calls: unknown[] = []
    let fail = true
    const writer = new DebouncedJsonWriter(path, {
      debounceMs: 60_000,
      onError: () => {},
      write: async (to, value) => {
        calls.push({ to, value })
        if (fail) throw new Error('merge failed')
      },
    })

    writer.save({ count: 1 })
    await expect(writer.flush()).rejects.toThrow('merge failed')
    expect(writer.pending).toBe(true)
    fail = false
    await writer.flush()

    expect(calls).toEqual([
      { to: path, value: { count: 1 } },
      { to: path, value: { count: 1 } },
    ])
    expect(writer.pending).toBe(false)
    expect(existsSync(path)).toBe(false)
  })
})

describe('mergeJsonFile', () => {
  const bump = (current: { count: number; label: string }) => ({
    ...current,
    count: current.count + 1,
  })

  it('merges into the defaults when the file is missing, and writes the result', async () => {
    const path = join(dir, 'sub', 'state.json')
    const written: unknown[] = []
    const value = await mergeJsonFile(path, schema, defaults, bump, (next) => {
      // Still under the lock, so a commit here is ordered with every other merge.
      expect(existsSync(`${path}.lock`)).toBe(true)
      written.push(next)
    })
    expect(value).toEqual({ count: 1, label: 'default' })
    expect(written).toEqual([value])
    expect(await readJson(path)).toEqual(value)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('merges into what is on disk now', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, JSON.stringify({ count: 5, label: 'kept' }), 'utf8')
    await mergeJsonFile(path, schema, defaults, bump)
    expect(await readJson(path)).toEqual({ count: 6, label: 'kept' })
  })

  it('overlapping merges all land: each reads what the one before it wrote', async () => {
    const path = join(dir, 'state.json')
    await Promise.all(Array.from({ length: 10 }, () => mergeJsonFile(path, schema, defaults, bump)))
    expect(await readJson(path)).toEqual({ count: 10, label: 'default' })
  })

  it('sets a corrupt file aside and merges onto the defaults', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, 'not json', 'utf8')
    await mergeJsonFile(path, schema, defaults, bump)
    expect(await readJson(path)).toEqual({ count: 1, label: 'default' })
    expect((await readdir(dir)).filter((name) => name.includes('.corrupt-'))).toHaveLength(1)
  })

  it('tells merge what its read found, so a caller can tell the defaults from a file', async () => {
    const path = join(dir, 'state.json')
    const seen: JsonLoadOutcome[] = []
    const merge = (current: { count: number; label: string }, outcome: JsonLoadOutcome) => {
      seen.push(outcome)
      return bump(current)
    }
    await mergeJsonFile(path, schema, defaults, merge)
    await mergeJsonFile(path, schema, defaults, merge)
    await writeFile(path, 'not json', 'utf8')
    await mergeJsonFile(path, schema, defaults, merge)
    expect(seen).toEqual([
      { status: 'missing' },
      { status: 'loaded' },
      {
        status: 'quarantined',
        reason: 'corrupt',
        movedTo: expect.stringMatching(/state\.json\.corrupt-/),
      },
    ])
  })

  it('refuses a file it cannot read, leaving it as it is, and never calls merge', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, JSON.stringify({ count: 5 }), 'utf8')
    fsHooks.beforeReadFile = (p) => {
      if (p === path) throw errnoError('EIO')
    }
    const merge = vi.fn(bump)
    await expect(mergeJsonFile(path, schema, defaults, merge)).rejects.toThrow(
      /not saved.*could not be read.*EIO/,
    )
    fsHooks.beforeReadFile = null
    expect(merge).not.toHaveBeenCalled()
    expect(await readJson(path)).toEqual({ count: 5 })
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('writes nothing when merge throws', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, JSON.stringify({ count: 5 }), 'utf8')
    await expect(
      mergeJsonFile(path, schema, defaults, () => {
        throw new Error('no')
      }),
    ).rejects.toThrow('no')
    expect(await readJson(path)).toEqual({ count: 5 })
    expect(existsSync(`${path}.lock`)).toBe(false)
  })
})

describe('mergeJsonFile: a holder taken over while it stalled (#41 review)', () => {
  it('a holder paused past the stale age, then taken over, never renames its stale merge over the newer write', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, JSON.stringify({ count: 5, label: 'before' }), 'utf8')
    // "Another process" reaches the same lock through another path, so it is
    // not queued behind this one's holder in this process, as another process isn't.
    const elsewhere = join(dir, 'elsewhere')
    await symlink(dir, elsewhere)
    const paused = deferred()
    const reached = deferred()
    // A reads, then stops (SIGSTOP, a closed lid) before it writes.
    const a = mergeJsonFile(path, schema, defaults, async (current) => {
      reached.resolve()
      await paused.promise
      return { ...current, count: current.count + 100, label: 'A, on a stale read' }
    })
    a.catch(() => {})
    await reached.promise
    // A is still alive but has been stopped longer than the stale age.
    const then = new Date(Date.now() - 60_000)
    await utimes(`${path}.lock`, then, then)
    // B takes the lock over as stale, and writes.
    await withFileLock(
      join(elsewhere, 'state.json.lock'),
      () => writeJsonFileAtomic(path, { count: 6, label: 'B' }),
      { staleMs: 10_000, timeoutMs: 2000 },
    )
    // A resumes: its write is refused, and B's data survives.
    paused.resolve()
    await expect(a).rejects.toThrow(/no longer this process's.*abandoned/)
    expect(await readJson(path)).toEqual({ count: 6, label: 'B' })
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('a holder that keeps its lock writes as before', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, JSON.stringify({ count: 5, label: 'kept' }), 'utf8')
    await mergeJsonFile(path, schema, defaults, async (current) => {
      await realWait(30)
      return { ...current, count: current.count + 1 }
    })
    expect(await readJson(path)).toEqual({ count: 6, label: 'kept' })
  })
})
