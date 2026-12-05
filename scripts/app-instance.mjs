#!/usr/bin/env node
/**
 * One hermetic app instance's lifecycle, safe with several agents on one
 * machine — the run-app skill's launch and teardown, and what smoke:app runs
 * through:
 *
 *   node scripts/app-instance.mjs launch [dir]     dir defaults to .run/app
 *   node scripts/app-instance.mjs teardown [dir]
 *
 * launch refuses a dir that already holds a live instance (its lockfile's app
 * answers, or Electron's SingletonLock names this app's live pid) before it
 * touches anything there; otherwise it clears the stale DevToolsActivePort,
 * pins the instance's SC to BlackHole 16ch (#65, 65.7: settings.json's
 * audioOutput, merged into what the dir holds, and USYN_TEST_AUDIO_DEVICE for
 * its default-mode boots — scripts/lib/test-audio-device.mjs), starts the
 * BUILT app detached with --remote-debugging-port=0 (and USYN_NO_AUTOBOOT=1
 * unless the caller's env sets it), and returns once the instance's own
 * lockfile and debug port are up — or fails if it quits first.
 *
 * teardown records every pid that belongs to the instance BEFORE quitting it
 * (a graceful quit deletes control.json and pids.json): the app, its process
 * tree via `pgrep -P` (Electron helpers, and sclang + scsynth even mid-boot,
 * before pids.json exists), and pids.json's sclang/scsynth. Then SIGTERM, then
 * poll `kill -0` until every recorded pid is gone. Anything still alive at the
 * deadline is SIGKILLed only if its command line is unchanged (so a reused pid
 * is never hit). It never signals a lockfile pid that isn't this app.
 *
 * With no live app (it crashed, or its pid was reused), pids.json's
 * sclang/scsynth are still recorded and stopped the same way — SIGTERM each,
 * poll, SIGKILL if unchanged — as long as each is still the SC pids.json
 * recorded: its executable (argv[0], never an argument) is the sclang/scsynth
 * binary, and it started no later than pids.json was last written. A crashed
 * app's SC from before pids.json exists (mid-boot) has no record left; nothing
 * here finds it.
 *
 * Last, once the app is gone, pids.json is re-read and cut down to the pids
 * that are still the SC it recorded, or removed when none are. A graceful quit has
 * removed it already; after a crash or a SIGKILL it would keep naming stopped
 * pids. The next SC boot checks each listed pid's binary and start time before
 * it SIGKILLs it (killStalePids / isOurScProcess in packages/sc-core/src/session.ts),
 * but the start time counts whole seconds, so the file keeps naming only what is
 * still the SC it recorded. An SC still listed is still
 * running, so it is reported with the leftovers (the CLI exits 1).
 */
import { execFile, spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  requireHermeticSupportDir,
  seedTestAudioOutput,
  TEST_AUDIO_DEVICE_ENV,
  TEST_AUDIO_DEVICE_NAME,
} from './lib/test-audio-device.mjs'
import { pidAlive, snapshotInstance } from './user-instance.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const APP_DIR = join(repoRoot, 'packages/app')
export const DEFAULT_DIR = join(repoRoot, '.run/app')
const POLL_MS = 100
/** After SIGKILL: how long to wait for the kernel to reap. */
const KILL_GRACE_MS = 2_000

const run = promisify(execFile)

/** This checkout's Electron binary — resolved on use (a fresh checkout may lack it). */
export function electronBinary() {
  return createRequire(join(APP_DIR, 'package.json'))('electron')
}

export function instancePaths(supportDir) {
  const root = resolve(supportDir)
  return {
    supportDir: root,
    runDir: join(root, 'run'),
    lockfile: join(root, 'run', 'control.json'),
    pidsFile: join(root, 'run', 'pids.json'),
    electronDir: join(root, 'electron'),
    portFile: join(root, 'electron', 'DevToolsActivePort'),
    singletonLock: join(root, 'electron', 'SingletonLock'),
    logFile: join(root, 'app.log'),
  }
}

/** The dir already holds a live instance: launching would fight it for its lock and files. */
export class InstanceBusyError extends Error {}

/**
 * The live app instance in a hermetic dir, or null. Its control lockfile names
 * an app that answers an authenticated status call — or, still starting (no
 * lockfile yet), Electron's SingletonLock names a live pid whose command line
 * contains `appCommand` (default: this checkout's Electron binary).
 */
export async function liveInstance(supportDir, { appCommand } = {}) {
  const paths = instancePaths(supportDir)
  const lock = await snapshotInstance(paths.lockfile)
  if (lock.alive) return { pid: lock.pid, via: 'control.json' }
  const pid = await singletonLockPid(paths.singletonLock)
  if (pid !== null && pidAlive(pid) && (await isThisApp(pid, appCommand))) {
    return { pid, via: 'SingletonLock' }
  }
  return null
}

/**
 * Launch the app into `supportDir` (see the header). `executable`, `appDir`
 * and `args` default to this checkout's Electron, packages/app and port 0.
 * `detached` lets the caller exit and leave the app running (the CLI).
 */
export async function launchInstance({
  supportDir = DEFAULT_DIR,
  executable,
  appDir = APP_DIR,
  args = ['--remote-debugging-port=0'],
  env = process.env,
  detached = false,
  timeoutMs = 30_000,
} = {}) {
  const paths = instancePaths(supportDir)
  // Before anything here touches the dir: never the user's real one (#65 ship).
  await requireHermeticSupportDir(paths.supportDir)
  const exe = executable ?? electronBinary()
  const live = await liveInstance(paths.supportDir, { appCommand: exe })
  if (live) {
    throw new InstanceBusyError(
      `${paths.supportDir} already holds a live app instance (pid ${live.pid}, found by its ${live.via}) — drive that one, tear it down first, or launch into another dir`,
    )
  }
  // Electron leaves this behind after a quit; the driver would chase a dead port.
  await rm(paths.portFile, { force: true })
  await mkdir(paths.supportDir, { recursive: true })
  // Every boot of this instance's SC on BlackHole 16ch (#65, 65.7): its pin, and its default mode.
  await seedTestAudioOutput(paths.supportDir)

  const childEnv = {
    ...env,
    USYN_APP_SUPPORT_DIR: paths.supportDir,
    USYN_NO_AUTOBOOT: env.USYN_NO_AUTOBOOT ?? '1',
    [TEST_AUDIO_DEVICE_ENV]: TEST_AUDIO_DEVICE_NAME,
  }
  delete childEnv.ELECTRON_RENDERER_URL // always the built renderer
  delete childEnv.ELECTRON_RUN_AS_NODE
  const log = openSync(paths.logFile, 'w')
  let child
  try {
    // A packaged app (`appDir: null`, scripts/dist-smoke.mjs) loads its own asar: no app dir.
    const argv = appDir === null ? args : [appDir, ...args]
    child = spawn(exe, argv, { env: childEnv, detached, stdio: ['ignore', log, log] })
  } finally {
    closeSync(log)
  }
  let exit = null
  child.once('exit', (code, signal) => {
    exit ??= `code ${code}, signal ${signal}`
  })
  child.once('error', (err) => {
    exit ??= err.message
  })

  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (exit !== null) {
      throw new Error(
        `app exited during launch (${exit}) — another instance holding this dir's single-instance lock? Log: ${paths.logFile}`,
      )
    }
    const [port, lock] = await Promise.all([readPort(paths.portFile), readJson(paths.lockfile)])
    if (port !== null && lock?.pid === child.pid) {
      if (detached) child.unref()
      return { pid: child.pid, port, supportDir: paths.supportDir, logFile: paths.logFile, child }
    }
    if (Date.now() >= deadline) {
      child.kill('SIGKILL')
      throw new Error(
        `app did not come up within ${timeoutMs} ms (no lockfile + debug port) — log: ${paths.logFile}`,
      )
    }
    await sleep(POLL_MS)
  }
}

/**
 * Quit the instance in `supportDir` and wait until everything it ran is gone
 * (see the header). `appPid` overrides the lockfile's pid. Returns what was
 * recorded, what had to be SIGKILLed, what survived, what run/pids.json names
 * afterwards (`pidsLeft`, null = no file), and whether the debug port named in
 * its DevToolsActivePort still answers.
 */
export async function teardownInstance(
  supportDir = DEFAULT_DIR,
  { appPid, appCommand, deadlineMs = 15_000 } = {},
) {
  const paths = instancePaths(supportDir)
  const lock = await readJson(paths.lockfile)
  const lockPid = Number.isInteger(lock?.pid) ? lock.pid : null
  const pid = appPid ?? lockPid ?? (await singletonLockPid(paths.singletonLock))
  const recorded = []
  const seen = new Set()
  const notes = []
  let app = null
  if (pid === null || !pidAlive(pid)) {
    notes.push(`no app instance running in ${paths.supportDir}`)
  } else {
    const command = await commandOf(pid)
    seen.add(pid) // recorded below only if it is this app; never signalled otherwise
    if (command === null || !command.includes(appCommand ?? electronBinary())) {
      notes.push(
        `pid ${pid} (${command ?? 'gone'}) is alive but is not this app — a reused pid? Not signalling it`,
      )
    } else {
      app = pid
      recorded.push({ pid, role: 'app', command })
      // The tree under the app, level by level: helpers, sclang, sclang's scsynth.
      for (let frontier = [pid]; frontier.length > 0; ) {
        const next = []
        for (const parent of frontier) {
          for (const child of await childrenOf(parent)) {
            if (seen.has(child)) continue
            seen.add(child)
            const childCommand = await commandOf(child)
            if (childCommand === null) continue
            recorded.push({ pid: child, role: `under pid ${parent}`, command: childCommand })
            next.push(child)
          }
        }
        frontier = next
      }
    }
  }
  // pids.json's sclang/scsynth — even with no app: one that crashed left them
  // running, and nothing else will stop them. A pid there that is no longer the
  // SC it recorded was reused, and is never signalled.
  const sc = await readPidsFile(paths.pidsFile)
  for (const role of ['sclang', 'scsynth']) {
    const scPid = sc?.pids[role]
    if (!Number.isInteger(scPid) || scPid <= 0 || seen.has(scPid) || !pidAlive(scPid)) continue
    seen.add(scPid)
    const listed = await listedScProcess(scPid, role, sc.writtenMs)
    if (listed === null) continue // gone
    if (listed.notSc) {
      notes.push(
        `pids.json's ${role} pid ${scPid} (${listed.command}) ${listed.notSc} — a reused pid? Not signalling it`,
      )
      continue
    }
    recorded.push({ pid: scPid, role: `${role} (pids.json)`, command: listed.command })
  }
  if (app === null && recorded.length > 0) {
    notes.push(`stopping the ${recorded.length} SC process(es) it left running (pids.json)`)
  }

  if (app !== null) {
    signal(app, 'SIGTERM') // graceful: SC disposed, lockfile + pids.json removed, debug port closed
    notes.push(`quit app pid ${app} and ${recorded.length - 1} process(es) it ran`)
  } else {
    for (const entry of recorded) signal(entry.pid, 'SIGTERM')
  }
  const stillAlive = await untilGone(recorded, deadlineMs)
  const killed = []
  for (const entry of stillAlive) {
    // Same command line = still the process we recorded, not a reused pid.
    if ((await commandOf(entry.pid)) === entry.command && signal(entry.pid, 'SIGKILL')) {
      killed.push(entry.pid)
    }
  }
  const leftovers = await untilGone(
    stillAlive.filter((entry) => killed.includes(entry.pid)),
    KILL_GRACE_MS,
  )
  const pids = await settlePidsFile(
    paths.pidsFile,
    app !== null && leftovers.some((entry) => entry.pid === app),
  )
  if (pids.note) notes.push(pids.note)
  // An SC pids.json still names after the quit (e.g. written mid-boot, after the
  // recording, so never stopped) is alive: never report "all gone" over it.
  for (const entry of pids.stillRunning) {
    if (!leftovers.some((left) => left.pid === entry.pid)) leftovers.push(entry)
  }
  return {
    appPid: app,
    recorded,
    killed,
    leftovers,
    pidsLeft: pids.left,
    debugPortOpen: await debugPortOpen(paths),
    note: notes.join('; '),
  }
}

/**
 * run/pids.json once its app is gone. The next SC boot SIGKILLs a pid named
 * there once it has checked that the pid still runs that SC binary and started
 * no later than the file was written (session.ts killStalePids / isOurScProcess).
 * That start time counts whole seconds, so a pid that was stopped (or was never
 * SC) still must not stay listed for another process to reuse. Re-read
 * here, not reused from before the quit: a mid-boot app may have written a
 * fresh scsynth pid since. Kept: each pid that is still the SC it recorded
 * (listedScProcess; the next boot reaps it), also returned in `stillRunning` —
 * a live SC teardown must report. Nothing kept: the file is removed. While the
 * app that owns it is still alive, it is left to that app.
 */
async function settlePidsFile(file, appStillAlive) {
  const read = await readPidsFile(file)
  if (read === null) return { left: null, stillRunning: [], note: null }
  const { pids, writtenMs } = read
  if (appStillAlive) {
    return { left: pids, stillRunning: [], note: 'left run/pids.json to the app, still running' }
  }
  const left = { sclang: null, scsynth: null }
  const stillRunning = []
  for (const role of ['sclang', 'scsynth']) {
    const pid = pids[role]
    if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) continue
    const listed = await listedScProcess(pid, role, writtenMs)
    if (listed === null || listed.notSc) continue
    left[role] = pid
    stillRunning.push({ pid, role: `${role} (pids.json, after the quit)`, command: listed.command })
  }
  if (stillRunning.length === 0) {
    await rm(file, { force: true })
    return {
      left: null,
      stillRunning,
      note: 'removed run/pids.json (no pid it named still runs SC)',
    }
  }
  await writeFile(file, JSON.stringify(left), 'utf8')
  const kept = ['sclang', 'scsynth'].filter((role) => left[role] !== null)
  return {
    left,
    stillRunning,
    note: `rewrote run/pids.json to the SC still running (${kept.map((role) => `${role} ${left[role]}`).join(', ')}) — the next SC boot reaps it`,
  }
}

/**
 * run/pids.json and when it was last written (its mtime, ms), or null. Read
 * first, stat second: a rewrite in between only makes the mtime later than
 * what was read, so a pid it names never looks started after its own write.
 */
async function readPidsFile(file) {
  const pids = await readJson(file)
  if (pids === null || typeof pids !== 'object') return null
  const info = await stat(file).catch(() => null)
  return { pids, writtenMs: info?.mtimeMs ?? null }
}

/**
 * Is live `pid`, listed in pids.json as `role`, still the SC process it
 * recorded? Null once it is gone; otherwise its command line, plus `notSc` (why
 * not) unless it is:
 * - its executable (argv[0], `ps -o comm=`) is SC's `role` binary — the
 *   arguments never count, so `vim …/notes/scsynth` is not scsynth;
 * - and it started no later than pids.json was last written (`writtenMs`): a
 *   pid reused since — even by another app's or agent's sclang/scsynth, the
 *   same binary — started after it. `ps -o lstart=` has whole seconds, floored,
 *   so a process that started before the write always passes; one that started
 *   later in the write's own second does too. A start time that can't be read
 *   counts as passing: wrongly calling a crashed app's SC "not SC" leaves it
 *   running and drops it from pids.json, with no record left to find it by.
 */
async function listedScProcess(pid, role, writtenMs) {
  const [command, executable, startedMs] = await Promise.all([
    commandOf(pid),
    executableOf(pid),
    startTimeOf(pid),
  ])
  if (command === null || executable === null) return null
  if (!isScExecutable(executable, role)) {
    return { command, notSc: `is not sclang/scsynth any more (its executable is ${executable})` }
  }
  if (writtenMs !== null && startedMs !== null && startedMs > writtenMs) {
    return {
      command,
      notSc: `started after pids.json was written (${new Date(startedMs).toISOString()} > ${new Date(writtenMs).toISOString()})`,
    }
  }
  return { command }
}

/**
 * SIGKILL each recorded SC process that is still the one it was recorded as.
 * Each entry is `{ pid, role, learnedMs }`: a sclang or scsynth pid, and when
 * it was learned (found under its app, or read from pids.json — then its
 * mtime). listedScProcess decides: its executable must still be `role`'s
 * binary, and it must have started no later than `learnedMs`. A pid ≤ 1, a
 * pid gone, or one reused since (another binary, or a later start) is never
 * signalled. Resolves with the entries that were still that SC (and SIGKILLed).
 */
export async function killRecordedSc(entries) {
  const killed = []
  for (const entry of entries) {
    const { pid, role, learnedMs } = entry
    if (!Number.isInteger(pid) || pid <= 1 || !pidAlive(pid)) continue
    const listed = await listedScProcess(pid, role, learnedMs)
    if (listed === null || listed.notSc) continue
    signal(pid, 'SIGKILL')
    killed.push(entry)
  }
  return killed
}

/**
 * Is `executable` (a process's argv[0]) SuperCollider's `role` binary — a path
 * ending in `/sclang` or `/scsynth`, or the bare name (launched from PATH)?
 * E.g. `…/MacOS/sclang`, `…/Resources/../Resources/scsynth`.
 */
export function isScExecutable(executable, role) {
  return executable === role || executable.endsWith(`/${role}`)
}

/** Is `pid` this app: does its command line contain `appCommand` (default: our Electron)? */
async function isThisApp(pid, appCommand) {
  const command = await commandOf(pid)
  return command?.includes(appCommand ?? electronBinary()) === true
}

/** A live pid's full command line, or null. */
async function commandOf(pid) {
  try {
    const { stdout } = await run('ps', ['-p', String(pid), '-o', 'command='])
    return stdout.trim() || null
  } catch {
    return null // ps exits 1 for a pid that is gone
  }
}

/**
 * A live pid's argv[0] — what macOS `ps -o comm=` prints, whole, spaces and
 * all (Linux prints the bare name) — or null.
 */
async function executableOf(pid) {
  try {
    const { stdout } = await run('ps', ['-p', String(pid), '-o', 'comm='])
    return stdout.trim() || null
  } catch {
    return null
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * When a live pid started (ms since the epoch, whole seconds), or null. `ps -o
 * lstart=` in the C locale and UTC: one fixed format ("Thu Oct  1 18:45:17
 * 2026"), no daylight-saving hour that could read twice.
 */
async function startTimeOf(pid) {
  try {
    const { stdout } = await run('ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    })
    const match = /^\w{3} (\w{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(stdout.trim())
    const month = match ? MONTHS.indexOf(match[1]) : -1
    if (!match || month < 0) return null
    const [, , day, hours, minutes, seconds, year] = match.map(Number)
    return Date.UTC(year, month, day, hours, minutes, seconds)
  } catch {
    return null
  }
}

/** `pgrep -P`: the direct children of `pid`. */
async function childrenOf(pid) {
  try {
    const { stdout } = await run('pgrep', ['-P', String(pid)])
    return stdout.split('\n').filter(Boolean).map(Number)
  } catch {
    return [] // pgrep exits 1 when there are none
  }
}

/** Chromium's SingletonLock is a symlink to "<host>-<pid>". */
async function singletonLockPid(path) {
  const target = await readlink(path).catch(() => null)
  const match = target === null ? null : /-(\d+)$/.exec(target)
  return match ? Number(match[1]) : null
}

function signal(pid, name) {
  // ≤ 1 would signal a process group (0) or every process we own (-1).
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, name)
    return true
  } catch {
    return false
  }
}

/** Poll `kill -0` until every entry's pid is gone or `ms` passes; the ones still alive. */
async function untilGone(entries, ms) {
  const deadline = Date.now() + ms
  for (;;) {
    const alive = entries.filter((entry) => pidAlive(entry.pid))
    if (alive.length === 0 || Date.now() >= deadline) return alive
    await sleep(POLL_MS)
  }
}

/** Does the debug port in the instance's DevToolsActivePort still answer? null = no port file. */
async function debugPortOpen(paths) {
  const port = await readPort(paths.portFile)
  if (port === null) return null
  return fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(1_000),
  }).then(
    () => true,
    () => false,
  )
}

async function readPort(file) {
  const text = await readFile(file, 'utf8').catch(() => '')
  const port = Number(text.split('\n')[0])
  return text && Number.isInteger(port) && port > 0 ? port : null
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

const USAGE = `usage: node scripts/app-instance.mjs launch [dir] | teardown [dir]
  dir defaults to .run/app (a hermetic USYN_APP_SUPPORT_DIR)`

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, dirArg, ...extra] = argv
  if (!['launch', 'teardown'].includes(command) || extra.length > 0) {
    console.error(USAGE)
    return 2
  }
  const supportDir = dirArg ? resolve(dirArg) : DEFAULT_DIR
  const shown = relative(process.cwd(), supportDir) || '.'
  try {
    if (command === 'launch') {
      const instance = await launchInstance({ supportDir, env, detached: true })
      console.log(
        `[app-instance] launched app pid ${instance.pid}, debug port ${instance.port}, log ${relative(process.cwd(), instance.logFile)}`,
      )
      console.log(
        `[app-instance] drive it: USYN_APP_SUPPORT_DIR=${shown} node scripts/app-driver.mjs <command>`,
      )
      return 0
    }
    const result = await teardownInstance(supportDir)
    console.log(`[app-instance] ${result.note}`)
    for (const entry of result.recorded) {
      const short = entry.command.replaceAll(`${repoRoot}/`, './')
      const command = short.length > 160 ? `${short.slice(0, 159)}…` : short
      console.log(`[app-instance]   pid ${entry.pid} (${entry.role}): ${command}`)
    }
    if (result.killed.length > 0) {
      console.log(`[app-instance] SIGKILLed what outlived the quit: ${result.killed.join(', ')}`)
    }
    if (result.debugPortOpen) console.error('[app-instance] its debug port still answers')
    if (result.leftovers.length > 0) {
      console.error(
        `[app-instance] STILL ALIVE: ${result.leftovers.map((entry) => entry.pid).join(', ')}`,
      )
      return 1
    }
    if (result.recorded.length > 0) console.log('[app-instance] every recorded pid is gone')
    return result.debugPortOpen ? 1 : 0
  } catch (err) {
    console.error(`[app-instance] ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
