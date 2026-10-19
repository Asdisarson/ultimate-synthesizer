import { spawn, spawnSync } from 'node:child_process'
import { createSocket, type Socket } from 'node:dgram'
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processStartMs } from '../session.js'
import { holdFileLock } from '../util/file-lock.js'
import {
  defaultPortLeaseDir,
  isUdpPortFree,
  leaseFreeUdpPort,
  leaseUdpPort,
  type PortLease,
  preparePortLeaseDir,
} from './port-lease.js'

// The real home dir, which every other test file has stubbed to a temp dir
// (tests/setup/test-port-lease-dir.ts): the default derivation is tested on
// it. Nothing here leases in the default dir — only in dirs of the test's own.
vi.unmock('node:os')

/**
 * Port leases on a temp lease dir, CI-safe (no SC). "Another session" is a
 * lease this test takes, or a lock file it plants; "something bound" is a
 * socket it binds. The range is far from SuperCollider's ports, and drawn
 * afresh for every test (freePortRun): a fixed one collides with this file
 * running in another worktree at the same time.
 */

const RUN_LENGTH = 20

let START: number
let END: number
let dir: string
let leases: PortLease[]
let sockets: Socket[]

/**
 * The first of `count` consecutive ports that are all free right now, at a
 * random base below the OS's ephemeral range (49152 up, where every bind to
 * port 0 lands) and SuperCollider's (57110 up). leaseFreeUdpPort scans a range,
 * so port 0 alone can't give it one.
 */
async function freePortRun(count: number): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * 25_000)
    const ports = Array.from({ length: count }, (_, i) => base + i)
    if ((await Promise.all(ports.map(isUdpPortFree))).every(Boolean)) return base
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-port-lease-'))
  leases = []
  sockets = []
  START = await freePortRun(RUN_LENGTH)
  END = START + RUN_LENGTH - 1
})

afterEach(async () => {
  for (const lease of leases) await lease.release()
  for (const socket of sockets) await new Promise<void>((done) => socket.close(() => done()))
  await rm(dir, { recursive: true, force: true })
})

async function lease(start = START, end = END): Promise<PortLease> {
  const taken = await leaseFreeUdpPort(start, end, dir)
  leases.push(taken)
  return taken
}

function bind(port: number): Promise<void> {
  const socket = createSocket('udp4')
  sockets.push(socket)
  return new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(port, '127.0.0.1', () => resolve())
  })
}

/** A pid no process has any more: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (typeof child.pid !== 'number') throw new Error('could not spawn a child')
  return child.pid
}

describe('leaseFreeUdpPort', () => {
  it('skips a port another session leased though nothing is bound to it yet (its scsynth is still starting)', async () => {
    const first = await lease()
    const second = await lease()
    expect(second.port).not.toBe(first.port)
  })

  it('never hands the same port to sessions choosing at the same moment', async () => {
    const ports = (await Promise.all([lease(), lease(), lease(), lease()])).map((l) => l.port)
    expect(new Set(ports).size).toBe(4)
  })

  it('skips a port something else is bound to', async () => {
    await bind(START)
    expect((await lease()).port).toBe(START + 1)
  })

  it('a released port can be leased again', async () => {
    const first = await lease()
    await first.release()
    expect((await lease()).port).toBe(first.port)
  })

  it('takes over the lease of a session that died without releasing it', async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `udp-${START}.lock`), JSON.stringify({ pid: deadPid(), nonce: 'x' }))
    expect((await lease()).port).toBe(START)
  })

  it('takes over the lease of a session whose pid now names another process (reused after a crash or reboot, #40)', async () => {
    const reuser = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      const started = await processStartMs(reuser.pid as number)
      if (started === null) throw new Error('could not read the start time of the reuser')
      await writeFile(
        join(dir, `udp-${START}.lock`),
        JSON.stringify({ pid: reuser.pid, nonce: 'x', startedMs: started - 3_600_000 }),
      )
      expect((await lease()).port).toBe(START)
      expect(reuser.exitCode === null && reuser.signalCode === null).toBe(true)
    } finally {
      reuser.kill('SIGKILL')
    }
  })

  it('fails, naming the range, when every port is leased or bound', async () => {
    await bind(START)
    await lease(START, START + 1)
    await expect(lease(START, START + 1)).rejects.toThrow(
      `no free UDP port in ${START}..${START + 1}`,
    )
  })

  it('holds the lease until release: the lock file is gone after it', async () => {
    const taken = await lease()
    expect(await readdir(dir)).toEqual([`udp-${taken.port}.lock`])
    await taken.release()
    expect(await readdir(dir)).toEqual([])
  })
})

describe('leaseUdpPort (a port the caller chose)', () => {
  it('refuses a port another live session holds, naming its pid', async () => {
    const other = await holdFileLock(join(dir, `udp-${START}.lock`))
    if (!('held' in other)) throw new Error('could not plant the other lease')
    try {
      await expect(leaseUdpPort(START, dir)).rejects.toThrow(
        new RegExp(`UDP port ${START} is held by another session \\(pid ${process.pid}\\)`),
      )
    } finally {
      await other.held.release()
    }
  })

  it('takes a chosen port whatever is bound to it: the caller vouches for it', async () => {
    await bind(START)
    const taken = await leaseUdpPort(START, dir)
    leases.push(taken)
    expect(taken.port).toBe(START)
  })
})

describe('the lease dir: one per user, private, refused unless it still is (#40)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is the same dir whatever TMPDIR or HOME a session was started with — the passwd home, not $HOME', () => {
    vi.stubEnv('TMPDIR', join(dir, 'one-tmp'))
    vi.stubEnv('HOME', join(dir, 'one-home'))
    const first = defaultPortLeaseDir()
    vi.stubEnv('TMPDIR', join(dir, 'another-tmp'))
    vi.stubEnv('HOME', join(dir, 'another-home'))
    expect(defaultPortLeaseDir()).toBe(first)
    expect(first.startsWith(`${userInfo().homedir}/`)).toBe(true)
    expect(userInfo().homedir).not.toMatch(/usyn-test-home/) // the real one: unmocked here
  })

  it('sits where no other local user can create it first: no dir on its way is writable by others (#40 review)', async () => {
    // A name in a dir others can write (/tmp, sticky or not) can be taken
    // first by another user, as a dir of theirs we can't remove: every lease
    // then refused, every boot locked out. Read only: nothing is created.
    const writable: string[] = []
    for (let path = defaultPortLeaseDir(); ; path = dirname(path)) {
      const info = await stat(path).catch(() => null)
      if (info && (info.mode & 0o002) !== 0) writable.push(path)
      if (dirname(path) === path) break
    }
    expect(writable).toEqual([])
  })

  it.each([
    ['darwin', 'Library/Caches/ultimate-synthesizer/port-leases'],
    ['linux', '.cache/ultimate-synthesizer/port-leases'],
  ] as const)('on %s: under the home dir, at %s', (platform, rest) => {
    expect(defaultPortLeaseDir({ homedir: '/home/someone', platform })).toBe(
      join('/home/someone', rest),
    )
  })

  it('leases through the default dir under a home of the test’s own, creating it 0700', async () => {
    const home = join(dir, 'home')
    await mkdir(home, { mode: 0o700 })
    const leaseDir = defaultPortLeaseDir({ homedir: home })
    leases.push(await leaseFreeUdpPort(START, END, leaseDir))
    expect((await stat(leaseDir)).mode & 0o777).toBe(0o700)
    expect(await readdir(leaseDir)).toEqual([`udp-${START}.lock`])
  })

  it('creates a missing lease dir with mode 0700', async () => {
    const fresh = join(dir, 'fresh', 'leases')
    leases.push(await leaseFreeUdpPort(START, END, fresh))
    expect((await stat(fresh)).mode & 0o777).toBe(0o700)
  })

  /** Leasing either way into `leaseDir` is refused, matching `why`, and leaves no lease behind. */
  async function expectRefused(leaseDir: string, why: RegExp): Promise<void> {
    await expect(leaseFreeUdpPort(START, END, leaseDir)).rejects.toThrow(why)
    await expect(leaseUdpPort(START, leaseDir)).rejects.toThrow(why)
  }

  it('refuses a symlink, even to a private dir of ours, and leases nothing through it', async () => {
    const target = await mkdtemp(join(tmpdir(), 'usyn-lease-target-'))
    try {
      const link = join(dir, 'planted-link')
      await symlink(target, link)
      await expectRefused(link, /port lease dir .*planted-link is a symlink: refusing to use it/)
      expect(await readdir(target)).toEqual([])
    } finally {
      await rm(target, { recursive: true, force: true })
    }
  })

  it('refuses something that is not a directory', async () => {
    const file = join(dir, 'a-file')
    await writeFile(file, 'not a dir')
    await expectRefused(file, /port lease dir .*a-file is not a directory: refusing/)
  })

  it('refuses a dir open to group or others, and leases nothing in it', async () => {
    const open = join(dir, 'open')
    await mkdir(open)
    await chmod(open, 0o755)
    await expectRefused(open, /port lease dir .*open is open to group or others \(mode 755\)/)
    expect(await readdir(open)).toEqual([])
  })

  it('refuses a dir another uid owns', async () => {
    const theirs = join(dir, 'theirs')
    await mkdir(theirs, { mode: 0o700 })
    const uid = userInfo().uid
    await expect(preparePortLeaseDir(theirs, uid + 1)).rejects.toThrow(
      new RegExp(`port lease dir .*theirs is owned by uid ${uid}, not ${uid + 1}: refusing`),
    )
    await expect(preparePortLeaseDir(theirs, uid)).resolves.toBeUndefined()
  })
})
