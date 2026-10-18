/**
 * The user's own app instance, seen through its control lockfile
 * (<support dir>/run/control.json, written by the running app). smoke:app runs
 * beside it and must leave it alive and its lockfile untouched — and must say
 * plainly when there was no live instance to run beside, never pass vacuously.
 *
 * "Live" means the app answers: a live pid alone proves nothing, because a
 * crashed app's pid can be reused by an unrelated process. The check is an
 * authenticated `status` call on the lockfile's port with the lockfile's token
 * (read-only on the app's side) — only the process that wrote the lockfile
 * holds that token. Zero dependencies: Node's global WebSocket sends custom
 * headers and no Origin, which is what the control server requires.
 */
import { readFile, stat } from 'node:fs/promises'

/** pid alive? EPERM means it exists but belongs to someone else — still alive. */
export function pidAlive(pid) {
  // ≤ 1 is never one process: kill(2) reads 0 as our group and -1 as every
  // process we own, so a SIGKILL that follows would end the whole session.
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/**
 * Does an app answer a `status` call on 127.0.0.1:<port>, authenticated with
 * <token>? False on a refused upgrade, a closed port, an error reply or no
 * answer within `timeoutMs` — never throws.
 */
export function answersStatus({ port, token }, timeoutMs = 2_000) {
  return new Promise((resolve) => {
    let ws
    let settled = false
    const done = (answered) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {
        /* already closed */
      }
      resolve(answered)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-usyn-token': token } })
    } catch {
      done(false)
      return
    }
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'status' })))
    ws.addEventListener('message', (message) => {
      try {
        const frame = JSON.parse(String(message.data))
        if (frame.id === 1) done(frame.result !== undefined)
      } catch {
        /* not a reply frame */
      }
    })
    ws.addEventListener('error', () => done(false))
    ws.addEventListener('close', () => done(false))
  })
}

/**
 * The lockfile's bytes, mtime, pid and port, whether that pid is alive, and
 * whether the app behind it answers an authenticated status call right now.
 */
export async function snapshotInstance(lockfile) {
  const [raw, info] = await Promise.all([
    readFile(lockfile, 'utf8').catch(() => null),
    stat(lockfile).catch(() => null),
  ])
  let parsed = null
  try {
    parsed = JSON.parse(raw ?? 'null')
  } catch {
    /* unreadable lockfile: no pid */
  }
  const pid = Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null
  const port = Number.isInteger(parsed?.port) && parsed.port > 0 ? parsed.port : null
  const token = typeof parsed?.token === 'string' ? parsed.token : null
  const isAlive = pid !== null && pidAlive(pid)
  const answers =
    isAlive && port !== null && token !== null ? await answersStatus({ port, token }) : false
  return {
    lockfile,
    raw,
    mtimeMs: info?.mtimeMs ?? null,
    pid,
    port,
    pidAlive: isAlive,
    answers,
    alive: isAlive && answers,
  }
}

/**
 * The "runs beside a live user instance" clause, from snapshots taken before
 * and after the run: ok, fail, or not-exercised (nothing live to run beside).
 */
export function besideUserInstance(before, after) {
  if (!before.alive) {
    let detail
    if (before.raw === null) detail = `no user instance (no ${before.lockfile})`
    else if (!before.pidAlive) {
      detail = `no live user instance (stale lockfile: pid ${before.pid} is dead)`
    } else {
      detail = `no live user instance (stale lockfile: pid ${before.pid} is alive, but no app answers an authenticated status call on port ${before.port} — a reused pid?)`
    }
    return { status: 'not-exercised', detail }
  }
  const problems = []
  const changed = after.raw !== before.raw || after.mtimeMs !== before.mtimeMs
  if (!pidAlive(before.pid)) problems.push(`pid ${before.pid} is gone`)
  else if (!changed && !after.answers) {
    problems.push('it no longer answers an authenticated status call')
  }
  if (changed) problems.push('its control.json changed')
  const beside = `ran beside live user instance pid ${before.pid}`
  return problems.length === 0
    ? { status: 'ok', detail: `${beside}: still alive and answering, control.json unchanged` }
    : { status: 'fail', detail: `${beside}, but ${problems.join(' and ')}` }
}
