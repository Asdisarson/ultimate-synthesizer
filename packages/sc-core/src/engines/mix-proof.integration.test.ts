import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { channelRmsDb } from '../audio/analyze.js'
import { decodeWav } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { MODULATION_GROUP, RETURNS_GROUP, STRIPS_GROUP, stripNodeId } from '../server/layout.js'
import { ADD_BEFORE, ScServer, type ServerStatus, type TreeSynth } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { ENGINE_IDS } from './catalog.js'
import { insertDefName } from './mix/inserts.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The whole mix at once on real SuperCollider (#97; SC_INTEGRATION=1,
 * BlackHole 16ch): every strip full of the four heaviest inserts, both
 * returns, the master section and the modulation, all running together.
 * - Its CPU stays inside the budget #85 measured for the same load.
 * - A CmdPeriod under a held note brings all of it back, in order and
 *   sounding.
 * - An insert whose `/s_new` reaches the rebuilt tree late is freed.
 * Sound: one subtractive voice at velocity 40 (amp ≈ 0.09), on BlackHole.
 */

/** The four heaviest inserts of #85's worst case, in each strip's four slots. */
const HEAVY = ['phaser', 'eq', 'tape', 'chorus'] as const
const CHAIN = HEAVY.map(insertDefName)
/**
 * #85 measured this load at avg 12.6 %, peak 16.7 % of scsynth on an M2 Pro,
 * from probe defs alone. The build adds the strips, their meters, the
 * modulators and the assignments, and a test run shares the machine with the
 * rest of the suite: twice the measured average, and 2.5 × the peak (one
 * poll's `peakCPU` is noisy).
 *
 * #85's load was seven strips. The engine pack (#193) made it eleven, so the
 * budget grows with the strips: the same share a strip, not the same total (so the absolute budget no longer
 * promises voices any fixed share of scsynth).
 */
const STRIPS_MEASURED = 7
const AVG_CPU_BUDGET = (25 * ENGINE_IDS.length) / STRIPS_MEASURED
const PEAK_CPU_BUDGET = (42 * ENGINE_IDS.length) / STRIPS_MEASURED
const A3 = 57
const ENGINE = 'subtractive'

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer
/** Set: the next rebuilt tree gets this node as a stray insert before the rack hears of it. */
let strayOnRebuild: number | null = null

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-mix-proof-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0, cutoff: 2000 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  // Before the rack attaches, so it runs before the rack's own `master` listener:
  // an `/s_new` the rack sent just before the CmdPeriod, arriving after the rebuild.
  session.on('master', () => {
    if (strayOnRebuild === null) return
    const node = strayOnRebuild
    strayOnRebuild = null
    session.sNew(insertDefName('eq'), node, ADD_BEFORE, stripNodeId(ENGINE), {
      bus: session.buses.engineBuses[ENGINE_IDS.indexOf(ENGINE)] as number,
    })
  })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()

  for (const engine of ENGINE_IDS) {
    HEAVY.forEach((type, slot) => {
      rack.setInsert(engine, slot, { type })
    })
    rack.setStrip(engine, { sendReverb: 0.3, sendDelay: 0.3 })
  }
  rack.setReverb({ type: 'gverb', size: 0.6 })
  rack.setDelay({ pingPong: true })
  rack.setMasterSection({ lowDb: 2, highDb: -2, compThresholdDb: -20, compRatio: 4 })
  rack.setLfo(0, { shape: 'sine', sync: '1/4' })
  rack.setLfo(1, { shape: 'triangle', rateHz: 3 })
  rack.assign({
    source: { kind: 'lfo', index: 0 },
    target: { kind: 'param', engine: ENGINE, param: 'cutoff' },
    depth: 0.1,
  })
  rack.assign({
    source: { kind: 'lfo', index: 1 },
    target: { kind: 'insert', engine: ENGINE, slot: 1, param: 'midDb' },
    depth: 0.2,
  })
  rack.assign({
    source: { kind: 'macro', index: 0 },
    target: { kind: 'strip', engine: ENGINE, control: 'pan' },
    depth: 1,
  })
  await mixSettled()
})

/** The CmdPeriod test turns macro 1 up to pan the strip: back down, whatever it threw. */
afterEach(() => {
  rack.setMacro(0, 0)
})

afterAll(async () => {
  rack.dispose()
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

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean, timeoutMs = 5000) {
  return new Promise<readonly RackVoice[]>((resolve, reject) => {
    const check = () => {
      const { voices } = rack.snapshot()
      if (!done(voices)) return
      clearTimeout(timer)
      rack.off('voices', check)
      resolve(voices)
    }
    const timer = setTimeout(() => {
      rack.off('voices', check)
      reject(new Error(`voices never settled: ${JSON.stringify(rack.snapshot().voices)}`))
    }, timeoutMs)
    rack.on('voices', check)
    check()
  })
}

/** Each engine's insert defs, in tree order: the run of inserts right before its strip node. */
function chainsOf(strips: readonly TreeSynth[]): string[][] {
  return ENGINE_IDS.map((engine) => {
    const strip = strips.findIndex((synth) => synth.node === stripNodeId(engine))
    const chain: string[] = []
    for (let i = strip - 1; i >= 0 && strips[i]?.def.startsWith('usyn-insert-'); i--) {
      chain.unshift(strips[i]?.def ?? '')
    }
    return chain
  })
}

interface MixTree {
  readonly strips: readonly TreeSynth[]
  readonly chains: string[][]
  readonly returns: string[]
  readonly modulation: Record<string, number>
}

async function mixTree(): Promise<MixTree> {
  await probe.sync()
  const strips = await probe.synthsIn(STRIPS_GROUP)
  const modulation: Record<string, number> = {}
  for (const { def } of await probe.synthsIn(MODULATION_GROUP)) {
    modulation[def] = (modulation[def] ?? 0) + 1
  }
  return {
    strips,
    chains: chainsOf(strips),
    returns: (await probe.synthsIn(RETURNS_GROUP)).map((synth) => synth.def).sort(),
    modulation,
  }
}

const FULL = {
  chains: ENGINE_IDS.map(() => CHAIN),
  // The three returns, and the duck detector (#187) that stands with them.
  returns: ['usyn-return-delay', 'usyn-return-drive', 'usyn-return-duck', 'usyn-return-gverb'],
  // The follower is not here: it sits in STRIPS, right after the strip it listens to.
  modulation: { 'usyn-lfo': 4, 'usyn-macro': 8, 'usyn-assign': 3 },
}

/**
 * Resolves with the tree once every strip has its four inserts in order, both
 * returns stand alone (a crossfading old reverb has ended) and the modulation
 * is whole. Polled by reply; between polls it waits on scsynth's next `/n_end`.
 */
async function mixSettled(timeoutMs = 5000): Promise<MixTree> {
  const deadline = performance.now() + timeoutMs
  let seen: MixTree | null = null
  while (performance.now() < deadline) {
    seen = await mixTree()
    const { strips: _strips, ...shape } = seen
    if (JSON.stringify(shape) === JSON.stringify(FULL)) return seen
    await new Promise<void>((resolve) => {
      const done = () => {
        session.off('nodeEnd', done)
        resolve()
      }
      session.on('nodeEnd', done)
      setTimeout(done, 100).unref()
    })
  }
  throw new Error(`the mix never settled: ${JSON.stringify(seen)}`)
}

/** A node's control, from `/s_get`. */
async function controlOf(nodeId: number, name: string): Promise<number> {
  const reply = await probe.request(
    { address: '/s_get', args: [nodeId, name] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  return reply.args[2]?.value as number
}

/** scsynth's next `count` status polls (the session's own 500 ms poll). */
function statusPolls(count: number): Promise<ServerStatus[]> {
  return new Promise((resolve) => {
    const polls: ServerStatus[] = []
    const onStatus = (status: ServerStatus) => {
      polls.push(status)
      if (polls.length < count) return
      session.off('status', onStatus)
      resolve(polls)
    }
    session.on('status', onStatus)
  })
}

/** One second of the mix with A3 held from the moment it starts: each side's RMS in dB. */
async function heldTake(name: string) {
  await probe.sync()
  const source = `proof-${name}`
  const { path, analysis } = await session.record({
    seconds: 1,
    name,
    onStarted: () => {
      rack.noteOn(A3, 40, source)
    },
  })
  rack.noteOff(A3, source)
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  const bytes = await readFile(path)
  const [left = -Infinity, right = -Infinity] = channelRmsDb(
    decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
  )
  return { analysis, left, right }
}

describe('the whole mix on real SuperCollider (#97)', () => {
  it('every def of the mix installed, and the full tree stands: every strip’s four inserts, the three returns and the duck, the modulation', async () => {
    expect(session.synthDefFailures).toEqual([])
    const tree = await mixSettled()
    expect(tree.chains.flat()).toHaveLength(ENGINE_IDS.length * 4)
    expect(tree.returns).toEqual(FULL.returns)
    expect(tree.strips.filter((synth) => synth.def === 'usyn-follower')).toHaveLength(1)
  })

  it('every strip × 4 heavy inserts + the returns + the master section, with a chord held: CPU inside the budget', async () => {
    const source = 'proof-cpu'
    for (const note of [45, 52, 57, 61]) rack.noteOn(note, 40, source)
    try {
      // The first poll after the notes start still averages the moment before: dropped (#85's method).
      const polls = (await statusPolls(7)).slice(1)
      const avg = polls.reduce((sum, poll) => sum + poll.avgCpu, 0) / polls.length
      const peak = Math.max(...polls.map((poll) => poll.peakCpu))
      console.info(
        `[mix-proof] full mix + 4 voices: avg ${avg.toFixed(1)} %, peak ${peak.toFixed(1)} % of scsynth over ${polls.length} polls (${polls[0]?.numSynths} synths, ${polls[0]?.numUGens} UGens)`,
      )
      expect(polls[0]?.numSynths).toBeGreaterThanOrEqual(
        // inserts, strips, returns with the duck, modulation (with the follower), the four voices
        ENGINE_IDS.length * 4 + ENGINE_IDS.length + FULL.returns.length + 16 + 4,
      )
      expect(avg).toBeLessThan(AVG_CPU_BUDGET)
      expect(peak).toBeLessThan(PEAK_CPU_BUDGET)
    } finally {
      rack.releaseSource(source)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
    }
  }, 15_000)

  it('a CmdPeriod under a held note brings the whole mix back: inserts in order, returns, master, strips and modulation — and it sounds', async () => {
    rack.setMacro(0, 1) // the pan assignment at full: hard right
    const before = {
      inserts: rack.inserts(),
      returns: rack.returns(),
      strips: rack.strips(),
      modulation: rack.modulation(),
      master: rack.masterSection(),
    }
    const source = 'proof-held'
    rack.noteOn(A3, 40, source)
    await voicesUntil((voices) => voices.some((v) => v.source === source && v.state === 'held'))
    const oldMaster = session.masterNodeId
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)

    const tree = await mixSettled()
    expect(tree.chains).toEqual(FULL.chains)
    expect(session.masterNodeId).not.toBe(oldMaster)
    // The rack's state is untouched…
    expect({
      inserts: rack.inserts(),
      returns: rack.returns(),
      strips: rack.strips(),
      modulation: rack.modulation(),
      master: rack.masterSection(),
    }).toEqual(before)
    // …and the rebuilt nodes carry it: the master section, a strip's sends, the delay's ping-pong.
    const master = session.masterNodeId as number
    expect(await controlOf(master, 'compRatio')).toBeCloseTo(4, 5)
    expect(await controlOf(master, 'lowDb')).toBeCloseTo(2, 5)
    expect(await controlOf(stripNodeId('fm'), 'sendReverb')).toBeCloseTo(0.3, 5)
    expect(await controlOf(stripNodeId('fm'), 'on')).toBe(1)
    // Every assignment's node is back with its depth (the rack's order, which the tree keeps).
    const assigns = (await probe.synthsIn(MODULATION_GROUP)).filter(
      (synth) => synth.def === 'usyn-assign',
    )
    const depths = await Promise.all(assigns.map((synth) => controlOf(synth.node, 'depth')))
    expect(depths.map((depth) => Math.round(depth * 100) / 100).sort()).toEqual(
      rack
        .modulation()
        .assignments.map((assignment) => assignment.depth)
        .sort(),
    )
    // It sounds, through the re-mapped modulation: the macro still holds the strip hard right.
    const { analysis, left, right } = await heldTake('after-cmdperiod')
    expect(analysis.silent).toBe(false)
    expect(right, `left ${left} right ${right}`).toBeGreaterThan(-45)
    // The returns are stereo, so the left isn't silent: the dry voice alone sits right.
    expect(left, `left ${left} right ${right}`).toBeLessThan(right - 6)
  }, 20_000)

  it('an insert that lands on the rebuilt tree after the CmdPeriod is freed: no slot plays twice', async () => {
    const stray = session.effectNodeIds.alloc()
    // scsynth's own word that the stray started on the rebuilt tree, and that it ended.
    const seen = { started: false, ended: false }
    const onGo = (node: number) => {
      if (node === stray) seen.started = true
    }
    const onEnd = (node: number) => {
      if (node === stray) seen.ended = true
    }
    session.on('nodeGo', onGo)
    session.on('nodeEnd', onEnd)
    strayOnRebuild = stray
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    expect(strayOnRebuild).toBeNull()
    const tree = await mixSettled()
    session.off('nodeGo', onGo)
    session.off('nodeEnd', onEnd)
    expect(seen).toEqual({ started: true, ended: true })
    expect(tree.strips.map((synth) => synth.node)).not.toContain(stray)
    expect(tree.chains).toEqual(FULL.chains)
  }, 15_000)
})
