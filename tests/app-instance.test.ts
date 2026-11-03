import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  InstanceBusyError,
  instancePaths,
  isScExecutable,
  killRecordedSc,
  launchInstance,
  liveInstance,
  teardownInstance,
} from '../scripts/app-instance.mjs'

const run = promisify(execFile)
const instanceCli = join(dirname(fileURLToPath(import.meta.url)), '../scripts/app-instance.mjs')

let dir: string
let supportDir: string
const spawned: ChildProcess[] = []
const extraPids: number[] = []
const servers: WebSocketServer[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-app-instance-'))
  supportDir = join(dir, 'support')
})

afterEach(async () => {
  for (const child of spawned.splice(0)) child.kill('SIGKILL')
  for (const pid of extraPids.splice(0)) killQuietly(pid)
  for (const wss of servers.splice(0)) {
    for (const client of wss.clients) client.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }
  await rm(dir, { recursive: true, force: true })
})

function killQuietly(pid: number): void {
  // A pid file read before its write lands is '' → 0: kill(0) is our process
  // group and kill(-1) every process the user owns, never one stray child.
  if (!Number.isInteger(pid) || pid <= 1) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* already gone */
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms} ms`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * Stands in for Electron: writes the hermetic port file and control lockfile the
 * way the app does (lockfile pid = itself), then idles until SIGTERM. With
 * FAKE_APP_MODE=quit it exits at once, as an app that lost the single-instance lock.
 */
async function fakeElectron(): Promise<string> {
  const path = join(dir, 'fake-electron.mjs')
  await writeFile(
    path,
    `import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
if (process.env.FAKE_APP_MODE === 'quit') process.exit(0)
const dir = process.env.USYN_APP_SUPPORT_DIR
mkdirSync(join(dir, 'electron'), { recursive: true })
mkdirSync(join(dir, 'run'), { recursive: true })
writeFileSync(join(dir, 'electron/DevToolsActivePort'), '45678\\n/devtools/browser/fake\\n')
writeFileSync(join(dir, 'run/control.json'), JSON.stringify({ pid: process.pid, port: 1, token: 'fake-token', startedAt: '', version: 1, noAutoboot: process.env.USYN_NO_AUTOBOOT ?? null, testAudioDevice: process.env.USYN_TEST_AUDIO_DEVICE ?? null, args: process.argv.slice(2) }))
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
    'utf8',
  )
  return path
}

/**
 * `<dir>/bin/sclang` and `<dir>/bin/scsynth`: Node under SC's executable names,
 * so `ps -o command=` reads `…/bin/sclang …` the way it reads
 * `…/MacOS/sclang -D …` for the real one.
 */
async function scBinaries(): Promise<string> {
  const bin = join(dir, 'bin')
  if (!existsSync(bin)) {
    await mkdir(bin)
    for (const role of ['sclang', 'scsynth']) await symlink(process.execPath, join(bin, role))
  }
  return bin
}

/**
 * A process tree like the app's mid-boot: app → "sclang" → "scsynth" (each run
 * as `<bin>/<role>`), each writing <dir>/<role>.pid when up. On SIGTERM the
 * app stops its children (FAKE_TREE_MODE=graceful, slowly, like a real
 * dispose), exits leaving them orphaned (orphan), or ignores it (stuck: only
 * SIGKILL ends it). With FAKE_LATE_PIDS set, the app first writes that JSON to
 * FAKE_PIDS_FILE — a pids.json that changed after teardown read it. With
 * FAKE_PID_LAG_MS set, each pid file is created empty and filled that much
 * later — the window a reader can land in (#40's flake, read as 0).
 */
async function fakeAppTree(): Promise<string> {
  const path = join(dir, 'fake-app-tree.cjs')
  const bin = await scBinaries()
  await writeFile(
    path,
    `const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const role = process.argv[2] ?? 'app'
const out = process.env.FAKE_TREE_DIR
const next = { app: 'sclang', sclang: 'scsynth' }[role]
const child = next ? spawn(join(${JSON.stringify(bin)}, next), [__filename, next], { stdio: 'ignore' }) : null
const pidFile = join(out, role + '.pid')
const lag = Number(process.env.FAKE_PID_LAG_MS || 0)
if (lag > 0) {
  writeFileSync(pidFile, '')
  setTimeout(() => writeFileSync(pidFile, String(process.pid)), lag)
} else {
  writeFileSync(pidFile, String(process.pid))
}
process.on('SIGTERM', () => {
  if (role === 'app' && process.env.FAKE_TREE_MODE === 'stuck') return
  if (role === 'app' && process.env.FAKE_LATE_PIDS) {
    writeFileSync(process.env.FAKE_PIDS_FILE, process.env.FAKE_LATE_PIDS)
  }
  if (role === 'app' && process.env.FAKE_TREE_MODE === 'orphan') process.exit(0)
  const delay = role === 'app' ? 300 : 0
  setTimeout(() => {
    child?.kill('SIGTERM')
    setTimeout(() => process.exit(0), 50)
  }, delay)
})
setInterval(() => {}, 1000)
`,
    'utf8',
  )
  return path
}

/**
 * The pid in `path` once it has landed: a file can exist before its content
 * does (created, then written), and an empty one read as a pid is 0 (#40).
 * Bounded by waitFor's deadline.
 */
async function readPidFile(path: string): Promise<number> {
  let pid = 0
  await waitFor(async () => {
    const text = await readFile(path, 'utf8').catch(() => '')
    pid = Number(text)
    return Number.isInteger(pid) && pid > 1
  })
  return pid
}

async function startTree(
  mode: 'graceful' | 'orphan' | 'stuck',
  latePids?: { sclang: number | null; scsynth: number | null },
  pidLagMs = 0,
) {
  const script = await fakeAppTree()
  const app = spawn(process.execPath, [script], {
    stdio: 'ignore',
    env: {
      ...process.env,
      FAKE_TREE_DIR: dir,
      FAKE_TREE_MODE: mode,
      FAKE_PIDS_FILE: instancePaths(supportDir).pidsFile,
      FAKE_LATE_PIDS: latePids ? JSON.stringify(latePids) : '',
      FAKE_PID_LAG_MS: String(pidLagMs),
    },
  })
  spawned.push(app)
  const tree = {
    app: app.pid as number,
    sclang: await readPidFile(join(dir, 'sclang.pid')),
    scsynth: await readPidFile(join(dir, 'scsynth.pid')),
  }
  extraPids.push(tree.sclang, tree.scsynth)
  return { script, tree }
}

/** run/pids.json as the next SC boot will read it (it SIGKILLs every live pid named), or null. */
async function pidsFileNow(): Promise<unknown> {
  const { pidsFile } = instancePaths(supportDir)
  return existsSync(pidsFile) ? JSON.parse(await readFile(pidsFile, 'utf8')) : null
}

async function writePids(pids: { sclang: number | null; scsynth: number | null }): Promise<void> {
  const { runDir, pidsFile } = instancePaths(supportDir)
  await mkdir(runDir, { recursive: true })
  await writeFile(pidsFile, JSON.stringify(pids))
}

async function writeControl(pid: number, port = 1, token = 'tok-tok-tok'): Promise<void> {
  const { runDir, lockfile } = instancePaths(supportDir)
  await mkdir(runDir, { recursive: true })
  await writeFile(lockfile, JSON.stringify({ pid, port, token, startedAt: '', version: 1 }))
}

/** An app control server that answers an authenticated status call, like the real one. */
async function answeringControlServer(token: string): Promise<number> {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (info: { origin?: string; req: IncomingMessage }) =>
      info.req.headers['x-usyn-token'] === token,
  })
  servers.push(wss)
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  wss.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const { id } = JSON.parse(String(raw))
      ws.send(JSON.stringify({ id, result: { sessionState: 'off' } }))
    }),
  )
  return (wss.address() as AddressInfo).port
}

/**
 * An sclang/scsynth (by its executable name) that a crashed app left running.
 * `ignoreTerm`: only SIGKILL ends it. Resolves once it is up (handler installed).
 */
async function leftBehind(role: 'sclang' | 'scsynth', ignoreTerm = false): Promise<ChildProcess> {
  const code = `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''} setInterval(() => {}, 1000); console.log('up')`
  const child = spawn(join(await scBinaries(), role), ['-e', code], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  spawned.push(child)
  await new Promise((resolve) => child.stdout?.once('data', resolve))
  return child
}

/** Reaped by Node: a zombie still answers `kill -0`, so ask Node instead. */
function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** A pid that was this dir's app and has since exited. */
async function deadAppPid(): Promise<number> {
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((resolve) => gone.once('exit', resolve))
  return gone.pid as number
}

/** An idle Node process; `args` only show in its command line (`node -e … <args>`). */
function idle(args: string[] = []): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], {
    stdio: 'ignore',
  })
  spawned.push(child)
  return child
}

/**
 * Not SC, though its command line names SC binaries: Node whose arguments are
 * paths ending in /sclang and /scsynth (`vim …/notes/scsynth`, `codesign -dv
 * …/Resources/scsynth`). Resolves once each is up.
 */
async function scLookalikes(): Promise<{ sclang: ChildProcess; scsynth: ChildProcess }> {
  const lookalikes = {
    sclang: idle([join(dir, 'MacOS', 'sclang'), '-D']),
    scsynth: idle([join(dir, 'notes', 'scsynth')]),
  }
  for (const [role, child] of Object.entries(lookalikes)) {
    await waitFor(async () => {
      const { stdout } = await run('ps', ['-p', String(child.pid), '-o', 'command=']).catch(() => ({
        stdout: '',
      }))
      return stdout.includes(`/${role}`)
    })
  }
  return lookalikes
}

describe('liveInstance', () => {
  it('is null for a dir with no instance, or only a dead one', async () => {
    expect(await liveInstance(supportDir)).toBeNull()
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await new Promise((resolve) => gone.once('exit', resolve))
    await writeControl(gone.pid as number)
    expect(await liveInstance(supportDir)).toBeNull()
  })

  it('finds an instance whose control lockfile names an app that answers', async () => {
    const app = idle()
    await writeControl(app.pid as number, await answeringControlServer('tok-tok-tok'))
    expect(await liveInstance(supportDir)).toEqual({ pid: app.pid, via: 'control.json' })
  })

  it('finds an instance still starting up by its Electron SingletonLock (no lockfile yet)', async () => {
    const app = idle()
    const { electronDir, singletonLock } = instancePaths(supportDir)
    await mkdir(electronDir, { recursive: true })
    await symlink(`${hostname()}-${app.pid}`, singletonLock)
    // Identified by its command line: here the app "is" node.
    expect(await liveInstance(supportDir, { appCommand: process.execPath })).toEqual({
      pid: app.pid,
      via: 'SingletonLock',
    })
    // A live pid that isn't this app (e.g. reused) does not count.
    expect(await liveInstance(supportDir, { appCommand: '/not/this/app' })).toBeNull()
  })
})

describe('launchInstance', () => {
  it('refuses a dir that holds a live instance — before touching its port file or spawning', async () => {
    const app = idle()
    await writeControl(app.pid as number, await answeringControlServer('tok-tok-tok'))
    const { electronDir, portFile } = instancePaths(supportDir)
    await mkdir(electronDir, { recursive: true })
    await writeFile(portFile, '12345\n')
    const marker = join(dir, 'spawned')

    const launch = launchInstance({
      supportDir,
      executable: '/bin/sh',
      appDir: '-c',
      args: [`touch ${marker}`],
    })
    await expect(launch).rejects.toBeInstanceOf(InstanceBusyError)
    await expect(launch).rejects.toThrow(`already holds a live app instance (pid ${app.pid}`)
    expect(await readFile(portFile, 'utf8')).toBe('12345\n')
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(supportDir, 'settings.json'))).toBe(false)
    expect(alive(app.pid as number)).toBe(true)
  })

  it('launches into a free dir: clears a stale port file, waits for its lockfile and port, silences autoboot', async () => {
    const { electronDir, portFile } = instancePaths(supportDir)
    await mkdir(electronDir, { recursive: true })
    await writeFile(portFile, '11111\n') // left behind by a quit instance
    const { USYN_NO_AUTOBOOT: _unset, ...env } = process.env

    const instance = await launchInstance({
      supportDir,
      executable: process.execPath,
      appDir: await fakeElectron(),
      env,
    })
    spawned.push(instance.child)
    expect(instance.pid).toBe(instance.child.pid)
    expect(instance.port).toBe(45678)
    const lock = JSON.parse(await readFile(instancePaths(supportDir).lockfile, 'utf8'))
    expect(lock.pid).toBe(instance.pid)
    expect(lock.noAutoboot).toBe('1')
    expect(lock.args).toEqual(['--remote-debugging-port=0'])
    // #65, 65.7: SC on BlackHole 16ch, pinned in settings.json and for default-mode boots.
    expect(lock.testAudioDevice).toBe('BlackHole 16ch')
    expect(JSON.parse(await readFile(join(supportDir, 'settings.json'), 'utf8'))).toEqual({
      version: 1,
      audioOutput: 'BlackHole 16ch',
    })
  })

  it('pins settings.json to BlackHole 16ch on a relaunch, keeping the settings already there', async () => {
    await mkdir(supportDir, { recursive: true })
    const settingsFile = join(supportDir, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({ version: 1, qwertyOctave: 6, audioOutput: null }),
    )
    const instance = await launchInstance({
      supportDir,
      executable: process.execPath,
      appDir: await fakeElectron(),
    })
    spawned.push(instance.child)
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual({
      version: 1,
      qwertyOctave: 6,
      audioOutput: 'BlackHole 16ch',
    })
  })

  it('reports an instance that quits during launch (e.g. it lost the single-instance lock)', async () => {
    const launch = launchInstance({
      supportDir,
      executable: process.execPath,
      appDir: await fakeElectron(),
      env: { ...process.env, FAKE_APP_MODE: 'quit' },
      timeoutMs: 5_000,
    })
    await expect(launch).rejects.toThrow(/exited during launch \(code 0/)
  })
})

describe('the fake app tree (test harness)', () => {
  it('startTree reads each pid only once its content has landed, never an empty file as 0 (#40)', async () => {
    const { tree } = await startTree('graceful', undefined, 300)
    for (const pid of [tree.sclang, tree.scsynth]) {
      expect(pid).toBeGreaterThan(1)
      expect(alive(pid)).toBe(true)
    }
  })
})

describe('teardownInstance', () => {
  it('waits until every pid it recorded is gone — sclang and scsynth found via pgrep -P when there is no pids.json', async () => {
    const { script, tree } = await startTree('graceful')
    await writeControl(tree.app)

    const result = await teardownInstance(supportDir, { appCommand: script })
    expect(result.appPid).toBe(tree.app)
    expect(result.recorded.map((p: { pid: number }) => p.pid).sort()).toEqual(
      [tree.app, tree.sclang, tree.scsynth].sort(),
    )
    // Returned only once all were gone — the app took ~300 ms to stop its children.
    for (const pid of Object.values(tree)) expect(alive(pid)).toBe(false)
    expect(result.killed).toEqual([])
    expect(result.leftovers).toEqual([])
  })

  it('kills what the app left behind after its deadline, and says so', async () => {
    const { script, tree } = await startTree('orphan')
    await writeControl(tree.app)

    const result = await teardownInstance(supportDir, { appCommand: script, deadlineMs: 500 })
    expect(result.killed.sort()).toEqual([tree.sclang, tree.scsynth].sort())
    expect(result.leftovers).toEqual([])
    for (const pid of Object.values(tree)) expect(alive(pid)).toBe(false)
  })

  it('also records the SC pids in pids.json (a scsynth no longer under the app)', async () => {
    const { script, tree } = await startTree('graceful')
    const stray = spawn(join(await scBinaries(), 'scsynth'), [script, 'scsynth'], {
      stdio: 'ignore',
      env: { ...process.env, FAKE_TREE_DIR: join(dir, 'stray') },
    })
    await mkdir(join(dir, 'stray'))
    spawned.push(stray)
    await writeControl(tree.app)
    await writeFile(
      instancePaths(supportDir).pidsFile,
      JSON.stringify({ sclang: tree.sclang, scsynth: stray.pid }),
    )

    const result = await teardownInstance(supportDir, { appCommand: script, deadlineMs: 800 })
    expect(result.recorded).toContainEqual(
      expect.objectContaining({ pid: stray.pid, role: 'scsynth (pids.json)' }),
    )
    expect(result.killed).toEqual([stray.pid])
    expect(alive(stray.pid as number)).toBe(false)
  })

  it('never signals a lockfile pid that is not this app (a reused pid)', async () => {
    const stranger = idle()
    await writeControl(stranger.pid as number)
    const result = await teardownInstance(supportDir, { appCommand: '/not/this/app' })
    expect(result.appPid).toBeNull()
    expect(result.note).toMatch(new RegExp(`pid ${stranger.pid} .*not this app`))
    expect(alive(stranger.pid as number)).toBe(true)
  })

  it('stops the sclang/scsynth a crashed app left running (dead app pid, live pids.json)', async () => {
    await writeControl(await deadAppPid())
    const sclang = await leftBehind('sclang')
    const scsynth = await leftBehind('scsynth', true) // only SIGKILL ends it
    await writeFile(
      instancePaths(supportDir).pidsFile,
      JSON.stringify({ sclang: sclang.pid, scsynth: scsynth.pid }),
    )

    const result = await teardownInstance(supportDir, { deadlineMs: 500 })
    expect(result.appPid).toBeNull()
    expect(result.note).toMatch(/no app instance running/)
    expect(result.recorded).toEqual([
      expect.objectContaining({ pid: sclang.pid, role: 'sclang (pids.json)' }),
      expect.objectContaining({ pid: scsynth.pid, role: 'scsynth (pids.json)' }),
    ])
    expect(result.killed).toEqual([scsynth.pid]) // SIGTERM ended sclang; scsynth needed SIGKILL
    expect(result.leftovers).toEqual([])
    expect(exited(sclang)).toBe(true)
    expect(exited(scsynth)).toBe(true)
  })

  it('removes pids.json once the crashed app’s SC is gone — the next boot has no pid left to SIGKILL', async () => {
    await writeControl(await deadAppPid())
    const sclang = await leftBehind('sclang')
    const scsynth = await leftBehind('scsynth', true)
    await writePids({ sclang: sclang.pid as number, scsynth: scsynth.pid as number })

    const result = await teardownInstance(supportDir, { deadlineMs: 500 })
    expect(result.leftovers).toEqual([])
    // Left in place, it would name two freed pids: the next boot SIGKILLs whoever reuses them.
    expect(await pidsFileNow()).toBeNull()
    expect(result.pidsLeft).toBeNull()
    expect(result.note).toMatch(/removed run\/pids\.json/)
  })

  it('removes the pids.json an app SIGKILLed at the deadline left behind (its dispose never ran)', async () => {
    const { script, tree } = await startTree('stuck')
    await writeControl(tree.app)
    await writePids({ sclang: tree.sclang, scsynth: tree.scsynth })

    const result = await teardownInstance(supportDir, { appCommand: script, deadlineMs: 500 })
    expect(result.killed.sort()).toEqual([tree.app, tree.sclang, tree.scsynth].sort())
    expect(result.leftovers).toEqual([])
    expect(await pidsFileNow()).toBeNull()
  })

  it('keeps listing a live scsynth that pids.json gained after it was read (a mid-boot write), and reports it still alive', async () => {
    const late = await leftBehind('scsynth')
    const { script, tree } = await startTree('graceful', {
      sclang: null,
      scsynth: late.pid as number,
    })
    await writeControl(tree.app)
    // What teardown reads first: an sclang pid that is already gone.
    await writePids({ sclang: await deadAppPid(), scsynth: null })

    const result = await teardownInstance(supportDir, { appCommand: script, deadlineMs: 2_000 })
    // Re-read after the quit: the scsynth is still running, so its record stays accurate.
    expect(await pidsFileNow()).toEqual({ sclang: null, scsynth: late.pid })
    expect(result.pidsLeft).toEqual({ sclang: null, scsynth: late.pid })
    expect(exited(late)).toBe(false)
    // Teardown never recorded it, so it never stopped it: reported as still alive (CLI exit 1).
    expect(result.leftovers).toEqual([
      expect.objectContaining({ pid: late.pid, role: 'scsynth (pids.json, after the quit)' }),
    ])
  })

  it('removes a pids.json that names only pids already gone', async () => {
    await writeControl(await deadAppPid())
    await writePids({ sclang: await deadAppPid(), scsynth: await deadAppPid() })

    const result = await teardownInstance(supportDir, { deadlineMs: 300 })
    expect(result.recorded).toEqual([])
    expect(await pidsFileNow()).toBeNull()
  })

  it('never signals a lockfile pid that is not this app — but still stops pids.json’s SC', async () => {
    const stranger = idle()
    await writeControl(stranger.pid as number)
    const sclang = await leftBehind('sclang')
    await writeFile(
      instancePaths(supportDir).pidsFile,
      JSON.stringify({ sclang: sclang.pid, scsynth: null }),
    )

    const result = await teardownInstance(supportDir, { appCommand: '/not/this/app' })
    expect(result.note).toMatch(new RegExp(`pid ${stranger.pid} .*not this app`))
    expect(result.recorded.map((p: { pid: number }) => p.pid)).toEqual([sclang.pid])
    expect(result.leftovers).toEqual([])
    expect(exited(sclang)).toBe(true)
    expect(alive(stranger.pid as number)).toBe(true)
  })

  it('leaves alone a pids.json pid that is no longer sclang/scsynth (a reused pid) — and drops it from pids.json', async () => {
    await writeControl(await deadAppPid())
    const reused = idle()
    const scsynth = await leftBehind('scsynth')
    await writePids({ sclang: reused.pid as number, scsynth: scsynth.pid as number })

    const result = await teardownInstance(supportDir, { deadlineMs: 300 })
    expect(result.recorded.map((p: { pid: number }) => p.pid)).toEqual([scsynth.pid])
    expect(result.note).toMatch(new RegExp(`pid ${reused.pid} .*not sclang`))
    // Still listed, the next boot's stale-pid sweep would SIGKILL it.
    expect(await pidsFileNow()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(exited(reused)).toBe(false)
    expect(exited(scsynth)).toBe(true)
  })

  it('leaves alone a pids.json pid that only names sclang/scsynth in its arguments — its executable decides', async () => {
    await writeControl(await deadAppPid())
    const lookalikes = await scLookalikes()
    await writePids({
      sclang: lookalikes.sclang.pid as number,
      scsynth: lookalikes.scsynth.pid as number,
    })

    const result = await teardownInstance(supportDir, { deadlineMs: 300 })
    expect(result.recorded).toEqual([])
    expect(result.killed).toEqual([])
    for (const [role, child] of Object.entries(lookalikes)) {
      expect(result.note).toMatch(new RegExp(`${role} pid ${child.pid} .*not sclang/scsynth`))
    }
    // Still listed, the next boot's stale-pid sweep would SIGKILL them.
    expect(await pidsFileNow()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(exited(lookalikes.sclang)).toBe(false)
    expect(exited(lookalikes.scsynth)).toBe(false)
  })

  it('drops a lookalike pid that pids.json gained after it was read (a mid-boot write) — never kept for the next boot', async () => {
    const { scsynth: lookalike } = await scLookalikes()
    const { script, tree } = await startTree('graceful', {
      sclang: null,
      scsynth: lookalike.pid as number,
    })
    await writeControl(tree.app)

    const result = await teardownInstance(supportDir, { appCommand: script, deadlineMs: 2_000 })
    expect(await pidsFileNow()).toBeNull()
    expect(result.pidsLeft).toBeNull()
    expect(result.leftovers).toEqual([])
    expect(exited(lookalike)).toBe(false)
  })

  it('leaves alone a pids.json sclang/scsynth that started after pids.json was written (its pid reused by another SC)', async () => {
    await writeControl(await deadAppPid())
    // Another app's (or agent's) scsynth — the same binary — that took a freed pid.
    const other = await leftBehind('scsynth')
    await writePids({ sclang: null, scsynth: other.pid as number })
    const written = new Date(Date.now() - 60_000) // a minute before it started
    await utimes(instancePaths(supportDir).pidsFile, written, written)

    const result = await teardownInstance(supportDir, { deadlineMs: 300 })
    expect(result.recorded).toEqual([])
    expect(result.note).toMatch(
      new RegExp(`scsynth pid ${other.pid} .*started after pids\\.json was written`),
    )
    expect(await pidsFileNow()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(exited(other)).toBe(false)
  })

  it('reports an empty dir as nothing to tear down', async () => {
    const result = await teardownInstance(supportDir)
    expect(result).toMatchObject({ appPid: null, recorded: [], killed: [], leftovers: [] })
    expect(result.note).toMatch(/no app instance/)
  })
})

describe('killRecordedSc — what app-smoke’s waitGone SIGKILLs at its deadline (#40)', () => {
  /**
   * process.kill, watched: the liveness probe (signal 0) goes through; a real
   * signal is recorded and reaches only a pid in `allowed`, so a regression
   * fails here instead of killing what it names.
   */
  function guardKills(allowed: ReadonlySet<number>): [number, unknown][] {
    const realKill = process.kill.bind(process)
    const signalled: [number, unknown][] = []
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) return realKill(pid, 0)
      signalled.push([pid, signal])
      return allowed.has(pid) ? realKill(pid, signal) : true
    })
    restores.push(() => kill.mockRestore())
    return signalled
  }
  const restores: (() => void)[] = []
  afterEach(() => {
    for (const restore of restores.splice(0)) restore()
  })

  it('SIGKILLs a recorded scsynth that is still that scsynth', async () => {
    const scsynth = await leftBehind('scsynth')
    const pid = scsynth.pid as number
    const signalled = guardKills(new Set([pid]))

    const killed = await killRecordedSc([{ pid, role: 'scsynth', learnedMs: Date.now() }])
    expect(killed.map((entry: { pid: number }) => entry.pid)).toEqual([pid])
    expect(signalled).toEqual([[pid, 'SIGKILL']])
    await waitFor(() => exited(scsynth))
  })

  it('never signals a recorded pid that is no longer sclang/scsynth (reused by another binary)', async () => {
    const reused = idle()
    const lookalikes = await scLookalikes() // SC paths in their arguments only
    const signalled = guardKills(new Set())
    const now = Date.now()

    const killed = await killRecordedSc([
      { pid: reused.pid as number, role: 'scsynth', learnedMs: now },
      { pid: lookalikes.sclang.pid as number, role: 'sclang', learnedMs: now },
      { pid: lookalikes.scsynth.pid as number, role: 'scsynth', learnedMs: now },
    ])
    expect(killed).toEqual([])
    expect(signalled).toEqual([])
    for (const child of [reused, lookalikes.sclang, lookalikes.scsynth]) {
      expect(exited(child)).toBe(false)
    }
  })

  it('never signals a recorded pid now run by an SC that started after it was recorded (another session’s)', async () => {
    const other = await leftBehind('scsynth')
    const signalled = guardKills(new Set())

    const learnedMs = Date.now() - 60_000 // recorded a minute before this one started
    expect(
      await killRecordedSc([{ pid: other.pid as number, role: 'scsynth', learnedMs }]),
    ).toEqual([])
    expect(signalled).toEqual([])
    expect(exited(other)).toBe(false)
  })

  it('never signals a pid ≤ 1, or one that is gone', async () => {
    const signalled = guardKills(new Set())
    const now = Date.now()
    const entries = [-1, 0, 1, await deadAppPid()].map((pid) => ({
      pid,
      role: 'scsynth',
      learnedMs: now,
    }))
    expect(await killRecordedSc(entries)).toEqual([])
    expect(signalled).toEqual([])
  })
})

describe('isScExecutable', () => {
  // SC's own launches on macOS: sclang by its path, scsynth via OSXPlatform's
  // `exec '<Resources>/../Resources'/scsynth` (Server.program).
  it.each([
    ['sclang', '/Applications/SuperCollider.app/Contents/MacOS/sclang'],
    ['scsynth', '/Applications/SuperCollider.app/Contents/Resources/../Resources/scsynth'],
    ['scsynth', '/Applications/SuperCollider.app/Contents/Resources/scsynth'],
    ['sclang', '/Applications/Audio Tools/SuperCollider.app/Contents/MacOS/sclang'],
    ['scsynth', './scsynth'],
    ['scsynth', 'scsynth'], // launched from PATH; Linux ps's comm is the bare name
  ])('%s: %s is it', (role, executable) => {
    expect(isScExecutable(executable, role)).toBe(true)
  })

  it.each([
    ['scsynth', '/usr/bin/vim'],
    ['scsynth', '/usr/bin/codesign'],
    ['sclang', '/usr/bin/lldb'],
    ['scsynth', '/Applications/SuperCollider.app/Contents/MacOS/sclang'],
    ['scsynth', '/Applications/SuperCollider.app/Contents/Resources/scsynth-helper'],
    ['sclang', '/opt/sclang/bin/node'],
    ['scsynth', ''],
  ])('%s: %s is not', (role, executable) => {
    expect(isScExecutable(executable, role)).toBe(false)
  })
})

describe('app-instance CLI', () => {
  it('launch refuses a dir holding a live instance: exit 1, naming the pid', async () => {
    const app = idle()
    await writeControl(app.pid as number, await answeringControlServer('tok-tok-tok'))
    await expect(run('node', [instanceCli, 'launch', supportDir])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`already holds a live app instance (pid ${app.pid}`),
    })
  })

  it('teardown of a crashed app’s dir stops what it left running: exit 0, naming each pid', async () => {
    await writeControl(await deadAppPid())
    const scsynth = await leftBehind('scsynth')
    await writeFile(
      instancePaths(supportDir).pidsFile,
      JSON.stringify({ sclang: null, scsynth: scsynth.pid }),
    )
    const { stdout } = await run('node', [instanceCli, 'teardown', supportDir])
    expect(stdout).toContain(`pid ${scsynth.pid} (scsynth (pids.json))`)
    expect(stdout).toContain('every recorded pid is gone')
    expect(stdout).toContain('removed run/pids.json')
    expect(await pidsFileNow()).toBeNull()
    await waitFor(() => exited(scsynth))
  })

  it('teardown never signals a pids.json pid that only names scsynth in its arguments: exit 0, named as not SC', async () => {
    await writeControl(await deadAppPid())
    const { scsynth: lookalike } = await scLookalikes()
    await writePids({ sclang: null, scsynth: lookalike.pid as number })

    const { stdout } = await run('node', [instanceCli, 'teardown', supportDir])
    expect(stdout).toMatch(new RegExp(`scsynth pid ${lookalike.pid} .*not sclang/scsynth`))
    expect(stdout).not.toContain('stopping the')
    expect(stdout).toContain('removed run/pids.json')
    expect(await pidsFileNow()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(exited(lookalike)).toBe(false)
  })

  it('an unknown command exits 2 with usage', async () => {
    await expect(run('node', [instanceCli, 'dance'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('usage'),
    })
  })
})
