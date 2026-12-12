import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { answersStatus, besideUserInstance, snapshotInstance } from '../scripts/user-instance.mjs'

let dir: string
let lockfile: string
const children: ChildProcess[] = []
const servers: FakeControlServer[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-user-instance-'))
  lockfile = join(dir, 'control.json')
})

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const server of servers.splice(0)) await server.close()
  await rm(dir, { recursive: true, force: true })
})

/**
 * The app's control server as the user-instance check sees it: 127.0.0.1, an
 * upgrade only with the lockfile token and no Origin, `status` answered by id.
 */
class FakeControlServer {
  readonly token = 'user-app-token-0123'
  statusCalls = 0
  #wss: WebSocketServer

  private constructor(wss: WebSocketServer) {
    this.#wss = wss
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const { id, method } = JSON.parse(String(raw))
        if (method !== 'status') return
        this.statusCalls += 1
        ws.send(JSON.stringify({ id, result: { sessionState: 'off', booted: false } }))
      })
    })
  }

  static async start(): Promise<FakeControlServer> {
    let token = ''
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (info: { origin?: string; req: IncomingMessage }) =>
        !info.origin && info.req.headers['x-usyn-token'] === token,
    })
    await new Promise<void>((resolve) => wss.once('listening', resolve))
    const server = new FakeControlServer(wss)
    token = server.token
    servers.push(server)
    return server
  }

  get port(): number {
    return (this.#wss.address() as AddressInfo).port
  }

  async close(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate()
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()))
  }
}

/** A live process standing in for the user's app pid, killable on demand. */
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

/** A port nothing listens on (bound, then released). */
async function closedPort(): Promise<number> {
  const server = await FakeControlServer.start()
  const { port } = server
  await server.close()
  servers.splice(servers.indexOf(server), 1)
  return port
}

async function writeLock(pid: number, port: number, token: string): Promise<void> {
  await writeFile(lockfile, JSON.stringify({ pid, port, token }), 'utf8')
}

/** A user instance that is really the app: a live pid whose lockfile names a server that answers. */
async function liveUserApp(): Promise<{ user: ChildProcess; server: FakeControlServer }> {
  const user = liveProcess()
  const server = await FakeControlServer.start()
  await writeLock(user.pid as number, server.port, server.token)
  return { user, server }
}

/** A TCP listener that accepts and then says nothing: no WS handshake. */
async function startMute(): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer(() => {})
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => sockets.add(socket))
  server.on('upgrade', () => {})
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

describe('answersStatus', () => {
  it('is true when the app answers an authenticated status call', async () => {
    const server = await FakeControlServer.start()
    expect(await answersStatus({ port: server.port, token: server.token })).toBe(true)
    expect(server.statusCalls).toBe(1)
  })

  it('is false when the token is wrong — the upgrade is refused', async () => {
    const server = await FakeControlServer.start()
    expect(await answersStatus({ port: server.port, token: 'not-the-token' })).toBe(false)
    expect(server.statusCalls).toBe(0)
  })

  it('is false at its timeout when nothing listens', async () => {
    expect(await answersStatus({ port: await closedPort(), token: 't' }, 1_000)).toBe(false)
  })

  it('is false at its timeout, not before, when a listener accepts and never answers', async () => {
    const mute = await startMute()
    const started = Date.now()
    expect(await answersStatus({ port: mute.port, token: 't' }, 300)).toBe(false)
    expect(Date.now() - started).toBeGreaterThanOrEqual(290)
    await mute.close()
  })
})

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
    const server = await FakeControlServer.start()
    await writeLock(pid, server.port, server.token)
    const before = await snapshotInstance(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toEqual({
      status: 'not-exercised',
      detail: `no live user instance (stale lockfile: pid ${pid} is dead)`,
    })
  })

  it('is NOT exercised when the pid is alive but no app answers on its port (a reused pid)', async () => {
    const stranger = liveProcess() // e.g. an unrelated process that got the crashed app's pid
    const port = await closedPort()
    await writeLock(stranger.pid as number, port, 'user-app-token-0123')
    const before = await snapshotInstance(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(before).toMatchObject({ pidAlive: true, answers: false, alive: false })
    expect(besideUserInstance(before, after)).toEqual({
      status: 'not-exercised',
      detail: `no live user instance (stale lockfile: pid ${stranger.pid} is alive, but no app answers an authenticated status call on port ${port} — a reused pid?)`,
    })
  })

  it('is ok when the live instance still answers and its lockfile is untouched', async () => {
    const { user, server } = await liveUserApp()
    const before = await snapshotInstance(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toEqual({
      status: 'ok',
      detail: `ran beside live user instance pid ${user.pid}: still alive and answering, control.json unchanged`,
    })
    expect(server.statusCalls).toBe(2)
  })

  it('fails when the user instance died during the run', async () => {
    const { user } = await liveUserApp()
    const before = await snapshotInstance(lockfile)
    user.kill('SIGKILL')
    await exited(user)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(`pid ${user.pid} is gone`),
    })
  })

  it('fails when the user instance stopped answering during the run (pid still alive)', async () => {
    const { server } = await liveUserApp()
    const before = await snapshotInstance(lockfile)
    await server.close()
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('no longer answers an authenticated status call'),
    })
  })

  it('fails when the run rewrote the user lockfile, even with identical content', async () => {
    const { user, server } = await liveUserApp()
    const before = await snapshotInstance(lockfile)
    await writeLock(user.pid as number, server.port, server.token)
    const later = new Date(Date.now() + 5_000)
    await utimes(lockfile, later, later)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('control.json changed'),
    })
  })

  it('fails when the run removed the user lockfile', async () => {
    await liveUserApp()
    const before = await snapshotInstance(lockfile)
    await rm(lockfile)
    const after = await snapshotInstance(lockfile)
    expect(besideUserInstance(before, after)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('control.json changed'),
    })
  })
})
