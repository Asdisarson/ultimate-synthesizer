import { createSocket } from 'node:dgram'
import { tmpdir, userInfo } from 'node:os'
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
 * per-user dir every session shares (util/file-lock.ts holdFileLock), taken
 * before the port is probed and kept until the session is disposed. Another
 * session skips a leased port even while nothing is bound to it yet. A lease
 * whose process is gone is taken over. Processes that are not sessions don't
 * take leases: the bind probe still skips a port they hold, and the bootstrap
 * never quits or adopts a scsynth it didn't start (bootstrap.ts).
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
 * session — the app, each headless MCP, a hermetic app instance, a test run —
 * whatever support or run dir it uses. Under the per-user temp dir (macOS
 * gives every user their own), with the uid in the name for systems whose
 * temp dir is shared.
 */
export function defaultPortLeaseDir(): string {
  return join(tmpdir(), `ultimate-synthesizer-${userInfo().uid}`, 'port-leases')
}

function lockPath(dir: string, port: number): string {
  return join(dir, `udp-${port}.lock`)
}

/**
 * Lease a port the caller chose. Refused when another live session holds it;
 * not probed — the caller vouches for whatever is bound to it.
 */
export async function leaseUdpPort(port: number, dir: string): Promise<PortLease> {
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
