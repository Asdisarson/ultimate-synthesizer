import { createSocket } from 'node:dgram'
import { lstat, mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { holdFileLock } from '../util/file-lock.js'

/**
 * Which session owns which scsynth port, machine-wide (#39). scsynth binds its
 * own port, so nothing can hold one for it until it starts: a free-port probe
 * that binds and lets go leaves a window — the whole of sclang's class-library
 * compile — in which a second session probing the same range picks the same
 * port. Then one scsynth can't bind it and that boot hangs, or the second
 * sclang's Server.boot finds the first session's scsynth answering and quits
 * it (sc-reply-facts, and #39's probes).
 *
 * A lease closes the window between sessions: a lock file per port in a
 * per-user dir every session shares (defaultPortLeaseDir; util/file-lock.ts
 * holdFileLock), taken before the port is probed and kept until the session
 * is disposed. Another session skips a leased port even while nothing is
 * bound to it yet. A lease whose process is gone is taken over. Processes that
 * are not sessions don't take leases: the bind probe still skips a port they
 * hold, and the bootstrap never quits or adopts a scsynth it didn't start
 * (bootstrap.ts).
 */

export interface PortLease {
  readonly port: number
  /** Gives the port up — unless another session has taken the lease over since. */
  release(): Promise<void>
}

/** sclang's IDE-default UDP port — binding it was the predecessor's fatal bug. */
const SCLANG_DEFAULT_PORT = 57120

/**
 * Where the sessions of this user record their ports: one dir for every
 * session — the app, each headless MCP, a hermetic app instance — whatever
 * support or run dir it uses, and whatever TMPDIR or HOME it was started with
 * (#40: a sandboxed agent's TMPDIR is not the app's, and sessions in two temp
 * dirs never saw each other's leases). So it is read from no environment
 * variable: under the home dir the user database names (`os.userInfo()`, not
 * `$HOME`), in the platform's per-user cache dir.
 *
 * Not in /tmp (#40 review): any local user can create a name there first, as
 * a dir of their own that the sticky bit keeps us from removing, and then
 * preparePortLeaseDir refuses every lease — every boot locked out for good.
 * No other user can create anything under our home. preparePortLeaseDir still
 * checks it on every use. `homedir` and `platform` are for tests.
 */
export function defaultPortLeaseDir({
  homedir = userInfo().homedir,
  platform = process.platform,
}: {
  readonly homedir?: string
  readonly platform?: NodeJS.Platform
} = {}): string {
  const cacheDir = platform === 'darwin' ? join('Library', 'Caches') : '.cache'
  return join(homedir, cacheDir, 'ultimate-synthesizer', 'port-leases')
}

/**
 * Make `dir` ready for leases, on every use: created if missing (mode 0700),
 * then refused — fail closed — unless it is a real dir (not a symlink), owned
 * by `uid` (ours), with no group or other permission bits. A dir the caller
 * names may sit in a shared parent (/tmp, a test's): another local user can
 * create the name first, as a symlink or
 * a dir of their own, to read or plant leases and so steer which port a
 * session's scsynth gets. The lease files inside it are created O_EXCL, 0600.
 */
export async function preparePortLeaseDir(dir: string, uid = userInfo().uid): Promise<void> {
  // Whatever is there already (or fails to be made), lstat below judges it.
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {})
  const refuse = (why: string) =>
    new Error(
      `port lease dir ${dir} ${why}: refusing to use it, as another local user could read or plant leases there. Remove it and boot again.`,
    )
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(dir)
  } catch (err) {
    throw refuse(`could not be created (${err instanceof Error ? err.message : String(err)})`)
  }
  if (info.isSymbolicLink()) throw refuse('is a symlink')
  if (!info.isDirectory()) throw refuse('is not a directory')
  if (info.uid !== uid) throw refuse(`is owned by uid ${info.uid}, not ${uid}`)
  if ((info.mode & 0o077) !== 0) {
    throw refuse(`is open to group or others (mode ${(info.mode & 0o777).toString(8)})`)
  }
}

function lockPath(dir: string, port: number): string {
  return join(dir, `udp-${port}.lock`)
}

/**
 * Lease a port the caller chose. Refused when another live session holds it;
 * not probed — the caller vouches for whatever is bound to it.
 */
export async function leaseUdpPort(port: number, dir: string): Promise<PortLease> {
  await preparePortLeaseDir(dir)
  const result = await holdFileLock(lockPath(dir, port))
  if ('held' in result) return { port, release: result.held.release }
  const who = result.heldBy.pid === undefined ? 'a process starting up' : `pid ${result.heldBy.pid}`
  throw new Error(`UDP port ${port} is held by another session (${who})`)
}

/**
 * Lease the first port in `start..end` (never sclang's 57120) that no live
 * session holds and nothing is bound to on 127.0.0.1. The lease comes first,
 * so two sessions choosing at once never both get one port.
 */
export async function leaseFreeUdpPort(
  start: number,
  end: number,
  dir: string,
): Promise<PortLease> {
  await preparePortLeaseDir(dir)
  for (let port = start; port <= end; port++) {
    if (port === SCLANG_DEFAULT_PORT) continue
    const result = await holdFileLock(lockPath(dir, port))
    if (!('held' in result)) continue
    if (await isUdpPortFree(port)) return { port, release: result.held.release }
    await result.held.release()
  }
  throw new Error(`no free UDP port in ${start}..${end}`)
}

/** Can 127.0.0.1:`port` be bound right now? (Bound and let go at once.) */
export function isUdpPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createSocket('udp4')
    probe.once('error', () => {
      probe.close()
      resolve(false)
    })
    probe.bind(port, '127.0.0.1', () => {
      probe.close(() => resolve(true))
    })
  })
}
