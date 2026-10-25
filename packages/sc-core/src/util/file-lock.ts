import { randomUUID } from 'node:crypto'
import { link, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isPidAlive, processStartMs } from '../session.js'

/**
 * A short-lived exclusive lock for a read-merge-write of a file that more
 * than one process saves (the app and each headless MCP share the engine
 * store). The lock is a file created with O_EXCL and holding
 * `{pid, nonce, startedMs}` — startedMs is when the holder's process started
 * (processStartMs; left out when it can't be read). It is held for one
 * read-merge-write, which takes milliseconds, never for a session.
 *
 * - Inside one process, callers on the same path take turns on a promise
 *   queue, so they never poll (and never need a timer).
 * - When another process holds the lock, the caller polls until it is free
 *   or `timeoutMs` passes, then rejects, naming the holder. By default it
 *   waits a little longer than `staleMs` (#41): any lock it waits on is free,
 *   gone or stale by then, so a hung or crashed holder delays a save but never
 *   fails it — the quit's flush included. Only a caller that asks for a
 *   shorter wait can give up on a holder that is still there.
 * - A lock is stale when its process is gone or it is older than `staleMs`
 *   (a crash or hang mid-write). Gone: its pid is dead, or now names a
 *   process that started more than START_SLACK_MS after the one the lock
 *   recorded — the pid was reused, after a crash or a reboot (#40). A stale lock is
 *   renamed aside, and the rename is kept only if it moved that same file
 *   (same inode). If it moved a lock someone took meanwhile, that lock is
 *   linked back.
 * - Release removes the lock only while it still holds this caller's nonce,
 *   so it never removes a lock someone took over.
 * - A takeover is fenced (#41 review): a holder that was only paused (a live
 *   pid, past staleMs) may resume after another took the lock and wrote. So
 *   `fn` gets a LockLease, and a write under the lock checks
 *   `lease.assertHeld()` just before its commit (writeJsonFileAtomic's
 *   `beforeRename`), abandoning a merge built on a stale read. What is left
 *   is the instant between that check and the rename.
 *
 * holdFileLock is the long-lived variant, on the same file: a lock held for as
 * long as its holder lives (a session's scsynth port, its run dir).
 */

export interface FileLockOptions {
  /** A lock this old is taken over whoever holds it. Default 10 s. */
  readonly staleMs?: number
  /**
   * How long to wait for a live holder before rejecting. Default: staleMs plus
   * TIMEOUT_MARGIN_MS, so the wait outlasts the stale age (#41). 0 makes one
   * try only.
   */
  readonly timeoutMs?: number
  /** Pause between looks at a lock another process holds. Default ~25 ms. */
  readonly retryMs?: number
}

const DEFAULT_STALE_MS = 10_000
/**
 * How much longer than staleMs a caller waits by default: many retries past
 * the stale age, so a lock that turns stale is always seen stale (and taken
 * over) before the wait runs out — never a rejection on the boundary.
 */
const TIMEOUT_MARGIN_MS = 2_000
const DEFAULT_RETRY_MS = 25

/** Each path's queue of callers in this process: the tail every new caller waits behind. */
const queues = new Map<string, Promise<void>>()

/**
 * What `fn` holds while it runs: a way to check, just before it commits, that
 * the lock is still its own (#41 review). A holder stopped past `staleMs` (a
 * SIGSTOP, a laptop lid, a debugger) is taken over by the next caller, which
 * then writes; when the first resumes, its merge was built on a read that is
 * no longer current, and committing it would undo that newer write.
 */
export interface LockLease {
  /**
   * Resolves while the lock file still holds this caller's nonce; rejects
   * once it does not — taken over, or removed. Call it right before the
   * commit (the rename) and abandon the commit when it rejects.
   */
  assertHeld(): Promise<void>
}

/** Run `fn` holding the lock file at `lockPath`; the lock is released however `fn` ends. */
export async function withFileLock<T>(
  lockPath: string,
  fn: (lease: LockLease) => Promise<T>,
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
    const nonce = await acquire(path, opts)
    try {
      return await fn({ assertHeld: () => assertHeld(path, nonce) })
    } finally {
      await release(path, nonce)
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
  /** When the holder's process started (processStartMs). Absent in a lock written before #40. */
  readonly startedMs?: number
}

/** Take the lock at `path`; resolves with the nonce it now holds. */
async function acquire(path: string, opts: FileLockOptions): Promise<string> {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS
  const deadline = Date.now() + (opts.timeoutMs ?? staleMs + TIMEOUT_MARGIN_MS)
  const nonce = randomUUID()
  await mkdir(dirname(path), { recursive: true })
  for (;;) {
    const holder = await tryTake(path, nonce, (h) => isStale(h, staleMs))
    if (holder === null) return nonce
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
  stale: (holder: Holder) => Promise<boolean>,
): Promise<Holder | null> {
  const startedMs = await ownStartMs()
  const body = JSON.stringify({
    pid: process.pid,
    nonce,
    ...(startedMs === null ? {} : { startedMs }),
  })
  for (;;) {
    try {
      await writeFile(path, body, { flag: 'wx', mode: 0o600 })
      return null
    } catch (err) {
      if (!isErrnoCode(err, 'EEXIST')) throw err
    }
    const holder = await inspect(path)
    if (holder === null) continue // released between our try and the look
    if (!(await stale(holder))) return holder
    await takeOver(path, holder)
  }
}

/** This process's start time (processStartMs), read once: it never changes. */
let ownStart: Promise<number | null> | null = null
function ownStartMs(): Promise<number | null> {
  ownStart ??= processStartMs(process.pid)
  return ownStart
}

/**
 * How much later than the lock says its live pid may have started and still be
 * its holder. `ps` reads start times to the second, and the reading can land
 * either side of a second boundary; a clock stepped since moves it too.
 */
const START_SLACK_MS = 2_000

/**
 * The holder of a lock is gone: its pid is dead, or that pid now runs a
 * process that started more than START_SLACK_MS after the one the lock
 * recorded — a reused pid, after a crash, or after a reboot restarted the
 * pids. A reused pid always starts later than the process it replaces, so a
 * start that reads earlier, equal, or a little later is still the holder
 * (#40 review: an exact match judged a live holder gone on a rounding). A
 * lock that recorded no start time (written before #40), or whose live pid's
 * start time can't be read, counts as held while its pid lives, as it always
 * did: never judged gone on a guess.
 */
async function holderGone(pid: number, recordedStartMs: number | undefined): Promise<boolean> {
  if (!isPidAlive(pid)) return true
  if (recordedStartMs === undefined) return false
  const startedMs = await processStartMs(pid)
  return startedMs !== null && startedMs > recordedStartMs + START_SLACK_MS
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
 * is stale, and taken over, once its process is gone (holderGone: its pid is
 * dead, or reused since — so a crash or a reboot never leaves it held forever)
 * — or, when no holder was ever written into it, once it is older than
 * DEFAULT_STALE_MS (a crash between creating the file and writing it).
 */
export async function holdFileLock(lockPath: string): Promise<HoldResult> {
  const path = resolve(lockPath)
  const nonce = randomUUID()
  await mkdir(dirname(path), { recursive: true })
  const holder = await tryTake(path, nonce, async (h) =>
    h.pid === undefined
      ? Date.now() - h.mtimeMs > DEFAULT_STALE_MS
      : holderGone(h.pid, h.startedMs),
  )
  if (holder !== null) return { heldBy: holder.pid === undefined ? {} : { pid: holder.pid } }
  return { held: { path, release: () => release(path, nonce) } }
}

/**
 * The pid the lock at `lockPath` names, and whether that holder is gone
 * (holderGone) — read only, the lock is left as it is. Null when it names no
 * holder: there is no lock, or no holder has been written into it yet.
 */
export async function lockHolderState(
  lockPath: string,
): Promise<{ readonly pid: number; readonly gone: boolean } | null> {
  const holder = await inspect(resolve(lockPath))
  if (holder?.pid === undefined) return null
  return { pid: holder.pid, gone: await holderGone(holder.pid, holder.startedMs) }
}

async function isStale(holder: Holder, staleMs: number): Promise<boolean> {
  if (holder.pid !== undefined && (await holderGone(holder.pid, holder.startedMs))) return true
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

/** LockLease.assertHeld: the fence a commit under the lock checks first. */
async function assertHeld(path: string, nonce: string): Promise<void> {
  const holder = await inspect(path)
  if (holder?.nonce === nonce) return
  throw new Error(
    `${path} is no longer this process's: it was taken over as stale (this holder stalled past the stale age) or removed, so what it was about to write is abandoned`,
  )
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
      const body = JSON.parse(await file.readFile('utf8')) as {
        pid?: unknown
        nonce?: unknown
        startedMs?: unknown
      }
      return {
        ...identity,
        ...(Number.isInteger(body.pid) && (body.pid as number) > 0
          ? { pid: body.pid as number }
          : {}),
        ...(typeof body.nonce === 'string' ? { nonce: body.nonce } : {}),
        ...(typeof body.startedMs === 'number' && Number.isFinite(body.startedMs)
          ? { startedMs: body.startedMs }
          : {}),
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
