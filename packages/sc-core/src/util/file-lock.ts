import { randomUUID } from 'node:crypto'
import { link, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isPidAlive } from '../session.js'

/**
 * A short-lived exclusive lock for a read-merge-write of a file that more
 * than one process saves (the app and each headless MCP share the engine
 * store). The lock is a file created with O_EXCL and holding
 * `{pid, nonce}`. It is held for one read-merge-write, which takes
 * milliseconds, never for a session.
 *
 * - Inside one process, callers on the same path take turns on a promise
 *   queue, so they never poll (and never need a timer).
 * - When another process holds the lock, the caller polls until it is free
 *   or `timeoutMs` passes, then rejects, naming the holder.
 * - A lock is stale when its process is gone or it is older than `staleMs`
 *   (a crash or hang mid-write). A stale lock is renamed aside, and the
 *   rename is kept only if it moved that same file (same inode). If it moved
 *   a lock someone took meanwhile, that lock is linked back.
 * - Release removes the lock only while it still holds this caller's nonce,
 *   so it never removes a lock someone took over.
 *
 * holdFileLock is the long-lived variant, on the same file: a lock held for as
 * long as its holder lives (a session's scsynth port, its run dir).
 */

export interface FileLockOptions {
  /** A lock this old is taken over whoever holds it. Default 10 s. */
  readonly staleMs?: number
  /** How long to wait for a live holder before rejecting. Default 5 s. */
  readonly timeoutMs?: number
  /** Pause between looks at a lock another process holds. Default ~25 ms. */
  readonly retryMs?: number
}

const DEFAULT_STALE_MS = 10_000
const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_RETRY_MS = 25

/** Each path's queue of callers in this process: the tail every new caller waits behind. */
const queues = new Map<string, Promise<void>>()

/** Run `fn` holding the lock file at `lockPath`; the lock is released however `fn` ends. */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const path = resolve(lockPath)
  const previous = queues.get(path) ?? Promise.resolve()
  let done: () => void = () => {}
  const turn = new Promise<void>((resolveTurn) => {
    done = resolveTurn
  })
  const tail = previous.then(() => turn)
  queues.set(path, tail)
  await previous
  try {
    const release = await acquire(path, opts)
    try {
      return await fn()
    } finally {
      await release()
    }
  } finally {
    done()
    if (queues.get(path) === tail) queues.delete(path)
  }
}

interface Holder {
  readonly dev: number
  readonly ino: number
  readonly mtimeMs: number
  /** Absent when the file is not (yet) a lock body — e.g. created but not written. */
  readonly pid?: number
  readonly nonce?: string
}

async function acquire(path: string, opts: FileLockOptions): Promise<() => Promise<void>> {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const nonce = randomUUID()
  await mkdir(dirname(path), { recursive: true })
  for (;;) {
    const holder = await tryTake(path, nonce, (h) => isStale(h, staleMs))
    if (holder === null) return () => release(path, nonce)
    if (Date.now() >= deadline) {
      const who =
        holder.pid === undefined ? 'a process that has not written it yet' : `pid ${holder.pid}`
      throw new Error(`${path} is held by ${who}; gave up waiting for it`)
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, retryMs * (0.5 + Math.random())))
  }
}

/**
 * One try at the lock: null once this caller holds it (under `nonce`), else
 * its live holder. A lock gone between the try and the look is tried again; a
 * stale one is moved aside, then tried again.
 */
async function tryTake(
  path: string,
  nonce: string,
  stale: (holder: Holder) => boolean,
): Promise<Holder | null> {
  for (;;) {
    try {
      await writeFile(path, JSON.stringify({ pid: process.pid, nonce }), {
        flag: 'wx',
        mode: 0o600,
      })
      return null
    } catch (err) {
      if (!isErrnoCode(err, 'EEXIST')) throw err
    }
    const holder = await inspect(path)
    if (holder === null) continue // released between our try and the look
    if (!stale(holder)) return holder
    await takeOver(path, holder)
  }
}

/** A lock this caller holds until it calls release(). */
export interface HeldLock {
  readonly path: string
  /** Removes the lock, unless someone has taken it over since. */
  release(): Promise<void>
}

/** Who holds a lock: no pid while its holder has not written the file yet. */
export interface LockHolder {
  readonly pid?: number
}

export type HoldResult = { readonly held: HeldLock } | { readonly heldBy: LockHolder }

/**
 * Take the lock at `lockPath` and hold it until release() — for as long as
 * its holder lives, so it never ages out. Never waits: a lock someone else
 * holds (this process too, through another call) comes back as `heldBy`. It
 * is stale, and taken over, once its process is gone — or, when no holder was
 * ever written into it, once it is older than DEFAULT_STALE_MS (a crash
 * between creating the file and writing it).
 */
export async function holdFileLock(lockPath: string): Promise<HoldResult> {
  const path = resolve(lockPath)
  const nonce = randomUUID()
  await mkdir(dirname(path), { recursive: true })
  const holder = await tryTake(path, nonce, (h) =>
    h.pid === undefined ? Date.now() - h.mtimeMs > DEFAULT_STALE_MS : !isPidAlive(h.pid),
  )
  if (holder !== null) return { heldBy: holder.pid === undefined ? {} : { pid: holder.pid } }
  return { held: { path, release: () => release(path, nonce) } }
}

function isStale(holder: Holder, staleMs: number): boolean {
  if (holder.pid !== undefined && !isPidAlive(holder.pid)) return true
  return Date.now() - holder.mtimeMs > staleMs
}

/** Move a stale lock out of the way, unless what got moved is a lock someone took meanwhile. */
async function takeOver(path: string, stale: Holder): Promise<void> {
  const aside = `${path}.stale-${randomUUID().slice(0, 8)}`
  try {
    await rename(path, aside)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return // someone else took it over or released it
    throw err
  }
  const moved = await inspect(aside)
  if (moved && (moved.dev !== stale.dev || moved.ino !== stale.ino)) {
    // A fresh lock, not the stale one: put it back (unless yet another lock appeared).
    await link(aside, path).catch(() => {})
  }
  await rm(aside, { force: true })
}

async function release(path: string, nonce: string): Promise<void> {
  const holder = await inspect(path).catch(() => null)
  if (holder?.nonce === nonce) await rm(path, { force: true })
}

/** The lock file's identity and body, read through one descriptor; null when there is none. */
async function inspect(path: string): Promise<Holder | null> {
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, 'r')
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return null
    throw err
  }
  try {
    const stat = await file.stat()
    const identity = { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs }
    try {
      const body = JSON.parse(await file.readFile('utf8')) as { pid?: unknown; nonce?: unknown }
      return {
        ...identity,
        ...(Number.isInteger(body.pid) && (body.pid as number) > 0
          ? { pid: body.pid as number }
          : {}),
        ...(typeof body.nonce === 'string' ? { nonce: body.nonce } : {}),
      }
    } catch {
      return identity
    }
  } finally {
    await file.close()
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code
}
