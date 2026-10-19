import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processStartMs } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { headlessRunDirName } from './paths.js'
import { reapDeadHeadlessRunDirs } from './run-dirs.js'

/**
 * Startup reaping of headless run dirs (#40) on a temp support dir, CI-safe
 * (no SC). "Another MCP" is a run dir this test lays out; its leftover scsynth
 * is a node process run through a symlink named `scsynth`, so `ps` names it
 * so. Every real signal is watched, and reaches only that leftover.
 */

let dir: string
let supportDir: string
const children: ChildProcess[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-run-dirs-'))
  supportDir = join(dir, 'support')
  await mkdir(supportDir)
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const child of children.splice(0)) child.kill('SIGKILL')
  await rm(dir, { recursive: true, force: true })
})

/** A pid no process has any more: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (typeof child.pid !== 'number') throw new Error('could not spawn a child')
  return child.pid
}

function track(child: ChildProcess): ChildProcess {
  children.push(child)
  return child
}

/** A live process whose executable is named `scsynth`. */
async function fakeScsynth(): Promise<ChildProcess> {
  const bin = join(dir, 'bin')
  await mkdir(bin, { recursive: true })
  const path = join(bin, 'scsynth')
  await symlink(process.execPath, path)
  return track(spawn(path, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' }))
}

async function runDir(
  name: string,
  files: { lock?: Record<string, unknown>; pids?: Record<string, number | null> } = {},
): Promise<string> {
  const path = join(supportDir, name)
  await mkdir(join(path, 'sclang-home'), { recursive: true })
  await writeFile(join(path, 'eval.scd'), '1 + 1')
  if (files.lock) await writeFile(join(path, 'session.lock'), JSON.stringify(files.lock))
  if (files.pids) await writeFile(join(path, 'pids.json'), JSON.stringify(files.pids))
  return path
}

/** Real signals sent (signal 0, the liveness probe, aside); only `allowed` pids receive them. */
function guardKills(allowed: ReadonlySet<number>): [number, string | number | undefined][] {
  const realKill = process.kill.bind(process)
  const signalled: [number, string | number | undefined][] = []
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0) return realKill(pid, 0)
    signalled.push([pid, signal])
    return allowed.has(pid) ? realKill(pid, signal) : true
  })
  return signalled
}

async function exited(child: ChildProcess): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 100))
  return child.exitCode !== null || child.signalCode !== null
}

describe('reapDeadHeadlessRunDirs (#40)', () => {
  it('removes only the run dirs of MCPs that are gone, after their leftover scsynth — never this MCP’s, a live one’s or the app’s', async () => {
    const leftover = await fakeScsynth()
    const crashed = deadPid()
    const crashedDir = await runDir(headlessRunDirName(crashed), {
      lock: { pid: crashed, nonce: 'crashed', startedMs: 1_000 },
      pids: { sclang: null, scsynth: leftover.pid as number },
    })
    const live = track(spawn('sleep', ['30'], { stdio: 'ignore' }))
    const livePid = live.pid as number
    const liveDir = await runDir(headlessRunDirName(livePid), {
      lock: { pid: livePid, nonce: 'live', startedMs: await processStartMs(livePid) },
    })
    const mine = await runDir(headlessRunDirName(process.pid))
    // The app's run dir: a dead lock, but never a headless MCP's to reap.
    const app = await runDir('run', { lock: { pid: deadPid(), nonce: 'app' } })
    const notOurs = await runDir('run-mcp-notapid')
    const target = await runDir('elsewhere')
    await symlink(target, join(supportDir, headlessRunDirName(deadPid())))
    await writeFile(join(supportDir, headlessRunDirName(deadPid())), 'a file, not a dir')
    const signalled = guardKills(new Set([leftover.pid as number]))

    expect(await reapDeadHeadlessRunDirs(supportDir)).toEqual([crashedDir])
    expect(signalled).toEqual([[leftover.pid, 'SIGKILL']])
    expect(await exited(leftover)).toBe(true)
    expect(await exited(live)).toBe(false)
    expect(existsSync(crashedDir)).toBe(false)
    for (const kept of [liveDir, mine, app, notOurs, target]) expect(existsSync(kept)).toBe(true)
    expect(await readdir(target)).toEqual(['eval.scd', 'sclang-home']) // the symlink was not followed
  })

  it('removes the run-mcp every MCP shared before #40 once its session is provably gone', async () => {
    const shared = await runDir('run-mcp', { lock: { pid: deadPid(), nonce: 'old' } })
    const signalled = guardKills(new Set())
    expect(await reapDeadHeadlessRunDirs(supportDir)).toEqual([shared])
    expect(signalled).toEqual([])
  })

  it('finds nothing to do in a support dir that does not exist yet', async () => {
    expect(await reapDeadHeadlessRunDirs(join(dir, 'missing'))).toEqual([])
  })
})
