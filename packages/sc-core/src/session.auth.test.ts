import { ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createSocket, type Socket } from 'node:dgram'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScDeviceError } from './audio/devices.js'
import { benchSynthDefs } from './bench/defs.js'
import {
  engineSynthDefs,
  INSTALL_REPLY_PREFIX,
  insertSynthDefs,
  modulationSynthDefs,
  returnSynthDefs,
} from './engines/synthdefs.js'
import { EVAL_REPLY_STATUS, PendingEvals } from './lang/eval-protocol.js'
import { decodePacket } from './osc/decode.js'
import { encodePacket } from './osc/encode.js'
import { type DecodedMessage, isDecodedBundle, type OscMessage } from './osc/types.js'
import { OscUdpPort } from './osc/udp.js'
import { metronomeSynthDefs } from './perform/metronome-def.js'
import { isUdpPortFree, leaseUdpPort } from './server/port-lease.js'
import {
  isPidAlive,
  processStartMs,
  reapRunDir,
  ScSession,
  type ScSessionOptions,
  type SessionState,
} from './session.js'

/**
 * sclang→Node authentication against the real ScSession, CI-safe (no SC).
 *
 * "sclang" is an idle shell script that announces its pid and `-u` port on
 * stdout; the test then plays sclang (from a UDP socket on that port, or a
 * fallback port) and scsynth (an OscUdpPort the session is pointed at), reading
 * the session token and Node's port out of the generated bootstrap.scd — the
 * same contract real sclang gets. Strangers are other local sockets.
 */

/** Pass-through fs; a test can run code in the middle of the session's writeFile of a path. */
const fsHooks = vi.hoisted(() => ({
  duringWriteFile: null as ((path: string) => Promise<void>) | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: (async (path: string, ...rest: unknown[]) => {
      await fsHooks.duringWriteFile?.(String(path))
      return (actual.writeFile as (...args: unknown[]) => Promise<void>)(path, ...rest)
    }) as typeof actual.writeFile,
  }
})

let dir: string
let cleanups: (() => unknown)[]
/** Options bootFake's session gets on top of its own; a named device by default, so no boot asks the OS. */
let sessionOverrides: Partial<ScSessionOptions>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-auth-'))
  cleanups = []
  sessionOverrides = {}
})

afterEach(async () => {
  fsHooks.duringWriteFile = null
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup()
    } catch {
      /* best effort */
    }
  }
  await rm(dir, { recursive: true, force: true })
})

const SPAWN_LINE = /^fake-sclang pid=(\d+) args: .*-u (\d+) /

/** Idles until killed. `sleep 60` bounds its life even if a test dies mid-way. */
async function idleSclang(): Promise<string> {
  const path = join(dir, 'idle-sclang')
  await writeFile(path, '#!/bin/sh\necho "fake-sclang pid=$$ args: $*"\nexec sleep 60\n', 'utf8')
  await chmod(path, 0o755)
  return path
}

interface Spawned {
  readonly pid: number
  /** The -u port the session told "sclang" to bind. */
  readonly requestedPort: number
  /**
   * The socket on `requestedPort`, bound (to port 0) before "sclang" started and
   * handed to the session as its pick: no other process can take the port. It
   * plays sclang — or, where sclang fell back to another port, the squatter.
   */
  readonly lang: Peer
  readonly token: string
  /** Node's session socket, as written into the bootstrap. */
  readonly nodePort: number
  /** The scsynth port the bootstrap boots scsynth on (the one the session leased). */
  readonly scsynthPort: number
}

const STATUS = (numUGens: number): OscMessage => ({
  address: '/status.reply',
  args: [1, numUGens, 1, 2, 2, 0.5, 1.0, 48000, 48000],
})

/**
 * Answers /notify, /status and /sync like scsynth. `beforeStatus` runs first;
 * the status reply follows a beat later. `received` logs every address in order.
 */
class FakeScsynth {
  readonly socket = new OscUdpPort()
  readonly received: string[] = []
  /** Every message, args included, in arrival order. */
  readonly messages: DecodedMessage[] = []
  /** The session's socket, learned from its /notify (where scsynth sends notifications). */
  clientPort: number | null = null
  beforeStatus: (() => void) | null = null
  /** The /status.reply sent; null: none at all (a stalled audio device). */
  statusReply: OscMessage | null = STATUS(7)

  async open(): Promise<this> {
    await this.socket.open()
    this.socket.on('message', (packet, from) => {
      if (isDecodedBundle(packet)) return
      this.received.push(packet.address)
      this.messages.push(packet)
      if (packet.address === '/sync') {
        this.socket.send(
          { address: '/synced', args: [packet.args[0]?.value as number] },
          {
            port: from.port,
          },
        )
      } else if (packet.address === '/notify') {
        this.clientPort = from.port
        this.socket.send({ address: '/done', args: ['/notify'] }, { port: from.port })
      } else if (packet.address === '/status') {
        const hook = this.beforeStatus
        const reply = this.statusReply
        if (reply === null) return
        if (!hook) {
          this.socket.send(reply, { port: from.port })
          return
        }
        hook()
        setTimeout(() => {
          try {
            this.socket.send(STATUS(7), { port: from.port })
          } catch {
            /* the test ended (and closed this socket) within the beat */
          }
        }, 20)
      }
    })
    return this
  }

  get port(): number {
    return this.socket.port
  }
}

/** A raw UDP socket on a chosen loopback port that records every OSC message it receives. */
class Peer {
  readonly received: DecodedMessage[] = []
  onMessage: ((msg: DecodedMessage, fromPort: number) => void) | null = null

  private constructor(readonly socket: Socket) {
    socket.on('message', (data, rinfo) => {
      const packet = decodePacket(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      if (isDecodedBundle(packet)) return
      this.received.push(packet)
      this.onMessage?.(packet, rinfo.port)
    })
  }

  /** Bind `port` on 127.0.0.1 (0: an ephemeral one), or null if it is taken. */
  static bind(port: number): Promise<Peer | null> {
    if (port > 65_535) return Promise.resolve(null)
    const socket = createSocket('udp4')
    return new Promise((resolve) => {
      socket.once('error', () => {
        socket.close()
        resolve(null)
      })
      socket.bind(port, '127.0.0.1', () => {
        const peer = new Peer(socket)
        cleanups.push(() => new Promise<void>((done) => socket.close(() => done())))
        resolve(peer)
      })
    })
  }

  get port(): number {
    return this.socket.address().port
  }

  send(msg: OscMessage, port: number): Promise<void> {
    return new Promise((resolve) =>
      this.socket.send(encodePacket(msg), port, '127.0.0.1', () => resolve()),
    )
  }

  addresses(): string[] {
    return this.received.map((msg) => msg.address)
  }
}

/** An eval reply: status (EVAL_REPLY_STATUS) + text, as sclang's /usyn/eval carries them. */
type EvalReply = readonly [0 | 1 | 2, string]

interface SclangScript {
  /** The reply to the boot's SynthDef install eval. Default: everything installed. */
  readonly install?: EvalReply
  /** The reply to any other eval (its code is the scratch file). Default: [1, "2"]. */
  readonly evalReply?: (code: string) => EvalReply
}

/** A silent, valid 16-bit mono WAV — what the fake "records". */
function silentWav(frames = 4800): Uint8Array {
  const buf = new Uint8Array(44 + frames * 2)
  const view = new DataView(buf.buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) buf[offset + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + frames * 2, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 48000, true)
  view.setUint32(28, 96000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, frames * 2, true)
  return buf
}

/**
 * Plays sclang on `peer`: answers evals (reading the scratch file, so the
 * boot's install eval gets an install reply), "records" (recstarted, a silent
 * WAV, recdone) and exits the fake process on shutdown.
 */
function actAsSclang(peer: Peer, spawned: Spawned, script: SclangScript = {}): void {
  peer.onMessage = (msg, fromPort) => {
    if (msg.args[0]?.value !== spawned.token) return
    const id = msg.args[1]?.value as string
    if (msg.address === '/usyn/evalfile') {
      const code = readFileSync(join(dir, 'run', 'eval.scd'), 'utf8')
      const [ok, text] = code.includes(INSTALL_REPLY_PREFIX)
        ? (script.install ?? [1, INSTALL_REPLY_PREFIX])
        : (script.evalReply?.(code) ?? [1, '2'])
      void peer.send({ address: '/usyn/eval', args: [spawned.token, id, ok, text] }, fromPort)
    } else if (msg.address === '/usyn/record') {
      const path = msg.args[2]?.value as string
      void (async () => {
        await peer.send({ address: '/usyn/recstarted', args: [spawned.token, id] }, fromPort)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, silentWav())
        await peer.send({ address: '/usyn/recdone', args: [spawned.token, id, path] }, fromPort)
      })()
    } else if (msg.address === '/usyn/shutdown') {
      killQuietly(spawned.pid)
    }
  }
}

/**
 * `child` was not signalled to death. A SIGKILLed child stays a zombie (and
 * `kill -0` still succeeds) until Node reaps it, so give that a moment and ask Node.
 */
async function stillRunning(child: ChildProcess): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 100))
  return child.exitCode === null && child.signalCode === null
}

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

async function stranger(): Promise<OscUdpPort> {
  const port = new OscUdpPort()
  await port.open()
  cleanups.push(() => port.close())
  return port
}

/** Where these sessions lease their scsynth ports: the test's own dir, not the user's. */
const portLeaseDir = () => join(dir, 'port-leases')

/**
 * sclang's `-u` port for one boot: a Peer bound to port 0 (never a fixed port,
 * which another test run — another worktree's — may hold), kept in `peers` by
 * port. Low enough that the nine fallback ports after it exist, and none of
 * the ten in SuperCollider's range (57110–57140, sclang's 57120 among them):
 * a port the OS hands out there is let go at once and another drawn (#40 review).
 */
const SC_PORTS = { start: 57_110, end: 57_140 }
async function ephemeralLangPort(peers: Map<number, Peer>): Promise<number> {
  for (;;) {
    const peer = await Peer.bind(0)
    if (!peer) throw new Error('could not bind an ephemeral lang port')
    if (peer.port + 9 > 65_535) continue // its socket is closed by the cleanups
    if (peer.port + 9 >= SC_PORTS.start && peer.port <= SC_PORTS.end) {
      peer.socket.close() // now, not at cleanup: never left open next to sclang's port
      continue
    }
    peers.set(peer.port, peer)
    return peer.port
  }
}

/**
 * Boot a session against the idle fake; `next()` yields each (re)spawn of
 * "sclang", `spawns()` counts them. scsynth's port is `scsynth`'s — or, given
 * none, one the session scans `scan` for.
 */
async function bootFake(
  scsynth: FakeScsynth | null,
  bootTimeoutMs = 5000,
  runDir = join(dir, 'run'),
  scan?: { readonly start: number; readonly end: number },
  sclangPath?: string,
) {
  let spawns = 0
  const queue: Spawned[] = []
  const waiters: ((spawned: Spawned) => void)[] = []
  const langPeers = new Map<number, Peer>()
  let session: ScSession | null = null
  const created = ScSession.create(
    {
      sclangPath: sclangPath ?? (await idleSclang()),
      scsynthPort: scsynth?.port,
      scsynthPortScan: scan,
      runDir,
      audioDir: join(dir, 'audio'),
      portLeaseDir: portLeaseDir(),
      langPort: () => ephemeralLangPort(langPeers),
      bootTimeoutMs,
      outputDevice: 'Fake Out',
      // Pinned boots ask whether the device is the default output: never the real OS here.
      defaultOutputDevice: async () => null,
      ...sessionOverrides,
    },
    (booting) => {
      session = booting
      cleanups.push(() => booting.dispose())
      booting.on('post', (line) => {
        const match = SPAWN_LINE.exec(line)
        if (!match) return
        const pid = Number(match[1])
        spawns += 1
        cleanups.push(() => killQuietly(pid))
        // The bootstrap is written before sclang is spawned.
        void readFile(join(runDir, 'bootstrap.scd'), 'utf8').then((code) => {
          const requestedPort = Number(match[2])
          const lang = langPeers.get(requestedPort)
          if (!lang)
            throw new Error(`"sclang" was told -u ${requestedPort}, not a port handed over`)
          const spawned: Spawned = {
            pid,
            requestedPort,
            lang,
            token: /var token = "([^"]+)";/.exec(code)?.[1] ?? '',
            nodePort: Number(/var nodeAddr = NetAddr\("127\.0\.0\.1", (\d+)\);/.exec(code)?.[1]),
            scsynthPort: Number(/Server\(\\usyn, NetAddr\("127\.0\.0\.1", (\d+)\)/.exec(code)?.[1]),
          }
          const waiter = waiters.shift()
          if (waiter) waiter(spawned)
          else queue.push(spawned)
        })
      })
    },
  )
  created.catch(() => {})
  const next = (): Promise<Spawned> =>
    new Promise((resolve) => {
      const queued = queue.shift()
      if (queued) resolve(queued)
      else waiters.push(resolve)
    })
  return { created, next, session: () => session, spawns: () => spawns }
}

const RESOURCE_DIR = '/Applications/SuperCollider.app/Contents/Resources'

/**
 * sclang's /usyn/ready. scsynth's pid defaults to the fake sclang's own: a live
 * process that is this session's to kill, as a real scsynth's would be.
 */
const ready = (spawned: Spawned, scsynthPort: number, scsynthPid = spawned.pid): OscMessage => ({
  address: '/usyn/ready',
  args: [spawned.token, scsynthPort, scsynthPid, 1000, RESOURCE_DIR],
})

/**
 * Boot through a genuine handshake from the requested port. `attach` sees the
 * session before it is ready (as ScSession.create's own attach would).
 */
async function bootReady(
  scsynth: FakeScsynth,
  script: SclangScript = {},
  attach?: (booting: ScSession) => void,
) {
  const boot = await bootFake(scsynth)
  const spawned = await boot.next()
  const booting = boot.session()
  if (booting && attach) attach(booting)
  const { lang } = spawned
  actAsSclang(lang, spawned, script)
  await lang.send(ready(spawned, scsynth.port), spawned.nodePort)
  const session = await boot.created
  return { session, spawned, lang, boot }
}

function nextState(session: ScSession, want: SessionState): Promise<void> {
  return new Promise((resolve) => {
    const onState = (state: SessionState) => {
      if (state !== want) return
      session.off('state', onState)
      resolve()
    }
    session.on('state', onState)
  })
}

const beat = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('ScSession takes sclang’s -u port from its langPort pick (#40)', () => {
  it('tells sclang the port the pick returns — held by the caller, in no scan range — on every boot', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, boot } = await bootReady(scsynth)
    // Bound to port 0 before sclang started, and handed over as is (not probed).
    expect(spawned.lang.port).toBe(spawned.requestedPort)
    const rebooted = nextState(session, 'ready')
    killQuietly(spawned.pid) // "sclang" crashes; the session reboots it
    const respawned = await boot.next()
    expect(respawned.lang.port).toBe(respawned.requestedPort)
    expect(respawned.requestedPort).not.toBe(spawned.requestedPort)
    actAsSclang(respawned.lang, respawned)
    await respawned.lang.send(ready(respawned, scsynth.port), respawned.nodePort)
    await rebooted
  }, 15_000)

  it('refuses a pick of sclang’s IDE port 57120 before it starts sclang', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const posts: string[] = []
    const created = ScSession.create(
      {
        sclangPath: await idleSclang(),
        scsynthPort: scsynth.port,
        runDir: join(dir, 'run'),
        audioDir: join(dir, 'audio'),
        portLeaseDir: portLeaseDir(),
        langPort: async () => 57_120,
        bootTimeoutMs: 5000,
      },
      (booting) => booting.on('post', (line) => posts.push(line)),
    )
    await expect(created).rejects.toThrow(/never be told to bind UDP 57120/)
    expect(posts.filter((line) => SPAWN_LINE.test(line))).toEqual([])
  })
})

describe('ScSession authenticates sclang→Node OSC', () => {
  it('ignores forged /usyn/ready, so a stranger cannot pick the pid dispose() SIGKILLs', async () => {
    const victim: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    const victimPid = victim.pid as number
    cleanups.push(() => killQuietly(victimPid))
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const { lang } = spawned
    actAsSclang(lang, spawned)
    let outsider = await stranger()
    while (outsider.port >= spawned.requestedPort && outsider.port < spawned.requestedPort + 10) {
      outsider = await stranger()
    }

    // No token, from sclang's own port.
    await lang.send(
      { address: '/usyn/ready', args: [scsynth.port, victimPid, 1000] },
      spawned.nodePort,
    )
    // The right token (as if leaked), from a port sclang could never have bound.
    outsider.send(ready(spawned, scsynth.port, victimPid), { port: spawned.nodePort })
    await beat()
    await lang.send(ready(spawned, scsynth.port), spawned.nodePort)

    const session = await boot.created
    expect(session.state).toBe('ready')
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8'))
    // The genuine ready's scsynth (the fake's own pid), never the victim.
    expect(pids).toEqual({ sclang: spawned.pid, scsynth: spawned.pid })
    await session.dispose()
    expect(await stillRunning(victim)).toBe(true)
  })

  it("emits cmdPeriod for sclang's genuine /usyn/cmdperiod only (#54 review)", async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    const outsider = await stranger()

    const eras: number[] = []
    const genuine = new Promise<void>((resolve) => {
      session.on('cmdPeriod', (era) => {
        eras.push(era)
        if (era === 3) resolve()
      })
    })
    outsider.send(
      { address: '/usyn/cmdperiod', args: [spawned.token, 9] },
      { port: spawned.nodePort },
    )
    await lang.send({ address: '/usyn/cmdperiod', args: [8] }, spawned.nodePort)
    await beat()
    await lang.send({ address: '/usyn/cmdperiod', args: [spawned.token, 3] }, spawned.nodePort)
    await genuine
    expect(eras).toEqual([3])
  })

  it('ignores a forged /usyn/master and /status.reply from a stranger port', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    const outsider = await stranger()

    const masters: number[] = []
    const genuine = new Promise<void>((resolve) => {
      session.on('master', (nodeId) => {
        masters.push(nodeId)
        if (nodeId === 1001) resolve()
      })
    })
    outsider.send(
      { address: '/usyn/master', args: [spawned.token, 4242] },
      { port: spawned.nodePort },
    )
    await lang.send({ address: '/usyn/master', args: [4243] }, spawned.nodePort)
    await beat()
    await lang.send({ address: '/usyn/master', args: [spawned.token, 1001] }, spawned.nodePort)
    await genuine
    expect(masters).toEqual([1001])

    scsynth.beforeStatus = () => outsider.send(STATUS(666), { port: spawned.nodePort })
    const status = await session.status()
    expect(status.numUGens).toBe(7)
  })

  it('learns sclang’s fallback port from /usyn/ready and never sends the token to the requested port', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    // Someone else holds the requested port (the socket the session was handed
    // for -u stands in for them), so sclang bound one of the next nine.
    const squatter = spawned.lang
    let lang: Peer | null = null
    for (let port = spawned.requestedPort + 1; !lang && port < spawned.requestedPort + 10; port++) {
      lang = await Peer.bind(port)
    }
    if (!lang) throw new Error('no fallback port free')
    actAsSclang(lang, spawned)

    await lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    const session = await boot.created
    const result = await session.eval('1 + 1', 2000)
    expect(result).toMatchObject({ ok: true, result: '2' })
    await session.dispose()

    expect(squatter.received).toEqual([])
    // The boot's SynthDef install eval, the test's eval, the graceful quit.
    expect(lang.addresses()).toEqual(['/usyn/evalfile', '/usyn/evalfile', '/usyn/shutdown'])
  })

  it('never sends the token to the requested port when boot fails before /usyn/ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth, 800)
    const spawned = await boot.next()
    // The socket the session was handed for -u: it squats the requested port.
    const squatter = spawned.lang

    await expect(boot.created).rejects.toThrow(/waiting for \/usyn\/ready/)
    expect(squatter.received).toEqual([])
  }, 15_000)

  it('re-learns the lang port on every reboot and drops the old one', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang, boot } = await bootReady(scsynth)

    const rebooted = nextState(session, 'ready')
    killQuietly(spawned.pid) // "sclang" crashes; the session reboots it
    const respawned = await boot.next()
    // The reboot picked its port afresh (a new socket: the first still holds the old one).
    expect(respawned.requestedPort).not.toBe(spawned.requestedPort)
    const lang2 = respawned.lang
    actAsSclang(lang2, respawned)
    await lang2.send(ready(respawned, scsynth.port), respawned.nodePort)
    await rebooted

    const masters: number[] = []
    const genuine = new Promise<void>((resolve) => {
      session.on('master', (nodeId) => {
        masters.push(nodeId)
        if (nodeId === 6) resolve()
      })
    })
    await lang.send({ address: '/usyn/master', args: [spawned.token, 5] }, spawned.nodePort)
    await beat()
    await lang2.send({ address: '/usyn/master', args: [respawned.token, 6] }, respawned.nodePort)
    await genuine
    expect(masters).toEqual([6])
  }, 15_000)

  it('rotates the token on every boot: the previous boot’s token is refused even from sclang’s port', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, boot } = await bootReady(scsynth)

    const rebooted = nextState(session, 'ready')
    killQuietly(spawned.pid) // "sclang" crashes; the session reboots it
    const respawned = await boot.next()
    expect(respawned.token).not.toBe(spawned.token)
    const lang2 = respawned.lang
    actAsSclang(lang2, respawned) // answers only evals carrying this boot's token
    await lang2.send(ready(respawned, scsynth.port), respawned.nodePort)
    await rebooted
    expect(await session.eval('1 + 1', 2000)).toMatchObject({ ok: true, result: '2' })

    const masters: number[] = []
    const genuine = new Promise<void>((resolve) => {
      session.on('master', (nodeId) => {
        masters.push(nodeId)
        if (nodeId === 6) resolve()
      })
    })
    // From the port sclang proved it holds this boot — but with the last boot's token.
    await lang2.send({ address: '/usyn/master', args: [spawned.token, 5] }, respawned.nodePort)
    await beat()
    await lang2.send({ address: '/usyn/master', args: [respawned.token, 6] }, respawned.nodePort)
    await genuine
    expect(masters).toEqual([6])
  }, 15_000)

  it('a token stolen during one boot cannot win the next boot’s /usyn/ready race', async () => {
    // Review note 7 (#5): whoever learns the token can force a reboot, then race
    // the next /usyn/ready from one of sclang's fallback ports to pick the pid
    // dispose() SIGKILLs. A per-boot token makes the stolen one worthless.
    const victim: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    const victimPid = victim.pid as number
    cleanups.push(() => killQuietly(victimPid))
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, boot } = await bootReady(scsynth)

    const rebooted = nextState(session, 'ready')
    killQuietly(spawned.pid) // stands in for the thief's /usyn/shutdown
    const respawned = await boot.next()
    const lang2 = respawned.lang
    actAsSclang(lang2, respawned)
    const base = respawned.requestedPort
    let thief: Peer | null = null
    for (let port = base + 1; !thief && port < base + 10; port++) thief = await Peer.bind(port)
    if (!thief) throw new Error('no fallback port free')

    // The thief's ready lands first, from a port sclang could have fallen back to.
    await thief.send(ready(spawned, scsynth.port, victimPid), respawned.nodePort)
    await beat()
    await lang2.send(ready(respawned, scsynth.port), respawned.nodePort)
    await rebooted

    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8'))
    expect(pids).toEqual({ sclang: respawned.pid, scsynth: respawned.pid })
    await session.dispose()
    expect(await stillRunning(victim)).toBe(true)
    expect(thief.received).toEqual([])
  }, 15_000)
})

/**
 * The boot handshake after /usyn/ready — SynthDef install, the boot-time
 * master, the resource dir — and the node-tree rebuild after stopAll, on the
 * same fake sclang/scsynth (no SC).
 */
describe('ScSession boot: SynthDef install, node tree, recording', () => {
  const installedDefs = [
    ...engineSynthDefs(),
    ...insertSynthDefs(),
    ...returnSynthDefs(),
    ...modulationSynthDefs(),
    ...benchSynthDefs(),
    ...metronomeSynthDefs(),
  ].map((def) => def.name)

  it('installs the engine SynthDefs in one eval, then /sync, before it reports ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const evals: string[] = []
    let syncsBeforeInstallReply = -1
    const { session } = await bootReady(scsynth, {
      get install(): EvalReply {
        syncsBeforeInstallReply = scsynth.received.filter((a) => a === '/sync').length
        return [1, INSTALL_REPLY_PREFIX]
      },
      evalReply: (code) => {
        evals.push(code)
        return [1, '2']
      },
    })
    const installCode = readFileSync(join(dir, 'run', 'eval.scd'), 'utf8')

    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
    expect(installCode).toContain('install.("usyn-subtractive", { SynthDef("usyn-subtractive", {')
    expect(evals).toEqual([]) // the install was the boot's only eval
    // The barrier follows the install reply and completes before ready.
    expect(syncsBeforeInstallReply).toBe(0)
    expect(scsynth.received.filter((a) => a === '/sync')).toHaveLength(1)
  })

  it('reports a def that fails to build by name — and the boot still reaches ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const posts: string[] = []
    const { session } = await bootReady(
      scsynth,
      {
        install: [
          1,
          `${INSTALL_REPLY_PREFIX}usyn-subtractive\tERROR: Message 'ar' not understood.`,
        ],
      },
      (booting) => booting.on('post', (line) => posts.push(line)),
    )
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([
      { def: 'usyn-subtractive', error: "ERROR: Message 'ar' not understood." },
    ])
    expect(posts).toContain(
      "[usyn] SynthDef usyn-subtractive failed to install: ERROR: Message 'ar' not understood.",
    )
  })

  it('decodes the eval reply status: a syntax error is its own status, whatever its text says', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth, {
      evalReply: (code) => {
        if (code === '1 +') return [EVAL_REPLY_STATUS.syntaxError, 'see the post log']
        if (code === '1.foo') return [EVAL_REPLY_STATUS.error, 'syntax error — see the post log']
        return [EVAL_REPLY_STATUS.ok, '2']
      },
    })
    expect(await session.eval('1 +')).toMatchObject({
      ok: false,
      syntaxError: true,
      error: 'see the post log',
    })
    const runtime = await session.eval('1.foo')
    expect(runtime).toMatchObject({ ok: false, error: 'syntax error — see the post log' })
    expect(runtime.syntaxError).toBeUndefined()
    const good = await session.eval('1 + 1')
    expect(good).toMatchObject({ ok: true, result: '2' })
    expect(good.syntaxError).toBeUndefined()
  })

  it('fails every def when the install eval itself fails — still ready, no 90 s timeout', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth, {
      install: [EVAL_REPLY_STATUS.syntaxError, 'syntax error — see the post log for details'],
    })
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual(
      installedDefs.map((def) => ({
        def,
        error: 'syntax error — see the post log for details',
      })),
    )
    // Nothing reached the server, so there is nothing to wait for.
    expect(scsynth.received).not.toContain('/sync')
  })

  it('fails the boot when sclang dies during the install, instead of reporting ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const { lang } = spawned
    lang.onMessage = (msg) => {
      if (msg.address === '/usyn/evalfile') killQuietly(spawned.pid) // dies mid-install
    }
    await lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    await expect(boot.created).rejects.toThrow(/sclang exited during boot/)
  })

  it('emits master for the boot-time tree, once, after ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const masters: { nodeId: number; state: SessionState }[] = []
    let session: ScSession | null = null
    await bootReady(scsynth, {}, (booting) => {
      session = booting
      booting.on('master', (nodeId) => {
        masters.push({ nodeId, state: (session as ScSession).state })
      })
    })
    expect(masters).toEqual([{ nodeId: 1000, state: 'ready' }])
  })

  it('reads the resource dir (home of the default sample) from /usyn/ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth)
    expect(session.resourceDir).toBe(RESOURCE_DIR)
  })

  it('stopAll resolves once the tree of its own CmdPeriod is back — not an older one', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    let answered: () => void = () => {}
    const cmdPeriodAnswered = new Promise<void>((resolve) => {
      answered = resolve
    })
    const { session, spawned, lang } = await bootReady(scsynth, {
      // CmdPeriod.run; CmdPeriod.era → the era this CmdPeriod ended.
      evalReply: (code) => {
        if (!code.includes('CmdPeriod.run')) return [1, '2']
        answered()
        return [1, '3']
      },
    })
    const masters: number[] = []
    session.on('master', (nodeId) => masters.push(nodeId))
    const master = (nodeId: number, era: number) =>
      lang.send({ address: '/usyn/master', args: [spawned.token, nodeId, era] }, spawned.nodePort)
    let stopped = false
    const stopping = session.stopAll().then(() => {
      stopped = true
    })

    // Rebuilds from earlier CmdPeriods (era 2) still in flight — one lands before
    // the eval reply, one after stopAll is already waiting. Neither is ours.
    await master(1001, 2)
    await cmdPeriodAnswered
    await beat()
    await master(1002, 2)
    await beat()
    await beat()
    expect(stopped).toBe(false)

    await master(1003, 3)
    await stopping
    expect(masters).toEqual([1001, 1002, 1003])
  })

  it('stopAll rejects when the tree never comes back', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth, {
      evalReply: (code) => (code.includes('CmdPeriod.run') ? [1, '1'] : [1, '2']),
    })
    await expect(session.stopAll(200)).rejects.toThrow(/node tree/)
  })

  it('forwards scsynth’s /n_end as nodeEnd — a stranger’s forged one is dropped', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned } = await bootReady(scsynth)
    const outsider = await stranger()
    const ended: number[] = []
    const genuine = new Promise<void>((resolve) => {
      session.on('nodeEnd', (nodeId) => {
        ended.push(nodeId)
        if (nodeId === 1_500_000_001) resolve()
      })
    })
    const nEnd = (nodeId: number) => ({ address: '/n_end', args: [nodeId, -1, -1, -1, 0] })
    outsider.send(nEnd(1_500_000_000), { port: spawned.nodePort })
    await beat()
    scsynth.socket.send(nEnd(1_500_000_001), { port: scsynth.clientPort as number })
    await genuine
    expect(ended).toEqual([1_500_000_001])
  })

  it('sends /s_new and /n_set to scsynth over the fast path', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth)
    session.sNew('usyn-subtractive', 1_500_000_000, 1, 999_990_001, { freq: 220, amp: 0.25 })
    session.nSet(999_990_001, { cutoff: 800 })
    await session.status() // a round trip: both sends have landed
    const sent = scsynth.messages
      .filter((msg) => msg.address === '/s_new' || msg.address === '/n_set')
      .map((msg) => [msg.address, ...msg.args.map((arg) => arg.value)])
    expect(sent).toEqual([
      ['/s_new', 'usyn-subtractive', 1_500_000_000, 1, 999_990_001, 'freq', 220, 'amp', 0.25],
      ['/n_set', 999_990_001, 'cutoff', 800],
    ])
  })

  it('refuses fast-path sends unless ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth)
    await session.dispose()
    expect(() => session.sNew('usyn-subtractive', 1_500_000_000, 1, 999_990_001)).toThrow(
      /not ready/,
    )
    expect(() => session.nSet(999_990_001, { cutoff: 800 })).toThrow(/not ready/)
  })

  it('record calls onStarted when the recorder runs, before it resolves', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth)
    const order: string[] = []
    const recording = session
      .record({ seconds: 0.1, name: 'started-test', onStarted: () => order.push('started') })
      .then((result) => {
        order.push('done')
        return result
      })
    const { analysis } = await recording
    expect(order).toEqual(['started', 'done'])
    expect(analysis.silent).toBe(true)
  })
})

describe('ScSession.eval racing the end of sclang', () => {
  /** Every PendingEvals table an eval registered into; each must end up empty. */
  function watchPendingEvals() {
    const register = vi.spyOn(PendingEvals.prototype, 'register')
    cleanups.push(() => register.mockRestore())
    return () => register.mock.contexts.map((table) => table.size)
  }

  it('resolves {ok:false} and arms nothing when sclang exits during the scratch-file write', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned } = await bootReady(scsynth)
    const pendingSizes = watchPendingEvals()
    fsHooks.duringWriteFile = async (path) => {
      if (!path.endsWith('eval.scd')) return
      fsHooks.duringWriteFile = null
      const exited = nextState(session, 'booting') // the exit handler has run: the port is gone
      killQuietly(spawned.pid)
      await exited
    }

    const result = await session.eval('1 + 1', 60_000)

    expect(result).toMatchObject({ ok: false, error: 'session is booting' })
    expect(pendingSizes().every((size) => size === 0)).toBe(true)
  }, 15_000)

  it('never sends an eval after dispose() has begun, and resolves {ok:false}', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, lang } = await bootReady(scsynth)
    const sentDuringBoot = lang.addresses().length // the boot's SynthDef install eval
    const pendingSizes = watchPendingEvals()
    let disposed: Promise<void> = Promise.resolve()
    fsHooks.duringWriteFile = async (path) => {
      if (!path.endsWith('eval.scd')) return
      fsHooks.duringWriteFile = null
      disposed = session.dispose() // still 'ready' with a live port until it finishes
    }

    const result = await session.eval('1 + 1', 60_000)
    await disposed

    expect(result).toMatchObject({ ok: false })
    expect(lang.addresses().slice(sentDuringBoot)).toEqual(['/usyn/shutdown'])
    expect(pendingSizes().every((size) => size === 0)).toBe(true)
  }, 15_000)
})

/** Resolves on the session's next post line matching `pattern`. */
function nextPost(session: ScSession, pattern: RegExp): Promise<void> {
  return new Promise((resolve) => {
    const onPost = (line: string) => {
      if (!pattern.test(line)) return
      session.off('post', onPost)
      resolve()
    }
    session.on('post', onPost)
  })
}

const SERVER_DIED_POST = /scsynth died unexpectedly/
const serverDied = (spawned: Spawned): OscMessage => ({
  address: '/usyn/serverdied',
  args: [spawned.token],
})

/** Longer than one 500 ms /status poll interval. */
const pollWindow = () => new Promise((resolve) => setTimeout(resolve, 700))

describe('ScSession after sclang reports scsynth died (#5 review note 8)', () => {
  it('stops trusting scsynth’s port: no polls or knobs go there, and nothing from it is taken', async () => {
    // Whoever binds the freed port must not be scsynth to Node. The fake keeps
    // its socket (no close-and-rebind race): it stands in for the squatter.
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    const died = nextPost(session, SERVER_DIED_POST)
    await lang.send(serverDied(spawned), spawned.nodePort)
    await died

    const toOldPort: string[] = []
    scsynth.socket.on('message', (packet) => {
      if (!isDecodedBundle(packet)) toOldPort.push(packet.address)
    })
    const statuses: number[] = []
    const meters: number[] = []
    session.on('status', (status) => statuses.push(status.numSynths))
    session.on('meter', (meter) => meters.push(meter.peaks[0] ?? 0))
    scsynth.socket.send(STATUS(4242), { port: spawned.nodePort })
    scsynth.socket.send(
      { address: '/usyn/meter', args: [1000, 3, 0.99, 0.9] },
      { port: spawned.nodePort },
    )
    session.setMasterVolume(-6)
    await pollWindow()

    expect(session.state).toBe('crashed')
    expect(toOldPort).toEqual([])
    expect(statuses).toEqual([])
    expect(meters).toEqual([])
    expect(session.lastStatus()).toBeNull()
  }, 15_000)

  it('a voice handle taken before the death sends nothing to the old port afterwards', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    const handle = session.playTestTone(440, 0.1)
    const died = nextPost(session, SERVER_DIED_POST)
    await lang.send(serverDied(spawned), spawned.nodePort)
    await died

    const toOldPort: string[] = []
    scsynth.socket.on('message', (packet) => {
      if (!isDecodedBundle(packet)) toOldPort.push(packet.address)
    })
    handle.set({ freq: 880 })
    handle.release()
    handle.free()
    await beat()
    await beat()

    expect(session.state).toBe('crashed')
    expect(toOldPort).toEqual([])
  }, 15_000)

  /** The next /status scsynth receives — the boot's own — first has sclang report scsynth dead. */
  function dieDuringBootStatus(scsynth: FakeScsynth, lang: Peer, spawned: Spawned): void {
    scsynth.beforeStatus = () => {
      scsynth.beforeStatus = null
      void lang.send(serverDied(spawned), spawned.nodePort)
    }
  }

  it('a report that lands during the boot (after /usyn/ready) fails the boot, never ready', async () => {
    // Whoever answers the boot's /status from the freed port must not be taken
    // for scsynth for the rest of the session.
    const reuser: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    const reuserPid = reuser.pid as number
    cleanups.push(() => killQuietly(reuserPid))
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const states: SessionState[] = []
    boot.session()?.on('state', (state) => states.push(state))
    const { lang } = spawned
    actAsSclang(lang, spawned)
    dieDuringBootStatus(scsynth, lang, spawned)

    // scsynth's pid as sclang reported it; after the death it belongs to another process.
    await lang.send(ready(spawned, scsynth.port, reuserPid), spawned.nodePort)
    await expect(boot.created).rejects.toThrow(/scsynth died during boot/)
    expect(states).not.toContain('ready')
    // The failed boot's dispose() did not SIGKILL the dead scsynth's pid.
    expect(await stillRunning(reuser)).toBe(true)
  }, 15_000)

  it('a report during the SynthDef install fails the boot — without blaming the defs', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const posts: string[] = []
    boot.session()?.on('post', (line) => posts.push(line))
    const { lang } = spawned
    actAsSclang(lang, spawned, {
      // scsynth dies while sclang builds the defs; sclang reports it, then answers the eval.
      get install(): EvalReply {
        void lang.send(serverDied(spawned), spawned.nodePort)
        return [1, INSTALL_REPLY_PREFIX]
      },
    })

    await lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    await expect(boot.created).rejects.toThrow(/scsynth died during boot/)
    expect(posts).toContainEqual(expect.stringMatching(SERVER_DIED_POST))
    expect(posts).not.toContainEqual(expect.stringMatching(/failed to install/))
  }, 15_000)

  it('a report that lands during a crash-reboot ends the session crashed, not ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, boot } = await bootReady(scsynth)
    const states: SessionState[] = []
    const settled = new Promise<SessionState>((resolve) => {
      session.on('state', (state) => {
        states.push(state)
        if (state === 'ready' || state === 'crashed') resolve(state)
      })
    })

    killQuietly(spawned.pid) // "sclang" crashes; the session reboots it
    const respawned = await boot.next()
    const lang2 = respawned.lang
    actAsSclang(lang2, respawned)
    dieDuringBootStatus(scsynth, lang2, respawned)
    await lang2.send(ready(respawned, scsynth.port), respawned.nodePort)

    expect(await settled).toBe('crashed')
    await pollWindow()
    expect(states).not.toContain('ready')
    expect(session.state).toBe('crashed')
  }, 15_000)

  it('is terminal: sclang exiting afterwards does not reboot the session behind its owner', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    const states: SessionState[] = []
    session.on('state', (state) => states.push(state))
    const died = nextPost(session, SERVER_DIED_POST)
    await lang.send(serverDied(spawned), spawned.nodePort)
    await died

    killQuietly(spawned.pid)
    // The first crash-reboot fires 500 ms after sclang exits.
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(states).toEqual(['crashed'])
    expect(session.state).toBe('crashed')
  }, 15_000)

  it('forgets scsynth’s pid, so dispose() never SIGKILLs whoever reuses it', async () => {
    const reuser: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    const reuserPid = reuser.pid as number
    cleanups.push(() => killQuietly(reuserPid))
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const { lang } = spawned
    actAsSclang(lang, spawned)
    // scsynth's pid as sclang reported it; after the death it belongs to another process.
    await lang.send(ready(spawned, scsynth.port, reuserPid), spawned.nodePort)
    const session = await boot.created

    const died = nextPost(session, SERVER_DIED_POST)
    await lang.send(serverDied(spawned), spawned.nodePort)
    await died

    // The rewrite is asynchronous (and may be caught mid-write): give it up to a second.
    const readPids = async (): Promise<{ scsynth?: unknown } | null> => {
      try {
        return JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8'))
      } catch {
        return null
      }
    }
    let pids = await readPids()
    for (let i = 0; i < 50 && pids?.scsynth !== null; i++) {
      await beat()
      pids = await readPids()
    }
    expect(pids).toEqual({ sclang: spawned.pid, scsynth: null })
    await session.dispose()
    expect(await stillRunning(reuser)).toBe(true)
    // The boot's SynthDef install eval; sclang survived scsynth, so it still got the graceful quit.
    expect(lang.addresses()).toEqual(['/usyn/evalfile', '/usyn/shutdown'])
  }, 15_000)

  it('fails a recording in flight at once instead of leaving it to its timeout', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    // This sclang never answers /usyn/record: only its 20 s timeout would end this one.
    const actingAsSclang = lang.onMessage
    lang.onMessage = (msg, fromPort) => {
      if (msg.address !== '/usyn/record') actingAsSclang?.(msg, fromPort)
    }
    const recording = session.record({ seconds: 5 })
    await lang.send(serverDied(spawned), spawned.nodePort)
    const outcome = await Promise.race([
      recording.then(
        () => 'resolved',
        (err: Error) => err.message,
      ),
      new Promise((resolve) => setTimeout(() => resolve('still pending after 1 s'), 1000)),
    ])
    expect(outcome).toMatch(/scsynth died/)
  }, 15_000)

  it('ignores a forged /usyn/serverdied: a stranger cannot take the session down', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned, lang } = await bootReady(scsynth)
    const outsider = await stranger()

    // The right token (as if leaked) from a port that isn't sclang's…
    outsider.send(serverDied(spawned), { port: spawned.nodePort })
    // …and sclang's own port without the token.
    await lang.send({ address: '/usyn/serverdied', args: [] }, spawned.nodePort)
    await pollWindow()

    expect(session.state).toBe('ready')
    expect((await session.status()).numUGens).toBe(7)
    expect(session.postLog(50)).not.toContainEqual(expect.stringMatching(SERVER_DIED_POST))
  }, 15_000)
})

/** A live process whose executable is named `role`: node, run through a symlink so `ps` names it so. */
async function processNamed(role: 'sclang' | 'scsynth'): Promise<ChildProcess> {
  const bin = join(dir, 'bin')
  await mkdir(bin, { recursive: true })
  const path = join(bin, role)
  await symlink(process.execPath, path)
  const child = spawn(path, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' })
  cleanups.push(() => killQuietly(child.pid as number))
  return child
}

/** A pid no process has any more: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (typeof child.pid !== 'number') throw new Error('could not spawn a child')
  return child.pid
}

/** sclang: the scsynth it started ended before it booted — its port was taken. */
const bootFailed = (spawned: Spawned): OscMessage => ({
  address: '/usyn/bootfailed',
  args: [spawned.token],
})

const leasePath = (port: number) => join(portLeaseDir(), `udp-${port}.lock`)

describe('ScSession owns its scsynth port and its run dir (#39)', () => {
  it('holds a lease on its scsynth port while it lives, and gives it up on dispose', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth)
    expect(JSON.parse(await readFile(leasePath(scsynth.port), 'utf8'))).toMatchObject({
      pid: process.pid,
    })
    await session.dispose()
    expect(existsSync(leasePath(scsynth.port))).toBe(false)
  })

  it('refuses a scsynth port another live session holds — before it starts sclang', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    // Taken the way a session takes it: in a lease dir that is private (#40).
    const other = await leaseUdpPort(scsynth.port, portLeaseDir())
    cleanups.push(() => other.release())
    const posts: string[] = []
    const created = ScSession.create(
      {
        sclangPath: await idleSclang(),
        scsynthPort: scsynth.port,
        runDir: join(dir, 'run'),
        audioDir: join(dir, 'audio'),
        portLeaseDir: portLeaseDir(),
        bootTimeoutMs: 5000,
      },
      (booting) => booting.on('post', (line) => posts.push(line)),
    )
    await expect(created).rejects.toThrow(
      new RegExp(`UDP port ${scsynth.port} is held by another session \\(pid ${process.pid}\\)`),
    )
    expect(posts.filter((line) => SPAWN_LINE.test(line))).toEqual([])
  })

  it('refuses a run dir another live session uses, and leaves that session’s processes alone', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session, spawned } = await bootReady(scsynth)
    const states: SessionState[] = []
    session.on('state', (state) => states.push(state))
    const other = await new FakeScsynth().open()
    cleanups.push(() => other.socket.close())

    const second = await bootFake(other)
    await expect(second.created).rejects.toThrow(/run dir .* is in use by another session/)
    await pollWindow()
    expect(isPidAlive(spawned.pid)).toBe(true)
    expect(states).toEqual([])
    expect(session.state).toBe('ready')
  }, 15_000)

  it('boots in a run dir whose session.lock names a reused pid (a crash, then a reboot) — and never signals it (#40)', async () => {
    // Before #40 a live pid was enough to hold the lock: the run dir stayed "in use" for good.
    const reuser: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    const reuserPid = reuser.pid as number
    cleanups.push(() => killQuietly(reuserPid))
    const started = await processStartMs(reuserPid)
    if (started === null) throw new Error('could not read the start time of the reuser')
    await mkdir(join(dir, 'run'), { recursive: true })
    await writeFile(
      join(dir, 'run', 'session.lock'),
      JSON.stringify({
        pid: reuserPid,
        nonce: 'before-the-reboot',
        startedMs: started - 3_600_000,
      }),
    )
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const { session } = await bootReady(scsynth)
    expect(session.state).toBe('ready')
    expect(JSON.parse(await readFile(join(dir, 'run', 'session.lock'), 'utf8'))).toMatchObject({
      pid: process.pid,
    })
    await session.dispose()
    expect(await stillRunning(reuser)).toBe(true)
  })

  it('reaps a stale pids.json (its session is gone) only where the pid still runs SC', async () => {
    // The dead session's sclang pid now belongs to something else; its scsynth outlived it.
    const reuser: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    cleanups.push(() => killQuietly(reuser.pid as number))
    const leftover = await processNamed('scsynth')
    await mkdir(join(dir, 'run'), { recursive: true })
    await writeFile(
      join(dir, 'run', 'pids.json'),
      JSON.stringify({ sclang: reuser.pid, scsynth: leftover.pid }),
    )
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    await boot.next() // the stale pids are dealt with before sclang starts

    expect(await stillRunning(reuser)).toBe(true)
    expect(await stillRunning(leftover)).toBe(false)
  })

  it('fails the boot at once when sclang reports its scsynth never took the port — no wait for the timeout', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth, 60_000)
    const spawned = await boot.next()
    const { lang } = spawned

    await lang.send(bootFailed(spawned), spawned.nodePort)
    await expect(boot.created).rejects.toThrow(
      new RegExp(`scsynth could not take UDP port ${scsynth.port}`),
    )
    expect(existsSync(leasePath(scsynth.port))).toBe(false)
  }, 10_000)

  it('ignores a /usyn/bootfailed without the token, or from a port sclang could not hold', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const { lang } = spawned
    actAsSclang(lang, spawned)
    let outsider = await stranger()
    while (outsider.port >= spawned.requestedPort && outsider.port < spawned.requestedPort + 10) {
      outsider = await stranger()
    }

    outsider.send(bootFailed(spawned), { port: spawned.nodePort })
    await lang.send({ address: '/usyn/bootfailed', args: [] }, spawned.nodePort)
    await beat()
    await lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    const session = await boot.created
    expect(session.state).toBe('ready')
  })

  it.each([
    ['none (sclang lost track of it)', () => -1],
    ['zero (our own process group)', () => 0],
    ['launchd', () => 1],
    ['one that is gone', deadPid],
  ])(
    'refuses a /usyn/ready whose scsynth pid is %s — nothing of its own to adopt',
    async (_, pid) => {
      // Adopting -1 once SIGKILLed every process the user owned (2026-10-18). Swallow
      // any signal to a pid ≤ 1 so a regression fails this test, not the desktop.
      const realKill = process.kill.bind(process)
      const groupKills: number[] = []
      const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
        if (target <= 1) {
          groupKills.push(target)
          return true
        }
        return realKill(target, signal)
      })
      cleanups.push(() => kill.mockRestore())
      const scsynth = await new FakeScsynth().open()
      cleanups.push(() => scsynth.socket.close())
      const boot = await bootFake(scsynth)
      const spawned = await boot.next()
      const { lang } = spawned
      actAsSclang(lang, spawned)

      await lang.send(ready(spawned, scsynth.port, pid()), spawned.nodePort)
      await expect(boot.created).rejects.toThrow(/no scsynth process of its own/)
      expect(groupKills).toEqual([])
    },
  )

  it('refuses a /usyn/ready naming another scsynth port than the one it leased', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const { lang } = spawned
    actAsSclang(lang, spawned)

    await lang.send(ready(spawned, scsynth.port + 1), spawned.nodePort)
    await expect(boot.created).rejects.toThrow(
      new RegExp(`booted scsynth on port ${scsynth.port + 1}, not its leased ${scsynth.port}`),
    )
  })
})

/**
 * process.kill, watched: the liveness probe (signal 0) goes through; a real
 * signal is recorded and reaches only a pid in `allowed` — any other is
 * swallowed, so a regression fails the test instead of killing what it names.
 * `onSignal` runs first, for each real signal.
 */
function guardKills(
  allowed: ReadonlySet<number>,
  onSignal: (pid: number) => void = () => {},
): [number, string | number | undefined][] {
  const realKill = process.kill.bind(process)
  const signalled: [number, string | number | undefined][] = []
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0) return realKill(pid, 0)
    onSignal(pid)
    signalled.push([pid, signal])
    return allowed.has(pid) ? realKill(pid, signal) : true
  })
  cleanups.push(() => kill.mockRestore())
  return signalled
}

/** A dead session's run dir, as a crash leaves it: session.lock, pids.json, scratch. */
async function crashedRunDir(
  name: string,
  lock: Record<string, unknown> | null,
  pids: { sclang: number | null; scsynth: number | null } | null,
): Promise<string> {
  const runDir = join(dir, 'support', name)
  await mkdir(join(runDir, 'sclang-home'), { recursive: true })
  await writeFile(join(runDir, 'eval.scd'), '1 + 1', 'utf8')
  if (lock) await writeFile(join(runDir, 'session.lock'), JSON.stringify(lock))
  if (pids) await writeFile(join(runDir, 'pids.json'), JSON.stringify(pids))
  return runDir
}

/** A live `sleep` this test owns (killed after it). */
function sleeper(): ChildProcess {
  const child: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
  cleanups.push(() => killQuietly(child.pid as number))
  return child
}

describe('reapRunDir: the run dir of a session that is gone (#40)', () => {
  it('reaps a dead owner’s dir — SIGKILLing first the scsynth its pids.json names, and only that', async () => {
    const owner = deadPid()
    const leftover = await processNamed('scsynth') // the crashed MCP's scsynth, still running
    const reuser = sleeper() // the crashed MCP's sclang pid, reused since
    // Written after both started, as the crashed session wrote it.
    const runDir = await crashedRunDir(
      `run-mcp-${owner}`,
      { pid: owner, nonce: 'crashed', startedMs: 1_000 },
      { sclang: reuser.pid as number, scsynth: leftover.pid as number },
    )
    let dirThereAtKill: boolean | null = null
    const signalled = guardKills(new Set([leftover.pid as number]), () => {
      dirThereAtKill = existsSync(runDir)
    })

    expect(await reapRunDir(runDir, owner)).toBe(true)
    expect(signalled).toEqual([[leftover.pid, 'SIGKILL']])
    expect(dirThereAtKill).toBe(true) // the guarded SC reaping ran before the dir went
    expect(await stillRunning(leftover)).toBe(false)
    expect(await stillRunning(reuser)).toBe(true)
    expect(existsSync(runDir)).toBe(false)
  })

  it.each([
    ['its lock names the owner pid with an earlier start (reused, or a clock off)', 'reused'],
    ['its lock names another pid, now dead', 'dead holder'],
  ] as const)(
    'leaves a dir alone while its owner pid lives, however stale its lock — %s — and signals nothing (#40 review)',
    async (_, lockKind) => {
      // A live owner pid may be the MCP itself, still starting or between boots:
      // its dir is never reaped from under it. (A dir whose pid was reused so
      // lingers until that pid ends.)
      const owner = sleeper()
      const pid = owner.pid as number
      const leftover = await processNamed('scsynth')
      const started = await processStartMs(pid)
      if (started === null) throw new Error('could not read the start time of the owner')
      const lock =
        lockKind === 'reused'
          ? { pid, nonce: 'before-the-reboot', startedMs: started - 3_600_000 }
          : { pid: deadPid(), nonce: 'crashed' }
      const runDir = await crashedRunDir(`run-mcp-${pid}`, lock, {
        sclang: null,
        scsynth: leftover.pid as number,
      })
      const signalled = guardKills(new Set())

      expect(await reapRunDir(runDir, pid)).toBe(false)
      expect(signalled).toEqual([])
      expect(await stillRunning(owner)).toBe(true)
      expect(await stillRunning(leftover)).toBe(true)
      expect(existsSync(join(runDir, 'pids.json'))).toBe(true)
    },
  )

  it.each([
    ['its session holds the lock (pid and start time match)', 'matching'],
    ['its lock predates #40 (no start time) and the pid lives', 'no start'],
    ['no session runs (no lock) but the owner lives', 'no lock'],
  ] as const)(
    'leaves a live owner’s dir alone, whatever its lock holds — %s — and signals nothing',
    async (_, lockKind) => {
      const owner = sleeper()
      const pid = owner.pid as number
      const leftover = await processNamed('scsynth')
      const started = await processStartMs(pid)
      const lock =
        lockKind === 'no lock'
          ? null
          : { pid, nonce: 'live', ...(lockKind === 'matching' ? { startedMs: started } : {}) }
      const runDir = await crashedRunDir(`run-mcp-${pid}`, lock, {
        sclang: null,
        scsynth: leftover.pid as number,
      })
      const signalled = guardKills(new Set())

      expect(await reapRunDir(runDir, pid)).toBe(false)
      expect(signalled).toEqual([])
      expect(await stillRunning(leftover)).toBe(true)
      expect(existsSync(join(runDir, 'pids.json'))).toBe(true)
      expect(existsSync(join(runDir, 'eval.scd'))).toBe(true)
    },
  )

  it.each([
    ['a dead owner pid in its name', true],
    ['no owner pid in its name', false],
  ] as const)(
    'leaves a dir alone while a live session holds its lock — %s — and signals nothing',
    async (_, named) => {
      // The lock rules, not the owner check: the owner is dead or unnamed, so only
      // the lock's live holder (pid and start time match) keeps the dir.
      const holder = sleeper()
      const holderPid = holder.pid as number
      const startedMs = await processStartMs(holderPid)
      if (startedMs === null) throw new Error('could not read the start time of the lock holder')
      const owner = deadPid()
      const leftover = await processNamed('scsynth')
      const runDir = await crashedRunDir(
        named ? `run-mcp-${owner}` : 'run-mcp',
        { pid: holderPid, nonce: 'live', startedMs },
        { sclang: null, scsynth: leftover.pid as number },
      )
      const signalled = guardKills(new Set())

      expect(await reapRunDir(runDir, named ? owner : undefined)).toBe(false)
      expect(signalled).toEqual([])
      expect(await stillRunning(leftover)).toBe(true)
      expect(existsSync(join(runDir, 'pids.json'))).toBe(true)
    },
  )

  it('never reaps the dir of this process, nor one with no owner pid that no lock proves gone', async () => {
    const mine = await crashedRunDir(`run-mcp-${process.pid}`, null, null)
    const unknown = await crashedRunDir('run-mcp', null, null)
    const signalled = guardKills(new Set())
    expect(await reapRunDir(mine, process.pid)).toBe(false)
    expect(await reapRunDir(unknown)).toBe(false)
    expect(signalled).toEqual([])
    expect(existsSync(mine) && existsSync(unknown)).toBe(true)
  })

  it('reaps a dir with no owner pid in its name (the shared run-mcp of before #40) once its lock’s holder is gone', async () => {
    // Written before #40: no start time.
    const runDir = await crashedRunDir('run-mcp', { pid: deadPid(), nonce: 'crashed' }, null)
    const signalled = guardKills(new Set())
    expect(await reapRunDir(runDir)).toBe(true)
    expect(signalled).toEqual([])
    expect(existsSync(runDir)).toBe(false)
  })
})

/**
 * The first of `count` consecutive ports that are all free right now, at a
 * random base below the OS's ephemeral range (49152 up) and SuperCollider's
 * (57110 up): a scan range of the test's own, never a fixed one.
 */
async function freePortRun(count: number): Promise<number> {
  for (;;) {
    const base = 20_000 + Math.floor(Math.random() * 25_000)
    const ports = Array.from({ length: count }, (_, i) => base + i)
    if ((await Promise.all(ports.map(isUdpPortFree))).every(Boolean)) return base
  }
}

/**
 * Answers /notify, /status and /sync on `peer` like FakeScsynth — on a port
 * the test chose (OscUdpPort binds port 0 only): the scsynth a retried boot
 * reaches on the next scanned port.
 */
function actAsScsynth(peer: Peer): void {
  peer.onMessage = (msg, fromPort) => {
    if (msg.address === '/notify') {
      void peer.send({ address: '/done', args: ['/notify'] }, fromPort)
    } else if (msg.address === '/status') {
      void peer.send(STATUS(7), fromPort)
    } else if (msg.address === '/sync') {
      void peer.send({ address: '/synced', args: [msg.args[0]?.value as number] }, fromPort)
    }
  }
}

/** Another process takes `port` (bound for the rest of the test). */
async function squat(port: number): Promise<Peer> {
  const squatter = await Peer.bind(port)
  if (!squatter) throw new Error(`port ${port} was taken before the test could take it`)
  return squatter
}

/** Every ChildProcess.kill (a signal to that child alone), as [pid, signal]; calls go through. */
function watchChildKills(): [number | undefined, NodeJS.Signals | number | undefined][] {
  const kills: [number | undefined, NodeJS.Signals | number | undefined][] = []
  const realKill = ChildProcess.prototype.kill
  const spy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
    this: ChildProcess,
    signal?: NodeJS.Signals | number,
  ) {
    kills.push([this.pid, signal])
    return realKill.call(this, signal)
  })
  cleanups.push(() => spy.mockRestore())
  return kills
}

describe('ScSession gives up a scanned scsynth port another process took, for the next (#40)', () => {
  it('on /usyn/bootfailed with its port now bound, leases the next scanned port and boots there on a fresh sclang', async () => {
    const base = await freePortRun(3)
    const childKills = watchChildKills()
    const allowed = new Set<number>()
    const signalled = guardKills(allowed)
    const boot = await bootFake(null, 10_000, join(dir, 'run'), { start: base, end: base + 2 })
    const first = await boot.next()
    expect(first.scsynthPort).toBe(base)
    // Another process binds it between the lease's probe and scsynth's bind; scsynth ends.
    await squat(base)
    await first.lang.send(bootFailed(first), first.nodePort)

    const second = await boot.next()
    expect(second.scsynthPort).toBe(base + 1)
    expect(second.token).not.toBe(first.token)
    expect(isPidAlive(first.pid)).toBe(false) // stopped before the next attempt started
    expect(childKills).toEqual([[first.pid, 'SIGKILL']]) // it alone: no group signal
    expect(existsSync(leasePath(base))).toBe(false)
    const scsynthHere = await squat(base + 1) // the next attempt's scsynth binds its port
    actAsScsynth(scsynthHere)
    actAsSclang(second.lang, second)
    await second.lang.send(ready(second, base + 1), second.nodePort)

    const session = await boot.created
    expect(session.state).toBe('ready')
    expect(session.scsynthPort).toBe(base + 1)
    expect(JSON.parse(await readFile(leasePath(base + 1), 'utf8'))).toMatchObject({
      pid: process.pid,
    })
    expect(existsSync(leasePath(base))).toBe(false)
    expect(session.postLog(50)).toContainEqual(
      expect.stringMatching(
        new RegExp(`scsynth could not take UDP port ${base}: another process holds it`),
      ),
    )
    expect(boot.spawns()).toBe(2)
    expect(signalled).toEqual([]) // process.kill: no real signal on the way
    // The cleanup's dispose() stops the ready sclang's group for real: a swallowed SIGTERM
    // would leave its 2 s SIGKILL fallback to land in a later test's kill guard.
    allowed.add(-second.pid)
  }, 20_000)

  it('a scanned port nothing holds is no port clash: no next port — the device’s path (#65 ship)', async () => {
    const base = await freePortRun(2)
    sessionOverrides = { deviceRetryDelaysMs: [] }
    const boot = await bootFake(null, 60_000, join(dir, 'run'), { start: base, end: base + 1 })
    const first = await boot.next()
    const allowed = new Set([-first.pid]) // dispose() stops the failed boot's sclang group
    const signalled = guardKills(allowed)

    await first.lang.send(bootFailed(first), first.nodePort)
    const err = await boot.created.catch((e: unknown) => e)
    // scsynth ended before it could bind a free port: its audio device did not start.
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).reason).toBe('startFailed')
    expect((err as Error).message).not.toMatch(/UDP port/)
    await pollWindow()
    expect(boot.spawns()).toBe(1)
    expect(existsSync(leasePath(base))).toBe(false)
    expect(existsSync(leasePath(base + 1))).toBe(false)
    expect(signalled.every(([pid]) => allowed.has(pid))).toBe(true)
  }, 15_000)

  it('gives up after 3 ports, with the last one’s error — never a fourth, never forever', async () => {
    const base = await freePortRun(4)
    const childKills = watchChildKills()
    const allowed = new Set<number>()
    const signalled = guardKills(allowed)
    const boot = await bootFake(null, 60_000, join(dir, 'run'), { start: base, end: base + 3 })
    const pids: number[] = []
    for (let i = 0; i < 3; i++) {
      const attempt = await boot.next()
      expect(attempt.scsynthPort).toBe(base + i)
      pids.push(attempt.pid)
      if (i === 2) allowed.add(-attempt.pid) // dispose() stops the last one's sclang group
      await squat(base + i)
      await attempt.lang.send(bootFailed(attempt), attempt.nodePort)
    }

    await expect(boot.created).rejects.toThrow(
      new RegExp(`scsynth could not take UDP port ${base + 2}: it ended before it booted`),
    )
    await pollWindow()
    expect(boot.spawns()).toBe(3)
    expect(existsSync(leasePath(base + 3))).toBe(false)
    expect(childKills).toEqual([
      [pids[0], 'SIGKILL'],
      [pids[1], 'SIGKILL'],
    ])
    expect(signalled.every(([pid]) => allowed.has(pid))).toBe(true)
    for (const pid of pids) expect(isPidAlive(pid)).toBe(false)
  }, 20_000)

  /** The lease files left in this test's lease dir. */
  async function leaseFiles(): Promise<string[]> {
    const { readdir } = await import('node:fs/promises')
    return (await readdir(portLeaseDir()).catch(() => [] as string[])).filter((name) =>
      name.endsWith('.lock'),
    )
  }

  it('disposed while it leases its first scsynth port: the boot fails and the lease is given up (#40 review)', async () => {
    const base = await freePortRun(2)
    let boot: Awaited<ReturnType<typeof bootFake>> | null = null
    let disposing: Promise<void> | null = null
    fsHooks.duringWriteFile = async (path) => {
      if (!/udp-\d+\.lock$/.test(path) || disposing) return
      disposing = boot?.session()?.dispose() ?? null
    }
    boot = await bootFake(null, 10_000, join(dir, 'run'), { start: base, end: base + 1 })
    await expect(boot.created).rejects.toThrow(/session disposed during boot/)
    expect(disposing).not.toBeNull()
    await disposing
    expect(boot.spawns()).toBe(0)
    expect(await leaseFiles()).toEqual([])
  }, 15_000)

  it('disposed while it leases the next port after a /usyn/bootfailed: no lease is left behind, no sclang started (#40 review)', async () => {
    const base = await freePortRun(3)
    const boot = await bootFake(null, 10_000, join(dir, 'run'), { start: base, end: base + 2 })
    const first = await boot.next()
    let disposing: Promise<void> | null = null
    fsHooks.duringWriteFile = async (path) => {
      if (!path.endsWith(`udp-${base + 1}.lock`) || disposing) return
      disposing = boot.session()?.dispose() ?? null
    }
    await squat(base)
    await first.lang.send(bootFailed(first), first.nodePort)
    await expect(boot.created).rejects.toThrow()
    expect(disposing).not.toBeNull()
    await disposing
    await pollWindow()
    expect(boot.spawns()).toBe(1)
    expect(isPidAlive(first.pid)).toBe(false)
    expect(await leaseFiles()).toEqual([])
  }, 15_000)
})

/**
 * A "sclang" that starts a "scsynth" the way real sclang does — its child, in
 * its process group (sclang leads one of its own) — and announces both pids.
 * The scsynth is a node named `scsynth`, so `ps` names the binary as SC's.
 */
async function sclangStartingScsynth(): Promise<string> {
  const bin = join(dir, 'started-bin')
  await mkdir(bin, { recursive: true })
  const scsynthPath = join(bin, 'scsynth')
  await symlink(process.execPath, scsynthPath)
  const path = join(dir, 'sclang-starting-scsynth')
  await writeFile(
    path,
    [
      '#!/bin/sh',
      `"${scsynthPath}" -e 'setTimeout(() => {}, 30000)' </dev/null >/dev/null 2>&1 &`,
      'echo "fake-scsynth pid=$!"',
      'echo "fake-sclang pid=$$ args: $*"',
      'exec sleep 60',
      '',
    ].join('\n'),
    'utf8',
  )
  await chmod(path, 0o755)
  return path
}

/** The pids of every "scsynth" the session's fake sclangs announced so far, in order. */
function startedScsynths(session: ScSession | null): number[] {
  const pids = (session?.postLog(200) ?? []).flatMap((line) => {
    const match = /^fake-scsynth pid=(\d+)$/.exec(line)
    return match ? [Number(match[1])] : []
  })
  for (const pid of pids) cleanups.push(() => killQuietly(pid))
  return pids
}

/** sclang: the scsynth this boot started has pid `pid` (sent right after it started it). */
const scsynthStarted = (spawned: Spawned, pid: number): OscMessage => ({
  address: '/usyn/scsynthpid',
  args: [spawned.token, pid],
})

type PidsFile = { sclang?: unknown; scsynth?: unknown }

/** pids.json once `done` holds of it — given up to a second (the writes are asynchronous). */
async function pidsWhen(done: (pids: PidsFile) => boolean): Promise<PidsFile | null> {
  let pids: PidsFile | null = null
  for (let i = 0; i < 50; i++) {
    try {
      pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8'))
    } catch {
      pids = null
    }
    if (pids && done(pids)) return pids
    await beat()
  }
  return pids
}

/** `pid` (not this test's child, so never a zombie here) is gone within a second. */
async function goneSoon(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && isPidAlive(pid); i++) await beat()
  return !isPidAlive(pid)
}

describe('ScSession records the scsynth sclang starts, before it is ready (#40)', () => {
  it('writes pids.json with sclang at spawn, adds the reported scsynth — and reaps it when sclang dies mid-boot', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const sclangPath = await sclangStartingScsynth()
    const boot = await bootFake(scsynth, 10_000, join(dir, 'run'), undefined, sclangPath)
    const spawned = await boot.next()
    const [started] = startedScsynths(boot.session())
    if (started === undefined) throw new Error('the fake sclang started no scsynth')

    // Before anything is reported: sclang alone, so a crash of this process leaves its record.
    expect(await pidsWhen((pids) => pids.sclang === spawned.pid)).toEqual({
      sclang: spawned.pid,
      scsynth: null,
    })
    await spawned.lang.send(scsynthStarted(spawned, started), spawned.nodePort)
    expect(await pidsWhen((pids) => pids.scsynth === started)).toEqual({
      sclang: spawned.pid,
      scsynth: started,
    })

    killQuietly(spawned.pid) // sclang is SIGKILLed before /usyn/ready; its scsynth runs on
    const signalled = guardKills(new Set([started]))
    await expect(boot.created).rejects.toThrow(/sclang exited/)
    expect(signalled).toEqual([[started, 'SIGKILL']])
    expect(await goneSoon(started)).toBe(true)
  }, 15_000)

  it('never records a reported pid outside its sclang’s process group — not even a running scsynth', async () => {
    const decoy = await processNamed('scsynth') // SC's binary, but in this test's group
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth, 10_000)
    const spawned = await boot.next()

    await spawned.lang.send(scsynthStarted(spawned, decoy.pid as number), spawned.nodePort)
    await pollWindow()
    expect(await pidsWhen(() => true)).toEqual({ sclang: spawned.pid, scsynth: null })

    killQuietly(spawned.pid)
    const signalled = guardKills(new Set())
    await expect(boot.created).rejects.toThrow(/sclang exited/)
    expect(signalled).toEqual([])
    expect(await stillRunning(decoy)).toBe(true)
  }, 15_000)

  it('an attempt given up for the next scanned port takes its scsynth along, while that still runs', async () => {
    const base = await freePortRun(3)
    const sclangPath = await sclangStartingScsynth()
    const scan = { start: base, end: base + 2 }
    const boot = await bootFake(null, 10_000, join(dir, 'run'), scan, sclangPath)
    const first = await boot.next()
    const [started] = startedScsynths(boot.session())
    if (started === undefined) throw new Error('the fake sclang started no scsynth')
    await first.lang.send(scsynthStarted(first, started), first.nodePort)
    await pidsWhen((pids) => pids.scsynth === started)

    const signalled = guardKills(new Set([started]))
    await squat(base)
    await first.lang.send(bootFailed(first), first.nodePort)
    const second = await boot.next()
    startedScsynths(boot.session()) // the second attempt's too, for the cleanups

    expect(second.scsynthPort).toBe(base + 1)
    expect(signalled).toEqual([[started, 'SIGKILL']])
    expect(await goneSoon(started)).toBe(true)
  }, 20_000)
})

describe('ScSession picks scsynth’s audio devices, never the mic (#65)', () => {
  const ENV = 'USYN_TEST_AUDIO_DEVICE'
  let savedEnv: string | undefined
  beforeEach(() => {
    savedEnv = process.env[ENV]
    delete process.env[ENV]
  })
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV]
    else process.env[ENV] = savedEnv
  })

  const bootstrap = () => readFile(join(dir, 'run', 'bootstrap.scd'), 'utf8')
  /** The pinned name the bootstrap holds; null in default mode (`~usynWant = nil;`). */
  const wanted = async () => {
    const code = await bootstrap()
    if (code.includes('~usynWant = nil;')) return null
    return /~usynWant = "([^"]*)";/.exec(code)?.[1]
  }
  const wantIsDefault = async () =>
    /~usynWantIsDefault = (true|false);/.exec(await bootstrap())?.[1]
  const neverAsked = async (): Promise<string | null> => {
    throw new Error('the default output must not be asked for')
  }

  async function fakeScsynth(): Promise<FakeScsynth> {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    return scsynth
  }

  /** A "sclang" that prints `line` (after `delay` s) the way scsynth's error reaches the post stream. */
  async function sclangSaying(line: string, delay = 0): Promise<string> {
    const path = join(dir, `saying-sclang-${Math.random().toString(36).slice(2)}`)
    const pause = delay > 0 ? `sleep ${delay}\n` : ''
    await writeFile(
      path,
      `#!/bin/sh\necho "fake-sclang pid=$$ args: $*"\n${pause}echo "${line}"\nexec sleep 60\n`,
      'utf8',
    )
    await chmod(path, 0o755)
    return path
  }

  it('hands the bootstrap the pinned device, and asks whether it is macOS’s default output', async () => {
    let asked = 0
    sessionOverrides = {
      defaultOutputDevice: async () => {
        asked += 1
        return 'Some Other Out'
      },
    }
    await bootReady(await fakeScsynth())
    expect(await wanted()).toBe('Fake Out')
    expect(await wantIsDefault()).toBe('false')
    expect(asked).toBe(1)
  })

  it('tells the bootstrap when the pinned device is the default output (a headset’s twins are reachable that way)', async () => {
    sessionOverrides = { defaultOutputDevice: async () => 'Fake Out' }
    await bootReady(await fakeScsynth())
    expect(await wantIsDefault()).toBe('true')
  })

  it('treats a default output it cannot learn as "not the default", and boots on', async () => {
    sessionOverrides = { defaultOutputDevice: async () => Promise.reject(new Error('no profiler')) }
    const { session } = await bootReady(await fakeScsynth())
    expect(session.state).toBe('ready')
    expect(await wantIsDefault()).toBe('false')
  })

  it('takes USYN_TEST_AUDIO_DEVICE as the pinned device when none is given (test runs only)', async () => {
    process.env[ENV] = 'Env Out'
    sessionOverrides = { outputDevice: undefined }
    await bootReady(await fakeScsynth())
    expect(await wanted()).toBe('Env Out')
  })

  it('default mode, given nothing: no device pinned, and nothing asked of the OS', async () => {
    sessionOverrides = { outputDevice: undefined, defaultOutputDevice: neverAsked }
    await bootReady(await fakeScsynth())
    expect(await wanted()).toBeNull()
  })

  it('default mode, given null: USYN_TEST_AUDIO_DEVICE is ignored', async () => {
    process.env[ENV] = 'Env Out'
    sessionOverrides = { outputDevice: null, defaultOutputDevice: neverAsked }
    await bootReady(await fakeScsynth())
    expect(await wanted()).toBeNull()
  })

  for (const [reason, pattern] of [
    ['missing', /no output device matches/],
    ['notSelectable', /shares its name with another device/],
  ] as const) {
    it(`rejects the boot with ScDeviceError ${reason} on /usyn/nodevice, starting nothing more`, async () => {
      sessionOverrides = { outputDevice: 'Gone “Phones”' }
      const boot = await bootFake(await fakeScsynth())
      const spawned = await boot.next()
      await spawned.lang.send(
        { address: '/usyn/nodevice', args: [spawned.token, 'Gone “Phones”', reason] },
        spawned.nodePort,
      )
      const err = await boot.created.catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ScDeviceError)
      expect((err as ScDeviceError).device).toBe('Gone “Phones”')
      expect((err as ScDeviceError).reason).toBe(reason)
      expect((err as Error).message).toMatch(pattern)
      expect(boot.spawns()).toBe(1)
    })
  }

  it('ignores a /usyn/nodevice without this boot’s token', async () => {
    const scsynth = await fakeScsynth()
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    actAsSclang(spawned.lang, spawned)
    await spawned.lang.send(
      { address: '/usyn/nodevice', args: ['forged', 'x', 'missing'] },
      spawned.nodePort,
    )
    await spawned.lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    expect((await boot.created).state).toBe('ready')
  })

  it('emits audioDevice degraded once, at ready, on /usyn/degraded — and boots', async () => {
    const scsynth = await fakeScsynth()
    const events: unknown[] = []
    const posts: string[] = []
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    boot.session()?.on('audioDevice', (event) => events.push(event))
    boot.session()?.on('post', (line) => posts.push(line))
    actAsSclang(spawned.lang, spawned)
    await spawned.lang.send(
      { address: '/usyn/degraded', args: [spawned.token, 'no output-only device'] },
      spawned.nodePort,
    )
    expect(events).toEqual([])
    await spawned.lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    expect((await boot.created).state).toBe('ready')
    expect(events).toEqual([{ kind: 'degraded', reason: 'no output-only device' }])
    expect(posts.some((line) => /^\[usyn\] WARNING: audio device degraded/.test(line))).toBe(true)
  })

  it('ignores a /usyn/degraded without this boot’s token', async () => {
    const scsynth = await fakeScsynth()
    const events: unknown[] = []
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    boot.session()?.on('audioDevice', (event) => events.push(event))
    actAsSclang(spawned.lang, spawned)
    await spawned.lang.send({ address: '/usyn/degraded', args: ['forged', 'x'] }, spawned.nodePort)
    await spawned.lang.send(ready(spawned, scsynth.port), spawned.nodePort)
    await boot.created
    expect(events).toEqual([])
  })

  /** Until `posts` holds a line matching `pattern` (the fake sclang's print reached the post stream). */
  async function posted(posts: string[], pattern: RegExp): Promise<void> {
    while (!posts.some((line) => pattern.test(line))) await beat()
  }

  /**
   * A boot on a scanned port nothing holds: a /usyn/bootfailed there is scsynth
   * ending before it could bind it — the device (#65 ship).
   */
  async function bootOnFreePort(sclang?: string) {
    const base = await freePortRun(1)
    const boot = await bootFake(null, 5000, join(dir, 'run'), { start: base, end: base }, sclang)
    return { boot, base }
  }

  it('tries a device that would not start twice more, on fresh sclangs, then fails with ScDeviceError startFailed — not a UDP port', async () => {
    const sclang = await sclangSaying("ERROR: AudioDeviceStart failed '!dev'")
    sessionOverrides = { deviceRetryDelaysMs: [10, 20] }
    const posts: string[] = []
    const { boot, base } = await bootOnFreePort(sclang)
    boot.session()?.on('post', (line) => posts.push(line))
    for (let attempt = 1; attempt <= 3; attempt++) {
      const spawned = await boot.next()
      expect(spawned.scsynthPort).toBe(base) // the same port every try
      await spawned.lang.send(
        { address: '/usyn/bootfailed', args: [spawned.token] },
        spawned.nodePort,
      )
    }
    const err = await boot.created.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).reason).toBe('startFailed')
    expect((err as ScDeviceError).device).toBe('Fake Out')
    expect((err as Error).message).not.toMatch(/UDP port/)
    expect(boot.spawns()).toBe(3)
    expect(posts.filter((line) => /could not start the audio device/.test(line))).toHaveLength(2)
    expect(posts.join('\n')).not.toMatch(/could not take UDP port/)
  }, 15_000)

  it('quotes scsynth’s own line in the error when it came through (the words only)', async () => {
    const sclang = await sclangSaying("ERROR: AudioDeviceStart failed '!dev'")
    sessionOverrides = { deviceRetryDelaysMs: [] }
    const posts: string[] = []
    const { boot } = await bootOnFreePort(sclang)
    boot.session()?.on('post', (line) => posts.push(line))
    const spawned = await boot.next()
    await posted(posts, /AudioDeviceStart/)
    await spawned.lang.send(
      { address: '/usyn/bootfailed', args: [spawned.token] },
      spawned.nodePort,
    )
    const err = await boot.created.catch((e: unknown) => e)
    expect((err as ScDeviceError).reason).toBe('startFailed')
    expect((err as Error).message).toContain("AudioDeviceStart failed '!dev'")
  }, 15_000)

  it('boots when a retry finds the device working', async () => {
    const sclang = await sclangSaying('ERROR: start audio failed.')
    sessionOverrides = { deviceRetryDelaysMs: [10, 20] }
    const { boot, base } = await bootOnFreePort(sclang)
    const first = await boot.next()
    await first.lang.send({ address: '/usyn/bootfailed', args: [first.token] }, first.nodePort)
    const second = await boot.next()
    expect(second.scsynthPort).toBe(base)
    actAsScsynth(await squat(base)) // this time scsynth started and bound its port
    actAsSclang(second.lang, second)
    await second.lang.send(ready(second, base), second.nodePort)
    expect((await boot.created).state).toBe('ready')
    expect(boot.spawns()).toBe(2)
  }, 15_000)

  it('decides on the OSC report and the port alone: a scsynth that printed nothing still ends startFailed after its retries', async () => {
    // Nothing about the device ever reaches the post stream: the old code waited
    // for a line, found none and failed as a UDP port clash, with no retry.
    const sclang = await sclangSaying('nothing about the audio device')
    sessionOverrides = { deviceRetryDelaysMs: [10, 20] }
    const { boot } = await bootOnFreePort(sclang)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const spawned = await boot.next()
      await spawned.lang.send(
        { address: '/usyn/bootfailed', args: [spawned.token] },
        spawned.nodePort,
      )
    }
    const err = await boot.created.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).reason).toBe('startFailed')
    expect((err as Error).message).toMatch(/it ended before it booted/)
    expect((err as Error).message).not.toMatch(/UDP port/)
    expect(boot.spawns()).toBe(3)
  }, 15_000)

  it('a /usyn/bootfailed that overtakes scsynth’s line is the device all the same: nothing waits for the line', async () => {
    const sclang = await sclangSaying("ERROR: AudioDeviceStart failed '!dev'", 3)
    sessionOverrides = { deviceRetryDelaysMs: [] }
    const posts: string[] = []
    const { boot } = await bootOnFreePort(sclang)
    boot.session()?.on('post', (line) => posts.push(line))
    const spawned = await boot.next()
    await spawned.lang.send(
      { address: '/usyn/bootfailed', args: [spawned.token] },
      spawned.nodePort,
    )
    const err = await boot.created.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).reason).toBe('startFailed')
    expect(posts.join('\n')).not.toMatch(/AudioDeviceStart/) // decided before the line came
  }, 15_000)

  it('a device line in the post stream on a port another process holds: the next port, never a device retry', async () => {
    const sclang = await sclangSaying("ERROR: AudioDeviceStart failed '!dev'")
    sessionOverrides = { deviceRetryDelaysMs: [10, 20] }
    const posts: string[] = []
    const base = await freePortRun(2)
    const boot = await bootFake(
      null,
      5000,
      join(dir, 'run'),
      { start: base, end: base + 1 },
      sclang,
    )
    boot.session()?.on('post', (line) => posts.push(line))
    const first = await boot.next()
    await posted(posts, /AudioDeviceStart/)
    await squat(base)
    await first.lang.send(bootFailed(first), first.nodePort)
    const second = await boot.next()
    expect(second.scsynthPort).toBe(base + 1)
    expect(posts.join('\n')).toMatch(new RegExp(`could not take UDP port ${base}`))
    expect(posts.join('\n')).not.toMatch(/could not start the audio device/)
  }, 15_000)

  it('names ?ohw startFailed after its retries (the reason never comes from scsynth’s words), not a port clash', async () => {
    const sclang = await sclangSaying('get kAudioDevicePropertyStreamFormat error ?ohw')
    sessionOverrides = { outputDevice: 'Owner’s AirPods Max', deviceRetryDelaysMs: [10, 20] }
    const { boot } = await bootOnFreePort(sclang)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const spawned = await boot.next()
      await spawned.lang.send(
        { address: '/usyn/bootfailed', args: [spawned.token] },
        spawned.nodePort,
      )
    }
    const err = await boot.created.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).device).toBe('Owner’s AirPods Max')
    expect((err as ScDeviceError).reason).toBe('startFailed')
    expect((err as Error).message).not.toMatch(/UDP port/)
    expect(boot.spawns()).toBe(3)
  }, 15_000)

  it('asks again on every device retry whether the pin is the default output (#65 ship)', async () => {
    const answers = ['Some Other Out', 'Fake Out']
    let asked = 0
    sessionOverrides = {
      deviceRetryDelaysMs: [10],
      defaultOutputDevice: async () => answers[asked++] ?? null,
    }
    const { boot } = await bootOnFreePort()
    const first = await boot.next()
    expect(await wantIsDefault()).toBe('false')
    await first.lang.send({ address: '/usyn/bootfailed', args: [first.token] }, first.nodePort)
    await boot.next()
    expect(await wantIsDefault()).toBe('true')
    expect(asked).toBe(2)
  }, 15_000)

  it('emits audioDevice when the nominal rate moves and when the device stalls, while ready', async () => {
    const scsynth = await fakeScsynth()
    const { session } = await bootReady(scsynth)
    const events: unknown[] = []
    session.on('audioDevice', (event) => events.push(event))
    const next = () =>
      new Promise<unknown>((resolve) => {
        const length = events.length
        const timer = setInterval(() => {
          if (events.length > length) {
            clearInterval(timer)
            resolve(events[length])
          }
        }, 20)
      })
    let event = next()
    scsynth.statusReply = {
      address: '/status.reply',
      args: [1, 7, 1, 2, 2, 0.5, 1.0, 24000, 24000],
    }
    expect(await event).toEqual({ kind: 'rateChanged', nominal: 48000, actual: 24000 })
    event = next()
    scsynth.statusReply = null
    expect(await event).toEqual({ kind: 'stalled', nominal: 48000, actual: 0 })
  }, 15_000)
})
