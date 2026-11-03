import { type ChildProcess, execFile, fork, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { TEST_AUDIO_DEVICE_NAME } from '../../../tests/setup/test-audio-device.js'
import { findSclang, ugenPluginsDirFor } from './find-sc.js'
import { type DecodedMessage, isDecodedBundle } from './osc/types.js'
import { OscUdpPort } from './osc/udp.js'
import { defaultPortLeaseDir, isUdpPortFree } from './server/port-lease.js'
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
/** Sessions in processes of their own (forkSession): this test's children. */
const children: ChildProcess[] = []
/** Every SC pid any session here reported: none may be left running at the end. */
const scPids = new Set<number>()
let stranger: OscUdpPort | null = null
const replies: { readonly from: number; readonly msg: DecodedMessage }[] = []

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose().catch(() => {})))
  for (const child of foreign.splice(0)) await stop(child)
  for (const child of children.splice(0)) await endChild(child)
})

afterAll(async () => {
  await stranger?.close()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

async function boot(
  name: string,
  opts: { scsynthPort?: number; bootTimeoutMs?: number } = {},
  onRunDir?: (runDir: string) => void,
): Promise<Booted> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `usyn-concurrent-${name}-`)))
  roots.push(root)
  const runDir = join(root, 'run')
  onRunDir?.(runDir)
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

/**
 * Resolves once the session booting in `runDir()` is mid-boot: its sclang has
 * reported the scsynth it started (/usyn/scsynthpid), and pids.json names it.
 * Driven by that report, not by a guessed delay (#40).
 */
async function midBoot(runDir: () => string | null, timeoutMs = BOOT_TIMEOUT_MS): Promise<void> {
  for (const until = Date.now() + timeoutMs; Date.now() < until; ) {
    const dir = runDir()
    const pids = dir ? await pidsOf(dir).catch(() => null) : null
    if (typeof pids?.scsynth === 'number') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`no scsynth recorded in ${runDir()} within ${timeoutMs}ms`)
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
 * hand the way another program (or this app's older code) would, on BlackHole 16ch.
 */
async function foreignScsynth(port: number): Promise<ChildProcess> {
  const sclang = findSclang()
  const scsynth = join(dirname(dirname(sclang)), 'Resources', 'scsynth')
  const child = spawn(
    scsynth,
    [
      ...['-u', String(port), '-B', '127.0.0.1', '-i', '0', '-o', '2'],
      ...['-R', '0', '-D', '0', '-l', '2', '-U', ugenPluginsDirFor(sclang)],
      // Pinned like every test's SC (#65, 65.7): never the default output or the mic.
      ...['-H', TEST_AUDIO_DEVICE_NAME],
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

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const CHILD_SCRIPT = fileURLToPath(new URL('./session.cross-process.child.mjs', import.meta.url))

/**
 * The built package the child imports — built here, from this tree, so the
 * other process runs the same code as this one (vitest runs src; Node alone
 * can't).
 */
async function buildScCore(): Promise<string> {
  await promisify(execFile)(
    join(REPO_ROOT, 'node_modules', '.bin', 'tsc'),
    ['-b', 'packages/sc-core'],
    {
      cwd: REPO_ROOT,
    },
  )
  return join(REPO_ROOT, 'packages', 'sc-core', 'dist', 'index.js')
}

/** What session.cross-process.child.mjs says over IPC. */
type ChildMessage =
  | { type: 'leaseDir'; defaultDir: string }
  | { type: 'ready'; scsynthPort: number }
  | { type: 'nodeEnd'; nodeId: number }
  | { type: 'eval'; id: string; ok: boolean; result?: string }
  | { type: 'tone'; nodeId: number }
  | { type: 'disposed'; postLog: string[] }
  | { type: 'error'; message: string }

/**
 * A session in a process of its own (this test's child), booting in `root`
 * and leasing in `leaseDir`, started with `env` (its own TMPDIR and HOME).
 */
function forkSession(
  distIndex: string,
  root: string,
  leaseDir: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const child = fork(CHILD_SCRIPT, [distIndex, root, leaseDir], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env,
  })
  children.push(child)
  return child
}

/** The child's next message of `type`; rejects on its boot error or its exit. */
function nextFromChild<T extends ChildMessage['type']>(
  child: ChildProcess,
  type: T,
  match: (msg: Extract<ChildMessage, { type: T }>) => boolean = () => true,
): Promise<Extract<ChildMessage, { type: T }>> {
  return new Promise((resolve, reject) => {
    const onMessage = (msg: ChildMessage) => {
      if (msg.type === 'error') done(() => reject(new Error(`child: ${msg.message}`)))
      else if (msg.type === type && match(msg as Extract<ChildMessage, { type: T }>)) {
        done(() => resolve(msg as Extract<ChildMessage, { type: T }>))
      }
    }
    const onExit = (code: number | null) =>
      done(() => reject(new Error(`child exited (${code}) before its ${type}`)))
    const done = (settle: () => void) => {
      child.off('message', onMessage)
      child.off('exit', onExit)
      settle()
    }
    child.on('message', onMessage)
    child.once('exit', onExit)
  })
}

let evalIds = 0
async function evalInChild(child: ChildProcess, code: string): Promise<string | undefined> {
  const id = `e${evalIds++}`
  const reply = nextFromChild(child, 'eval', (msg) => msg.id === id)
  child.send({ type: 'eval', id, code })
  const { ok, result } = await reply
  if (!ok) throw new Error(`child eval failed: ${result}`)
  return result
}

/** The child disposes its session and exits; it alone is signalled, and only if it won't. */
async function endChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  if (child.connected) child.disconnect() // it disposes its session, then exits
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
  await exited
  clearTimeout(timer)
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
    let firstRunDir: string | null = null
    const first = boot('first', {}, (runDir) => {
      firstRunDir = runDir
    })
    first.catch(() => {})
    await midBoot(() => firstRunDir)
    expect(sessions[0]?.state).toBe('booting')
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

  it('a session in another process, started while this one is mid-boot: each takes only its own replies, every time (#40)', async () => {
    const distIndex = await buildScCore()
    const childRoot = await realpath(await mkdtemp(join(tmpdir(), 'usyn-concurrent-child-')))
    roots.push(childRoot)
    // Another TMPDIR and HOME than this process's, as a sandboxed agent's MCP
    // has beside the app (#40 review): the lease dir must not follow either.
    const childEnv = {
      ...process.env,
      TMPDIR: join(childRoot, 'tmp'),
      HOME: join(childRoot, 'home'),
    }
    await mkdir(childEnv.TMPDIR, { recursive: true })
    await mkdir(childEnv.HOME, { recursive: true })
    // The lease dir this process's sessions use (the shared test one, never the user's).
    const leaseDir = defaultPortLeaseDir()
    const child = forkSession(distIndex, childRoot, leaseDir, childEnv)
    const childDefault = nextFromChild(child, 'leaseDir')
    const childReady = nextFromChild(child, 'ready')
    childReady.catch(() => {})
    // Its default lease dir, derived under the other TMPDIR and HOME, is the
    // one this process derives from the real passwd home (here stubbed for
    // tests, tests/setup): computed, never written.
    const realOs = await vi.importActual<typeof import('node:os')>('node:os')
    expect((await childDefault).defaultDir).toBe(
      defaultPortLeaseDir({ homedir: realOs.userInfo().homedir }),
    )
    // This one boots while the other process's session is mid-boot.
    await midBoot(() => join(childRoot, 'run'))
    const here = await boot('here')
    const { scsynthPort } = await childReady
    expect(scsynthPort).not.toBe(here.session.scsynthPort)
    const childPids = await pidsOf(join(childRoot, 'run'))
    for (const pid of Object.values(childPids)) if (pid) scPids.add(pid)
    // One lease dir, both leases in it: the other process's names that process.
    expect(
      JSON.parse(await readFile(join(leaseDir, `udp-${scsynthPort}.lock`), 'utf8')),
    ).toMatchObject({ pid: child.pid })

    // sclang's replies: evals interleaved across both processes, each answer its own.
    for (let round = 0; round < 5; round++) {
      const [mine, theirs] = await Promise.all([
        here.session.eval(`"here-${round}"`),
        evalInChild(child, `"there-${round}"`),
      ])
      expect(mine.result).toBe(`here-${round}`)
      expect(theirs).toBe(`there-${round}`)
    }

    // scsynth's replies: node ends — the two number their nodes alike, so a
    // stray /n_end would land as an extra one.
    const endedHere: number[] = []
    const endedThere: number[] = []
    here.session.on('nodeEnd', (id) => endedHere.push(id))
    child.on('message', (msg: ChildMessage) => {
      if (msg.type === 'nodeEnd') endedThere.push(msg.nodeId)
    })
    const tonesHere: number[] = []
    const tonesThere: number[] = []
    for (let round = 0; round < 3; round++) {
      const tone = here.session.playTestTone(440, 0.05)
      const ended = new Promise<void>((resolve) =>
        here.session.on('nodeEnd', (id) => id === tone.nodeId && resolve()),
      )
      tone.free()
      await ended
      tonesHere.push(tone.nodeId)
      const toneThere = nextFromChild(child, 'tone')
      child.send({ type: 'tone' })
      tonesThere.push((await toneThere).nodeId)
    }
    // A round trip each way after the last tone: any stray /n_end has landed by now.
    expect((await here.session.eval('"settled"')).result).toBe('settled')
    expect(await evalInChild(child, '"settled"')).toBe('settled')
    expect(endedHere).toEqual(tonesHere)
    expect(endedThere).toEqual(tonesThere)

    // The other process goes; this one plays on.
    const statesHere = stateChanges(here.session)
    const disposed = nextFromChild(child, 'disposed')
    child.send({ type: 'dispose' })
    const { postLog: childLog } = await disposed
    await endChild(child)
    // Neither got its port by A5's retry: the leases kept them apart, not a
    // collision caught late. And each confirmed its own scsynth by lsof.
    for (const log of [childLog, here.session.postLog(500)]) {
      expect(
        log.filter((line) => /could not take UDP port|lsof missing or unable/.test(line)),
      ).toEqual([])
    }
    expect(isPidAlive(childPids.scsynth as number)).toBe(false)
    expect(await hearsItself(here.session, 'here-after-there')).toBe(true)
    expect(statesHere).toEqual([])
  })

  it('leaves no SC process behind', async () => {
    expect(scPids.size).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect([...scPids].filter((pid) => isPidAlive(pid))).toEqual([])
  })
})
