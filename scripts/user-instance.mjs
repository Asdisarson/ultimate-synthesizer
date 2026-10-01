/**
 * The user's own app instance, seen through its control lockfile
 * (<support dir>/run/control.json, written by the running app). smoke:app runs
 * beside it and must leave it alive and its lockfile untouched — and must say
 * plainly when there was no live instance to run beside, never pass vacuously.
 */
import { readFile, stat } from 'node:fs/promises'

/** pid alive? EPERM means it exists but belongs to someone else — still alive. */
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/** The lockfile's bytes, mtime and pid, and whether that pid is alive right now. */
export async function snapshotInstance(lockfile) {
  const [raw, info] = await Promise.all([
    readFile(lockfile, 'utf8').catch(() => null),
    stat(lockfile).catch(() => null),
  ])
  let pid = null
  try {
    const parsed = JSON.parse(raw ?? 'null')?.pid
    if (Number.isInteger(parsed) && parsed > 0) pid = parsed
  } catch {
    /* unreadable lockfile: no pid */
  }
  return {
    lockfile,
    raw,
    mtimeMs: info?.mtimeMs ?? null,
    pid,
    alive: pid !== null && pidAlive(pid),
  }
}

/**
 * The "runs beside a live user instance" clause, from snapshots taken before
 * and after the run: ok, fail, or not-exercised (nothing live to run beside).
 */
export function besideUserInstance(before, after) {
  if (!before.alive) {
    return {
      status: 'not-exercised',
      detail:
        before.raw === null
          ? `no user instance (no ${before.lockfile})`
          : `no live user instance (stale lockfile: pid ${before.pid} is dead)`,
    }
  }
  const problems = []
  if (!pidAlive(before.pid)) problems.push(`pid ${before.pid} is gone`)
  if (after.raw !== before.raw || after.mtimeMs !== before.mtimeMs) {
    problems.push('its control.json changed')
  }
  const beside = `ran beside live user instance pid ${before.pid}`
  return problems.length === 0
    ? { status: 'ok', detail: `${beside}: still alive, control.json unchanged` }
    : { status: 'fail', detail: `${beside}, but ${problems.join(' and ')}` }
}
