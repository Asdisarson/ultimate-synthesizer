import { createSocket } from 'node:dgram'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavFile } from './audio/analyze.js'
import { ENGINE_IDS } from './engines/catalog.js'
import { ugenPluginsDirFor } from './find-sc.js'
import { encodePacket } from './osc/encode.js'
import { numericArgs, type OscArg } from './osc/types.js'
import { OscUdpPort } from './osc/udp.js'
import {
  CLICK_GROUP,
  ENGINES_GROUP,
  engineGroupId,
  engineGroupIds,
  MODULATION_GROUP,
  RECORDER_GROUP,
} from './server/layout.js'
import { ADD_TO_HEAD, type MeterFrame, ScServer } from './server/sc-server.js'
import { isPidAlive, ScSession } from './session.js'

/**
 * Real-SuperCollider integration: gated behind SC_INTEGRATION=1 (see
 * vitest.config.ts). One session boots for the whole file; the last test
 * proves clean teardown.
 */

let dir: string
let session: ScSession
let sclangPid: number | undefined
let scsynthPid: number | null = null
let postsBeforeReady = 0
/** Every 'master' the session announced, from the boot on. */
const masters: number[] = []
/** A second scsynth client, registered for notifications: sees /n_go, answers /g_queryTree. */
let probeSocket: OscUdpPort
let probe: ScServer
/** Probe voices: inside Node's ad-hoc block, far above what the session allocates. */
let nextProbeNode = 1_499_000_000

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-integration-'))
  let posts = 0
  session = await ScSession.create(
    {
      runDir: join(dir, 'run'),
      audioDir: join(dir, 'audio'),
    },
    (booting) => {
      booting.on('post', () => {
        posts += 1
      })
      booting.on('master', (nodeId) => masters.push(nodeId))
    },
  )
  postsBeforeReady = posts
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterAll(async () => {
  if (probe) {
    await probe
      .request(
        { address: '/notify', args: [0] },
        '/done',
        3000,
        (r) => r.args[0]?.value === '/notify',
      )
      .catch(() => {})
    probe.dispose()
    await probeSocket.close()
  }
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

interface TreeNode {
  readonly id: number
  /** null for a synth. */
  readonly children: TreeNode[] | null
}

/** The server's node tree, from `/g_queryTree 0` (no controls: `[flag, id, n, (id, n …)…]`). */
async function queryTree(): Promise<TreeNode> {
  const reply = await probe.request({ address: '/g_queryTree', args: [0, 0] }, '/g_queryTree.reply')
  const values = numericArgs(reply)
  let i = 1
  const read = (): TreeNode => {
    const id = values[i++] as number
    const count = values[i++] as number
    if (count < 0) return { id, children: null }
    return { id, children: Array.from({ length: count }, read) }
  }
  return read()
}

const childIds = (node: TreeNode | undefined) => (node?.children ?? []).map((child) => child.id)

/** The tree of server/layout.ts: group 1 → ENGINES (every engine's group, the later ones included) → … → master, the recorder group and the click group at the root tail. */
async function expectEngineTree(master: number): Promise<TreeNode> {
  const root = await queryTree()
  const top = childIds(root)
  // After group 1: MODULATION (#92), then ENGINES, then the rest (layout.ts).
  expect(top[top.indexOf(1) + 1]).toBe(MODULATION_GROUP)
  expect(top[top.indexOf(1) + 2]).toBe(ENGINES_GROUP)
  expect(top.indexOf(master)).toBeGreaterThan(top.indexOf(ENGINES_GROUP))
  const engines = root.children?.find((node) => node.id === ENGINES_GROUP)
  expect(childIds(engines)).toEqual(engineGroupIds())
  for (const group of engines?.children ?? []) expect(group.children).not.toBeNull()
  return root
}

/** `/s_new` a voice into `group` from the probe; resolves with its `/n_go` [id, parent, …]. */
async function spawnInto(group: number, params: Record<string, number>): Promise<number[]> {
  const nodeId = nextProbeNode++
  const args: OscArg[] = ['usyn-subtractive', nodeId, ADD_TO_HEAD, group]
  for (const [key, value] of Object.entries(params)) args.push(key, value)
  const go = await probe.request({ address: '/s_new', args }, '/n_go', 3000, (reply) => {
    return reply.args[0]?.value === nodeId
  })
  return numericArgs(go)
}

describe('ScSession against real SuperCollider', () => {
  it('boots to ready with a live scsynth', async () => {
    expect(session.state).toBe('ready')
    const status = await session.status()
    expect(status.sampleRate).toBeGreaterThan(22_000)
    // the master synth is running
    expect(status.numSynths).toBeGreaterThanOrEqual(1)
  })

  it('streams boot output to a listener attached before create resolves', () => {
    expect(postsBeforeReady).toBeGreaterThanOrEqual(1)
  })

  it('installs every engine SynthDef during boot: the failure list is empty', () => {
    expect(session.synthDefFailures).toEqual([])
  })

  it('announces the boot-time tree, and builds it: group 1 → MODULATION → ENGINES → master, then the recorder group, then the click group last', async () => {
    expect(masters).toHaveLength(1)
    const root = await expectEngineTree(masters[0] as number)
    // The root's tail: the master, the recorder's group, the click's group (layout.ts, #133).
    expect(childIds(root).slice(-3)).toEqual([masters[0], RECORDER_GROUP, CLICK_GROUP])
  })

  it('reports SuperCollider’s resource dir, where the default sample lives', () => {
    expect(session.resourceDir).not.toBeNull()
    expect(existsSync(join(session.resourceDir as string, 'sounds', 'a11wlk01.wav'))).toBe(true)
  })

  it('gives scsynth the install’s core plugins dir as its only UGen plugins dir', async () => {
    // asOptionsString turned the one-dir array into scsynth's -U argument.
    expect(session.ugenPluginsDir).toBe(ugenPluginsDirFor(session.sclangPath))
    const configured = await session.eval('Server.default.options.ugenPluginsPath.asArray.size')
    expect(configured.result).toBe('1')
    const first = await session.eval('Server.default.options.ugenPluginsPath.asArray.first')
    expect(first.result).toBe(session.ugenPluginsDir)
  })

  it('/s_new into each engine group gets /n_go there', async () => {
    for (const engine of ENGINE_IDS) {
      const [nodeId, parent] = await spawnInto(engineGroupId(engine), { amp: 0 })
      expect(parent).toBe(engineGroupId(engine))
      probe.nFree(nodeId as number)
    }
  })

  it('evaluates sclang and returns the result over OSC', async () => {
    const result = await session.eval('1 + 1')
    expect(result.ok).toBe(true)
    expect(result.result).toBe('2')
  })

  it('returns structured errors for runtime failures', async () => {
    const result = await session.eval('Error("deliberate integration failure").throw')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('deliberate integration failure')
  })

  it('reports syntax errors instead of silently returning nil', async () => {
    const result = await session.eval('1 +')
    expect(result.ok).toBe(false)
    expect(result.syntaxError).toBe(true)
    expect(result.error).toMatch(/syntax error/i)
  })

  it('streams async posts into the post log', async () => {
    await session.eval('"usyn-post-marker".postln')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(session.postLog(200).some((line) => line.includes('usyn-post-marker'))).toBe(true)
  })

  it('plays a tone, records it, and the analysis hears 440 Hz', async () => {
    const tone = session.playTestTone(440, 0.4)
    try {
      const { analysis, path } = await session.record({ seconds: 2, name: 'tone-test' })
      expect(path).toContain('tone-test')
      expect(analysis.silent).toBe(false)
      expect(analysis.rmsDb).toBeGreaterThan(-40)
      expect(analysis.clipped).toBe(false)
      expect(analysis.f0Hz).not.toBeNull()
      expect(Math.abs((analysis.f0Hz as number) - 440)).toBeLessThan(5)
      // spectral summary: a pure sine through the master chain stays a pure sine
      expect(Math.abs((analysis.spectrum?.centroidHz as number) - 440)).toBeLessThan(10)
      expect(analysis.spectrum?.flatness as number).toBeLessThan(0.01)
      expect(analysis.spectrum?.silentFrameFraction as number).toBeLessThan(0.05)
      const tuned = await analyzeWavFile(path, { f0Hz: 440 })
      expect(tuned.spectrum?.harmonicity as number).toBeGreaterThan(0.95)
    } finally {
      tone.release()
    }
  })

  it('meters flow while sound plays', async () => {
    const frames: MeterFrame[] = []
    const onMeter = (m: MeterFrame) => {
      frames.push(m)
    }
    session.on('meter', onMeter)
    const tone = session.playTestTone(330, 0.3)
    await new Promise((resolve) => setTimeout(resolve, 800))
    tone.release()
    session.off('meter', onMeter)
    expect(frames.length).toBeGreaterThan(5)
    expect(Math.max(...frames.map((f) => f.peaks[0] ?? 0))).toBeGreaterThan(0.01)
  })

  it('stopAll silences everything and the master chain respawns', async () => {
    session.playTestTone(220, 0.3)
    await session.stopAll()
    await new Promise((resolve) => setTimeout(resolve, 700))
    const { analysis } = await session.record({ seconds: 1, name: 'silence-test' })
    expect(analysis.rmsDb).toBeLessThan(-60)
    // a silent clip (< −80 dBFS) carries no spectral summary; the −80…−60 dBFS
    // null-or-finite guarantee is a unit test in audio.test.ts
    expect(analysis.spectrum === undefined).toBe(analysis.silent)
    // master respawned by ServerTree: still at least one synth alive
    const status = await session.status()
    expect(status.numSynths).toBeGreaterThanOrEqual(1)
  })

  it('stopAll returns with the tree rebuilt: /s_new into each engine group gets /n_go at once', async () => {
    await spawnInto(engineGroupId('subtractive'), { amp: 0 })
    const before = masters.length
    await session.stopAll()
    // Resolved by THIS CmdPeriod's /usyn/master, so the new tree is already there.
    expect(masters.length).toBe(before + 1)
    for (const engine of ENGINE_IDS) {
      const [nodeId, parent] = await spawnInto(engineGroupId(engine), { amp: 0 })
      expect(parent).toBe(engineGroupId(engine))
      probe.nFree(nodeId as number)
    }
    await expectEngineTree(masters.at(-1) as number)
  })

  it('recstarted arrives before recdone; a subtractive voice started on it is heard, recorder after master', async () => {
    const started: { at?: number; voice?: Promise<number[]>; tree?: Promise<TreeNode> } = {}
    const { analysis } = await session.record({
      seconds: 1,
      name: 'subtractive-test',
      onStarted: () => {
        started.at = Date.now()
        started.voice = spawnInto(engineGroupId('subtractive'), { freq: 220, amp: 0.05 })
        started.tree = queryTree()
      },
    })
    const doneAt = Date.now()
    const [voice] = (await started.voice) ?? []
    if (voice !== undefined) probe.nFree(voice)

    expect(started.at).toBeDefined()
    expect(started.at as number).toBeLessThan(doneAt)
    expect(analysis.silent).toBe(false)
    expect(analysis.rmsDb).toBeGreaterThan(-50)
    expect(analysis.clipped).toBe(false)
    expect(Number.isFinite(analysis.peak)).toBe(true)
    // Server.record puts its recorder in the recorder group (#133), after the master and before the click group.
    const tree = await started.tree
    const top = childIds(tree)
    expect(top.slice(-3)).toEqual([masters.at(-1), RECORDER_GROUP, CLICK_GROUP])
    const recorderGroup = tree?.children?.find((node) => node.id === RECORDER_GROUP)
    expect(recorderGroup?.children?.length).toBeGreaterThanOrEqual(1)
  })

  it('sets master volume over the direct OSC fast path', async () => {
    const tone = session.playTestTone(440, 0.4)
    session.setMasterVolume(-30)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const quiet = await session.record({ seconds: 1, name: 'quiet-test' })
    session.setMasterVolume(0)
    tone.release()
    expect(quiet.analysis.rmsDb).toBeLessThan(-25)
    expect(quiet.analysis.silent).toBe(false)
  })

  it('survives a garbage datagram and posts a dropped-OSC line', async () => {
    // Raw bytes from sclang's own socket to the session's: no NUL, so not OSC.
    const sent = await session.eval('~usynAddr.sendRaw(Int8Array[1, 2, 3]); "sent"')
    expect(sent.ok).toBe(true)
    // The eval reply rode the same socket after the garbage, so the drop is already handled.
    expect(session.state).toBe('ready')
    expect(session.postLog(50)).toContainEqual(
      expect.stringMatching(
        /^\[usyn\] dropped OSC packet from 127\.0\.0\.1:\d+ \(3 bytes\): unterminated OSC string$/,
      ),
    )
    expect((await session.eval('1 + 1')).result).toBe('2')
  })

  it('ignores forged sclang and scsynth replies from a stranger socket', async () => {
    const bootstrap = await readFile(join(dir, 'run', 'bootstrap.scd'), 'utf8')
    const token = /var token = "([^"]+)";/.exec(bootstrap)?.[1] as string
    const nodePort = Number(/var nodeAddr = NetAddr\("127\.0\.0\.1", (\d+)\);/.exec(bootstrap)?.[1])
    const stranger = new OscUdpPort()
    await stranger.open()
    const tone = session.playTestTone(440, 0.2)
    try {
      // Hijack the master node id — with the token (as if leaked) and without.
      stranger.send({ address: '/usyn/master', args: [token, 999_999] }, { port: nodePort })
      stranger.send({ address: '/usyn/master', args: [999_998] }, { port: nodePort })
      // Race scsynth's genuine reply with a forged one (scsynth answers on its next block).
      const pending = session.status()
      stranger.send(
        { address: '/status.reply', args: [1, 0, 0, 0, 0, 0, 0, 12_345, 12_345] },
        { port: nodePort },
      )
      expect((await pending).sampleRate).toBeGreaterThan(22_000)
      // Still the real master: the fast-path volume still attenuates.
      session.setMasterVolume(-30)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const { analysis } = await session.record({ seconds: 1, name: 'forged-test' })
      expect(analysis.silent).toBe(false)
      expect(analysis.rmsDb).toBeLessThan(-30)
    } finally {
      session.setMasterVolume(0)
      tone.release()
      await stranger.close()
    }
  })

  it('sclang ignores control from any socket but Node’s, even with the right token', async () => {
    const bootstrap = await readFile(join(dir, 'run', 'bootstrap.scd'), 'utf8')
    const token = /var token = "([^"]+)";/.exec(bootstrap)?.[1] as string
    const langPort = Number((await session.eval('NetAddr.langPort')).result)
    expect(langPort).toBeGreaterThan(0)
    // The scratch eval file now holds this: any further run of it bumps the counter.
    expect((await session.eval('~usynForgedProbe = (~usynForgedProbe ? 0) + 1')).result).toBe('1')

    const stranger = createSocket('udp4')
    await new Promise<void>((resolve) => stranger.bind(0, '127.0.0.1', resolve))
    try {
      // The right token, sent to sclang's real port — from a socket that isn't Node's.
      const forged = encodePacket({ address: '/usyn/evalfile', args: [token, 'forged-id'] })
      await new Promise((resolve) => stranger.send(forged, langPort, '127.0.0.1', resolve))
      // sclang handles its socket's datagrams in order, so once this record's
      // /usyn/recdone is back the forged one has been handled too — and the scratch
      // file was not rewritten meanwhile (only eval() writes it).
      await session.record({ seconds: 0.1, name: 'srcid-sync' })
      expect((await session.eval('~usynForgedProbe')).result).toBe('1')
    } finally {
      await new Promise<void>((resolve) => stranger.close(() => resolve()))
    }
  })

  it('disposes cleanly leaving no SC processes behind', async () => {
    // capture pids before disposal via the session internals we can observe
    const { readFile } = await import('node:fs/promises')
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    sclangPid = pids.sclang ?? undefined
    scsynthPid = pids.scsynth
    await session.dispose()
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (sclangPid) expect(isPidAlive(sclangPid)).toBe(false)
    if (scsynthPid) expect(isPidAlive(scsynthPid)).toBe(false)
  })
})
