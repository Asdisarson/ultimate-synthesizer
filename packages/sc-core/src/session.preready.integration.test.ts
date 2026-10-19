import { execFile } from 'node:child_process'
import { createSocket, type Socket } from 'node:dgram'
import { constants } from 'node:fs'
import { cp, mkdir, mkdtemp, open, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findSclang, ugenPluginsDirFor } from './find-sc.js'
import { decodePacket } from './osc/decode.js'
import { encodePacket } from './osc/encode.js'
import { isDecodedBundle, type OscMessage } from './osc/types.js'
import { isUdpPortFree } from './server/port-lease.js'
import { isPidAlive, ScSession } from './session.js'

/**
 * Real SuperCollider, between scsynth's start and the boot's /usyn/ready (#40).
 * scsynth loads its UGen plugins before it binds its UDP port, so a plugins
 * dir holding only a FIFO named like a plugin parks it there: started, alive,
 * its port still free — for as long as nothing opens the FIFO's other end.
 * That is the window in which (B1) a sclang that dies leaves its scsynth
 * running, and (B2) anything else that binds the port and answers /status
 * stands in for it. Gated behind SC_INTEGRATION=1.
 */

const execFileAsync = promisify(execFile)
const PLUGIN_EXTENSION = process.platform === 'darwin' ? '.scx' : '.so'

let root: string
/** Every pid pids.json named in a test, reaped after it while it is still that SC process. */
let recorded: { sclang: number | null; scsynth: number | null }[]
let sockets: Socket[]
/** Every session a test created: disposed after it, so a failed test leaves no SC behind. */
let sessions: ScSession[]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'usyn-preready-'))
  recorded = []
  sockets = []
  sessions = []
})

afterEach(async () => {
  for (const session of sessions) await session.dispose().catch(() => {})
  for (const socket of sockets) await new Promise<void>((done) => socket.close(() => done()))
  // Only what a session of this test started and is still SC's binary.
  for (const pids of recorded) {
    if (pids.scsynth !== null && (await psField(pids.scsynth, 'comm')).endsWith('/scsynth')) {
      killQuietly(pids.scsynth)
    }
  }
  await rm(root, { recursive: true, force: true })
})

function killQuietly(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* already gone */
  }
}

async function psField(pid: number, field: 'comm' | 'ppid' | 'pgid'): Promise<string> {
  if (!isPidAlive(pid)) return ''
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', `${field}=`])
    return stdout.trim()
  } catch {
    return ''
  }
}

/** A plugins dir that parks scsynth: one FIFO named like a plugin, which no one will open for writing. */
async function parkingPluginsDir(): Promise<string> {
  const plugins = join(root, 'parking-plugins')
  await mkdir(plugins)
  await execFileAsync('mkfifo', [join(plugins, `park${PLUGIN_EXTENSION}`)])
  return plugins
}

/**
 * The install's core plugins — a copy in the bundle's shape: DiskIO_UGens links
 * @loader_path/../../Frameworks/libsndfile.dylib — and the FIFO beside them:
 * every scsynth started on it parks, and once released boots for real.
 */
async function parkingCorePluginsDir(): Promise<string> {
  const corePlugins = ugenPluginsDirFor(findSclang())
  const contents = join(root, 'core', 'Contents')
  const plugins = join(contents, 'Resources', 'plugins')
  await cp(corePlugins, plugins, { recursive: true })
  await symlink(join(corePlugins, '..', '..', 'Frameworks'), join(contents, 'Frameworks'))
  await execFileAsync('mkfifo', [join(plugins, `park${PLUGIN_EXTENSION}`)])
  return plugins
}

/** The first of `count` consecutive UDP ports that are all free, away from SC's own range. */
async function freePortRun(count: number): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * 25_000)
    const ports = Array.from({ length: count }, (_, i) => base + i)
    if ((await Promise.all(ports.map(isUdpPortFree))).every(Boolean)) return base
  }
}

/**
 * Let the scsynth `pid` parked on `plugins`' FIFO go on: open the FIFO's other
 * end and close it again, so the read there finds nothing and that plugin's
 * load fails — as often as scsynth opens it (it does more than once), until
 * that scsynth has ended or holds `port`. Non-blocking: with no reader
 * waiting, the open fails (ENXIO) and is tried again.
 */
async function releaseParked(
  plugins: string,
  pid: number,
  port: number,
  timeoutMs = 30_000,
): Promise<void> {
  const fifo = join(plugins, `park${PLUGIN_EXTENSION}`)
  const deadline = Date.now() + timeoutMs
  while (isPidAlive(pid) && !(await holdsUdpPort(pid, port))) {
    if (Date.now() > deadline) throw new Error(`scsynth ${pid} still parked after ${timeoutMs}ms`)
    try {
      const writer = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
      await writer.close()
    } catch {
      /* ENXIO: no reader waiting at this instant */
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Whether `pid` has UDP `port` open. Only that port: scsynth also inherits sclang's own socket. */
async function holdsUdpPort(pid: number, port: number): Promise<boolean> {
  try {
    await execFileAsync('lsof', ['-nP', '-w', '-a', '-p', String(pid), `-iUDP:${port}`])
    return true
  } catch {
    return false
  }
}

/** pids.json in `runDir` once it names a scsynth — reply-driven: sclang's /usyn/scsynthpid wrote it. */
async function recordedScsynth(runDir: string, other?: number, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const pids = JSON.parse(await readFile(join(runDir, 'pids.json'), 'utf8'))
      if (
        typeof pids.scsynth === 'number' &&
        typeof pids.sclang === 'number' &&
        pids.scsynth !== other
      ) {
        recorded.push(pids)
        return pids as { sclang: number; scsynth: number }
      }
    } catch {
      /* not written yet, or caught mid-write */
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`no scsynth recorded in ${runDir} within ${timeoutMs}ms`)
}

async function freeUdpPort(): Promise<number> {
  const socket = createSocket('udp4')
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', () => resolve()))
  const { port } = socket.address()
  await new Promise<void>((done) => socket.close(() => done()))
  return port
}

/** Bound to `port`, it answers /status, /sync and /notify like a scsynth would, and logs every address. */
async function standIn(port: number): Promise<string[]> {
  const received: string[] = []
  const socket = createSocket('udp4')
  sockets.push(socket)
  const reply = (msg: OscMessage, to: number) => socket.send(encodePacket(msg), to, '127.0.0.1')
  socket.on('message', (data, rinfo) => {
    const packet = decodePacket(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    if (isDecodedBundle(packet)) {
      received.push('#bundle')
      return
    }
    received.push(packet.address)
    if (packet.address === '/status') {
      reply({ address: '/status.reply', args: [1, 0, 0, 2, 0, 0.5, 1.0, 48000, 48000] }, rinfo.port)
    } else if (packet.address === '/sync') {
      reply({ address: '/synced', args: [packet.args[0]?.value as number] }, rinfo.port)
    } else if (packet.address === '/notify') {
      reply({ address: '/done', args: ['/notify', 0, 4] }, rinfo.port)
    }
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(port, '127.0.0.1', () => resolve())
  })
  return received
}

async function goneSoon(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (isPidAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return !isPidAlive(pid)
}

describe.skipIf(process.env.SC_INTEGRATION !== '1')('ScSession before /usyn/ready (#40)', () => {
  it('B1: a sclang SIGKILLed before ready leaves no scsynth running — the one it started is on record and reaped', async () => {
    const runDir = join(root, 'run')
    const created = ScSession.create(
      {
        runDir,
        audioDir: join(root, 'audio'),
        portLeaseDir: join(root, 'leases'),
        ugenPluginsDir: await parkingPluginsDir(),
        bootTimeoutMs: 90_000,
      },
      (booting) => sessions.push(booting),
    )
    created.catch(() => {})
    const pids = await recordedScsynth(runDir)
    // The scsynth sclang started: in sclang's process group, parked before its bind.
    expect(await psField(pids.scsynth, 'pgid')).toBe(String(pids.sclang))
    expect(await psField(pids.scsynth, 'comm')).toMatch(/\/scsynth$/)
    // Kill only what this test's own session spawned: its direct child, SC's sclang.
    expect(await psField(pids.sclang, 'ppid')).toBe(String(process.pid))
    expect(await psField(pids.sclang, 'comm')).toMatch(/\/sclang$/)
    killQuietly(pids.sclang)

    await expect(created).rejects.toThrow(/sclang exited/)
    expect(await goneSoon(pids.scsynth)).toBe(true)
  })

  it('B2: sends nothing to whatever takes its port while its own scsynth is still starting — so never adopts it', async () => {
    const runDir = join(root, 'run')
    const port = await freeUdpPort()
    const plugins = await parkingPluginsDir()
    const created = ScSession.create(
      {
        runDir,
        audioDir: join(root, 'audio'),
        portLeaseDir: join(root, 'leases'),
        scsynthPort: port, // explicit: no retry on another port muddies the outcome
        ugenPluginsDir: plugins,
        bootTimeoutMs: 90_000,
      },
      (booting) => sessions.push(booting),
    )
    created.catch(() => {})
    const pids = await recordedScsynth(runDir)
    // Our scsynth is parked before its bind; something else takes the port, ready to answer.
    const received = await standIn(port)
    // The window held open: sclang's status watcher asks every 0.7 s, so 3 s
    // with nothing asked means nothing will be while ours is still starting.
    for (const until = Date.now() + 3000; received.length === 0 && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    // Ours goes on, finds the port taken and ends: the race, played out in order.
    await releaseParked(plugins, pids.scsynth, port)

    await expect(created).rejects.toThrow(new RegExp(`scsynth could not take UDP port ${port}`))
    // Never asked, so never taken for ours: no /status, no defs, no node tree, no /quit.
    expect(received).toEqual([])
    expect(await goneSoon(pids.scsynth)).toBe(true)
  })

  it('batch A on real SC: a scanned port taken before its scsynth could bind it — the boot leases the next one and comes up there', async () => {
    const runDir = join(root, 'run')
    const base = await freePortRun(3)
    const plugins = await parkingCorePluginsDir()
    const created = ScSession.create(
      {
        runDir,
        audioDir: join(root, 'audio'),
        portLeaseDir: join(root, 'leases'),
        scsynthPortScan: { start: base, end: base + 2 },
        ugenPluginsDir: plugins,
        bootTimeoutMs: 90_000,
      },
      (booting) => sessions.push(booting),
    )
    created.catch(() => {})
    const first = await recordedScsynth(runDir)
    expect(sessions[0]?.scsynthPort).toBe(base)
    // Another process takes the port — silently — while our scsynth is still loading.
    const squatter = createSocket('udp4')
    sockets.push(squatter)
    await new Promise<void>((resolve) => squatter.bind(base, '127.0.0.1', () => resolve()))
    await releaseParked(plugins, first.scsynth, base) // it can't bind, and ends

    const second = await recordedScsynth(runDir, first.scsynth)
    await releaseParked(plugins, second.scsynth, base + 1) // this one binds its port
    const session = await created
    expect(session.state).toBe('ready')
    expect(session.scsynthPort).toBe(base + 1)
    expect(session.postLog(200)).toContainEqual(
      expect.stringContaining(`scsynth could not take UDP port ${base}: another process holds it`),
    )
    expect(await goneSoon(first.scsynth)).toBe(true)
    expect(await goneSoon(first.sclang)).toBe(true)
    const tone = session.playTestTone(440, 0.05)
    const { analysis } = await session.record({ seconds: 0.5, name: 'after-retry' })
    tone.release()
    expect(analysis.silent).toBe(false)
  })
})
