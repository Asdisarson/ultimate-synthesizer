import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { findSclang, ugenPluginsDirFor } from './find-sc.js'
import { type DecodedMessage, isDecodedBundle } from './osc/types.js'
import { OscUdpPort } from './osc/udp.js'
import { isUdpPortFree } from './server/port-lease.js'
import { isPidAlive, ScSession, type SessionState } from './session.js'

/**
 * Real SuperCollider: sessions on one machine never collide (#39) — the app
 * beside a headless MCP, two app instances, two test runs. Each session leases
 * its scsynth port, boots only its own scsynth, and never quits or adopts one
 * it didn't start. "Foreign" scsynths here are started by hand, with no -P —
 * like a session from code that predates the confinement. Gated behind
 * SC_INTEGRATION=1. Sound: a 440 Hz test tone at amp 0.05, a few times.
 */

const BOOT_TIMEOUT_MS = 30_000

interface Booted {
  readonly session: ScSession
  readonly root: string
  readonly runDir: string
  readonly audioDir: string
}

const roots: string[] = []
const sessions: ScSession[] = []
const foreign: ChildProcess[] = []
/** Every SC pid any session here reported: none may be left running at the end. */
const scPids = new Set<number>()
let stranger: OscUdpPort | null = null
const replies: { readonly from: number; readonly msg: DecodedMessage }[] = []

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose().catch(() => {})))
  for (const child of foreign.splice(0)) await stop(child)
})

afterAll(async () => {
  await stranger?.close()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

async function boot(
  name: string,
  opts: { scsynthPort?: number; bootTimeoutMs?: number } = {},
): Promise<Booted> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `usyn-concurrent-${name}-`)))
  roots.push(root)
  const runDir = join(root, 'run')
  const audioDir = join(root, 'audio')
  let created: ScSession | null = null
  try {
    const session = await ScSession.create(
      { runDir, audioDir, bootTimeoutMs: BOOT_TIMEOUT_MS, ...opts },
      (booting) => {
        created = booting
        sessions.push(booting)
      },
    )
    for (const pid of Object.values(await pidsOf(runDir))) if (pid) scPids.add(pid)
    return { session, root, runDir, audioDir }
  } catch (err) {
    const log = (created as ScSession | null)?.postLog(40).join('\n') ?? ''
    throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}\n${log}`)
  }
}

async function pidsOf(runDir: string): Promise<{ sclang: number | null; scsynth: number | null }> {
  return JSON.parse(await readFile(join(runDir, 'pids.json'), 'utf8'))
}

/** A socket that is no session's: it sends scsynth commands with no credentials. */
async function strangerSocket(): Promise<OscUdpPort> {
  if (stranger) return stranger
  const socket = new OscUdpPort()
  await socket.open()
  socket.on('message', (packet, from) => {
    if (!isDecodedBundle(packet)) replies.push({ from: from.port, msg: packet })
  })
  stranger = socket
  return socket
}

/**
 * Send `address` once to the scsynth on `port`; resolve on the first reply
 * from that port that `match` takes. Commands go one at a time, so a reply
 * can't be another command's.
 */
async function ask(
  port: number,
  address: string,
  args: (string | number)[],
  match: (msg: DecodedMessage) => boolean,
  timeoutMs = 3000,
): Promise<DecodedMessage> {
  const socket = await strangerSocket()
  const seen = replies.length
  socket.send({ address, args }, { port, host: '127.0.0.1' })
  for (let waited = 0; waited < timeoutMs; waited += 20) {
    const reply = replies.slice(seen).find((r) => r.from === port && match(r.msg))
    if (reply) return reply.msg
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`no reply to ${address} from port ${port} within ${timeoutMs}ms`)
}

/** /status of the scsynth on `port`: [numUGens, numSynths, numGroups, numSynthDefs]. */
async function statusOf(port: number): Promise<number[]> {
  const reply = await ask(port, '/status', [], (msg) => msg.address === '/status.reply')
  return reply.args.slice(1, 5).map((arg) => Number(arg.value))
}

/** A buffer command's outcome on the scsynth at `port`: true on /done, false on /fail. */
async function bufferCommand(port: number, address: string, args: (string | number)[]) {
  const reply = await ask(
    port,
    address,
    args,
    (msg) => (msg.address === '/done' || msg.address === '/fail') && msg.args[0]?.value === address,
  )
  return reply.address === '/done'
}

/**
 * #37's -P probe, against whatever answers on `booted`'s port: a /b_write into
 * the session's own audio dir lands there, one into its run dir is refused —
 * only that session's own scsynth is confined to exactly that dir.
 */
async function expectOwnConfinedScsynth({ session, audioDir, runDir }: Booted, bufnum: number) {
  const port = session.scsynthPort
  expect(await bufferCommand(port, '/b_alloc', [bufnum, 4, 1])).toBe(true)
  const inside = join(audioDir, 'recordings', `probe-${bufnum}.raw`)
  expect(await bufferCommand(port, '/b_write', [bufnum, inside, 'raw', 'int8', -1, 0, 0])).toBe(
    true,
  )
  expect(existsSync(inside)).toBe(true)
  const outside = join(runDir, `probe-${bufnum}.raw`)
  expect(await bufferCommand(port, '/b_write', [bufnum, outside, 'raw', 'int8', -1, 0, 0])).toBe(
    false,
  )
  expect(existsSync(outside)).toBe(false)
  expect(await bufferCommand(port, '/b_free', [bufnum])).toBe(true)
}

/** The session's master output over half a second, with a quiet tone playing. */
async function hearsItself(session: ScSession, name: string): Promise<boolean> {
  const tone = session.playTestTone(440, 0.05)
  try {
    const { analysis } = await session.record({ seconds: 0.5, name })
    return !analysis.silent
  } finally {
    tone.release()
  }
}

/** A free UDP port outside the sessions' scan range (57117–57140). */
async function freePortAbove(start: number): Promise<number> {
  for (let port = start; port < start + 40; port++) if (await isUdpPortFree(port)) return port
  throw new Error(`no free port from ${start}`)
}

/**
 * A scsynth no session started, with no -P, answering on `port` — started by
 * hand the way another program (or this app's older code) would.
 */
async function foreignScsynth(port: number): Promise<ChildProcess> {
  const sclang = findSclang()
  const scsynth = join(dirname(dirname(sclang)), 'Resources', 'scsynth')
  const child = spawn(
    scsynth,
    [
      ...['-u', String(port), '-B', '127.0.0.1', '-i', '0', '-o', '2'],
      ...['-R', '0', '-D', '0', '-l', '2', '-U', ugenPluginsDirFor(sclang)],
    ],
    { stdio: 'ignore' },
  )
  foreign.push(child)
  for (let waited = 0; ; waited += 250) {
    try {
      await statusOf(port)
      return child
    } catch (err) {
      if (waited > 15_000 || child.exitCode !== null) throw err
    }
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  child.kill('SIGKILL')
  await exited
}

function stateChanges(session: ScSession): SessionState[] {
  const states: SessionState[] = []
  session.on('state', (state) => states.push(state))
  return states
}

describe('concurrent SuperCollider sessions on one machine (#39)', () => {
  it('two sessions booted at once: both ready on ports of their own, each with its own confined scsynth; disposing one leaves the other playing', async () => {
    const [a, b] = await Promise.all([boot('a'), boot('b')])
    expect(a.session.state).toBe('ready')
    expect(b.session.state).toBe('ready')
    expect(a.session.scsynthPort).not.toBe(b.session.scsynthPort)
    const [pidsA, pidsB] = [await pidsOf(a.runDir), await pidsOf(b.runDir)]
    expect(pidsA.scsynth).not.toBe(pidsB.scsynth)
    expect(isPidAlive(pidsA.scsynth as number)).toBe(true)
    expect(isPidAlive(pidsB.scsynth as number)).toBe(true)

    // The -P probe beside another live session talks to the session's own scsynth.
    await expectOwnConfinedScsynth(a, 1001)
    await expectOwnConfinedScsynth(b, 1002)

    // Each accepts only its own replies: a tone on A ends on A, never on B.
    const endedOnB: number[] = []
    b.session.on('nodeEnd', (id) => endedOnB.push(id))
    const endedOnA = new Promise<number>((resolve) => a.session.on('nodeEnd', resolve))
    const tone = a.session.playTestTone(440, 0.05)
    tone.free()
    expect(await endedOnA).toBe(tone.nodeId)
    expect(endedOnB).toEqual([])

    const statesOfB = stateChanges(b.session)
    await a.session.dispose()
    expect(isPidAlive(pidsA.scsynth as number)).toBe(false)
    expect(await hearsItself(b.session, 'b-after-a')).toBe(true)
    expect(isPidAlive(pidsB.scsynth as number)).toBe(true)
    expect(statesOfB).toEqual([])
  })

  it('a session started while another is mid-boot gets a port of its own, and the first one’s scsynth survives', async () => {
    const first = boot('first')
    await new Promise((resolve) => setTimeout(resolve, 600))
    const [a, b] = await Promise.all([first, boot('second')])
    expect(a.session.scsynthPort).not.toBe(b.session.scsynthPort)
    const statesOfA = stateChanges(a.session)
    expect(await hearsItself(a.session, 'first')).toBe(true)
    expect(await hearsItself(b.session, 'second')).toBe(true)
    expect(isPidAlive((await pidsOf(a.runDir)).scsynth as number)).toBe(true)
    expect(statesOfA).toEqual([])
  })

  it('a session told to use another live session’s port refuses at once, and the other plays on', async () => {
    const a = await boot('owner')
    const statesOfA = stateChanges(a.session)
    const started = Date.now()
    await expect(boot('intruder', { scsynthPort: a.session.scsynthPort })).rejects.toThrow(
      new RegExp(`UDP port ${a.session.scsynthPort} is held by another session`),
    )
    expect(Date.now() - started).toBeLessThan(5000)
    expect(isPidAlive((await pidsOf(a.runDir)).scsynth as number)).toBe(true)
    expect(await hearsItself(a.session, 'owner')).toBe(true)
    expect(statesOfA).toEqual([])
  })

  it('a session told to boot onto a scsynth it did not start fails fast — never quitting it, never adopting it', async () => {
    const port = await freePortAbove(57_150)
    const other = await foreignScsynth(port)
    const before = await statusOf(port)

    const started = Date.now()
    await expect(
      boot('onto-foreign', { scsynthPort: port, bootTimeoutMs: 60_000 }),
    ).rejects.toThrow(new RegExp(`scsynth could not take UDP port ${port}`))
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(other.exitCode).toBeNull()
    expect(other.signalCode).toBeNull()
    // Untouched: no SynthDefs, no node tree of ours on it.
    expect(await statusOf(port)).toEqual(before)
  })

  it('disposing a session whose scsynth died never /quits whoever holds the port next', async () => {
    const a = await boot('crashing')
    const port = a.session.scsynthPort
    const crashed = new Promise<void>((resolve) =>
      a.session.on('state', (state) => {
        if (state === 'crashed') resolve()
      }),
    )
    process.kill((await pidsOf(a.runDir)).scsynth as number, 'SIGKILL')
    await crashed
    const next = await foreignScsynth(port)

    await a.session.dispose()
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(next.exitCode).toBeNull()
    expect(next.signalCode).toBeNull()
    await statusOf(port)
  })

  it('leaves no SC process behind', async () => {
    expect(scPids.size).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect([...scPids].filter((pid) => isPidAlive(pid))).toEqual([])
  })
})
