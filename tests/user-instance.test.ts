import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { besideUserInstance, snapshotInstance } from '../scripts/user-instance.mjs'

let dir: string
let lockfile: string
const children: ChildProcess[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-user-instance-'))
  lockfile = join(dir, 'control.json')
})

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  await rm(dir, { recursive: true, force: true })
})

/** A live process standing in for the user's app, killable on demand. */
function liveProcess(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  children.push(child)
  return child
}

async function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => child.once('exit', resolve))
}

/** The pid of a process that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await exited(child)
  return child.pid as number
}

async function writeLock(pid: number): Promise<void> {
  await writeFile(lockfile, JSON.stringify({ pid, port: 7770, token: 't' }), 'utf8')
}

describe('besideUserInstance', () => {
  it('is NOT exercised — never ok — when there is no user lockfile', async () => {
    const before = await snapshotInstance(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toEqual({
      status: 'not-exercised',
      detail: `no user instance (no ${lockfile})`,
    })
  })

  it("is NOT exercised when the lockfile is stale (its pid is dead) — a crashed app's leftover", async () => {
    const pid = await deadPid()
    await writeLock(pid)
    const before = await snapshotInstance(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toEqual({
      status: 'not-exercised',
      detail: `no live user instance (stale lockfile: pid ${pid} is dead)`,
    })
  })

  it('is ok when the live instance is still alive and its lockfile untouched', async () => {
    const user = liveProcess()
    await writeLock(user.pid as number)
    const before = await snapshotInstance(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toEqual({
      status: 'ok',
      detail: `ran beside live user instance pid ${user.pid}: still alive, control.json unchanged`,
    })
  })

  it('fails when the user instance died during the run', async () => {
    const user = liveProcess()
    await writeLock(user.pid as number)
    const before = await snapshotInstance(lockfile)
    user.kill('SIGKILL')
    await exited(user)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(`pid ${user.pid} is gone`),
    })
  })

  it('fails when the run rewrote the user lockfile, even with identical content', async () => {
    const user = liveProcess()
    await writeLock(user.pid as number)
    const before = await snapshotInstance(lockfile)
    await writeLock(user.pid as number)
    const later = new Date(Date.now() + 5_000)
    await utimes(lockfile, later, later)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('control.json changed'),
    })
  })

  it('fails when the run removed the user lockfile', async () => {
    const user = liveProcess()
    await writeLock(user.pid as number)
    const before = await snapshotInstance(lockfile)
    await rm(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('control.json changed'),
    })
  })
})
