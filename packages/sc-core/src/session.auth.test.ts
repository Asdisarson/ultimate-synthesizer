import { type ChildProcess, spawn } from 'node:child_process'
import { createSocket, type Socket } from 'node:dgram'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodePacket } from './osc/decode.js'
import { encodePacket } from './osc/encode.js'
import { type DecodedMessage, isDecodedBundle, type OscMessage } from './osc/types.js'
import { OscUdpPort } from './osc/udp.js'
import { isPidAlive, ScSession, type SessionState } from './session.js'

/**
 * sclang→Node authentication against the real ScSession, CI-safe (no SC).
 *
 * "sclang" is an idle shell script that announces its pid and `-u` port on
 * stdout; the test then plays sclang (from a UDP socket on that port, or a
 * fallback port) and scsynth (an OscUdpPort the session is pointed at), reading
 * the session token and Node's port out of the generated bootstrap.scd — the
 * same contract real sclang gets. Strangers are other local sockets.
 */

let dir: string
let cleanups: (() => unknown)[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-auth-'))
  cleanups = []
})

afterEach(async () => {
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
  readonly token: string
  /** Node's session socket, as written into the bootstrap. */
  readonly nodePort: number
}

const STATUS = (numUGens: number): OscMessage => ({
  address: '/status.reply',
  args: [1, numUGens, 1, 2, 2, 0.5, 1.0, 48000, 48000],
})

/** Answers /notify and /status like scsynth. `beforeStatus` runs first; the reply follows a beat later. */
class FakeScsynth {
  readonly socket = new OscUdpPort()
  beforeStatus: (() => void) | null = null

  async open(): Promise<this> {
    await this.socket.open()
    this.socket.on('message', (packet, from) => {
      if (isDecodedBundle(packet)) return
      if (packet.address === '/notify') {
        this.socket.send({ address: '/done', args: ['/notify'] }, { port: from.port })
      } else if (packet.address === '/status') {
        const hook = this.beforeStatus
        if (!hook) {
          this.socket.send(STATUS(7), { port: from.port })
          return
        }
        hook()
        setTimeout(() => this.socket.send(STATUS(7), { port: from.port }), 20)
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

  /** Bind `port` on 127.0.0.1, or null if it is taken. */
  static bind(port: number): Promise<Peer | null> {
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

/** Plays sclang on `peer`: answers evals with "2" and exits the fake process on shutdown. */
function actAsSclang(peer: Peer, spawned: Spawned): void {
  peer.onMessage = (msg, fromPort) => {
    if (msg.address === '/usyn/evalfile' && msg.args[0]?.value === spawned.token) {
      void peer.send(
        { address: '/usyn/eval', args: [spawned.token, msg.args[1]?.value as string, 1, '2'] },
        fromPort,
      )
    } else if (msg.address === '/usyn/shutdown' && msg.args[0]?.value === spawned.token) {
      killQuietly(spawned.pid)
    }
  }
}

function killQuietly(pid: number): void {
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

/** Boot a session against the idle fake; `spawns()` yields each (re)spawn of "sclang". */
async function bootFake(scsynth: FakeScsynth, bootTimeoutMs = 5000) {
  const runDir = join(dir, 'run')
  const queue: Spawned[] = []
  const waiters: ((spawned: Spawned) => void)[] = []
  let session: ScSession | null = null
  const created = ScSession.create(
    {
      sclangPath: await idleSclang(),
      scsynthPort: scsynth.port,
      runDir,
      recordingsDir: join(dir, 'recordings'),
      bootTimeoutMs,
    },
    (booting) => {
      session = booting
      cleanups.push(() => booting.dispose())
      booting.on('post', (line) => {
        const match = SPAWN_LINE.exec(line)
        if (!match) return
        const pid = Number(match[1])
        cleanups.push(() => killQuietly(pid))
        // The bootstrap is written before sclang is spawned.
        void readFile(join(runDir, 'bootstrap.scd'), 'utf8').then((code) => {
          const spawned: Spawned = {
            pid,
            requestedPort: Number(match[2]),
            token: /var token = "([^"]+)";/.exec(code)?.[1] ?? '',
            nodePort: Number(/var nodeAddr = NetAddr\("127\.0\.0\.1", (\d+)\);/.exec(code)?.[1]),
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
  return { created, next, session: () => session }
}

const ready = (spawned: Spawned, scsynthPort: number, scsynthPid = -1): OscMessage => ({
  address: '/usyn/ready',
  args: [spawned.token, scsynthPort, scsynthPid, 1000],
})

/** Boot through a genuine handshake from the requested port. */
async function bootReady(scsynth: FakeScsynth) {
  const boot = await bootFake(scsynth)
  const spawned = await boot.next()
  const lang = await Peer.bind(spawned.requestedPort)
  if (!lang) throw new Error(`requested lang port ${spawned.requestedPort} is taken`)
  actAsSclang(lang, spawned)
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

describe('ScSession authenticates sclang→Node OSC', () => {
  it('ignores forged /usyn/ready, so a stranger cannot pick the pid dispose() SIGKILLs', async () => {
    const victim: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' })
    const victimPid = victim.pid as number
    cleanups.push(() => killQuietly(victimPid))
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth)
    const spawned = await boot.next()
    const lang = await Peer.bind(spawned.requestedPort)
    if (!lang) throw new Error('requested lang port taken')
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
    expect(pids).toEqual({ sclang: spawned.pid, scsynth: null })
    await session.dispose()
    expect(isPidAlive(victimPid)).toBe(true)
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
    // Someone else holds the requested port, so sclang bound one of the next nine.
    const squatter = await Peer.bind(spawned.requestedPort)
    if (!squatter) throw new Error('requested lang port taken')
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
    expect(lang.addresses()).toEqual(['/usyn/evalfile', '/usyn/shutdown'])
  })

  it('never sends the token to the requested port when boot fails before /usyn/ready', async () => {
    const scsynth = await new FakeScsynth().open()
    cleanups.push(() => scsynth.socket.close())
    const boot = await bootFake(scsynth, 800)
    const spawned = await boot.next()
    const squatter = await Peer.bind(spawned.requestedPort)
    if (!squatter) throw new Error('requested lang port taken')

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
    // Our first socket still holds the old port, so the reboot asked for another.
    expect(respawned.requestedPort).not.toBe(spawned.requestedPort)
    const lang2 = await Peer.bind(respawned.requestedPort)
    if (!lang2) throw new Error('requested lang port taken')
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
})
