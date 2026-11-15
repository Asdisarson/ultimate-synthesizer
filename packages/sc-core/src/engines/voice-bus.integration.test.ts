import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { STRIPS_GROUP, stripNodeId, stripNodeIds } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { ENGINE_IDS } from './catalog.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * Every voice writes its engine's private bus, and the engine's channel strip
 * node in the strips group carries it to the mix (#87), on real SuperCollider
 * (SC_INTEGRATION=1, BlackHole 16ch). Sound: one subtractive voice at
 * velocity 40 (amp ≈ 0.09) at a time, a second at most.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: queries and frees nodes without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer
const A3 = 57

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-voice-bus-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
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

/** The synth node ids inside `group`, in order, from `/g_queryTree`. */
async function synthsIn(group: number): Promise<number[]> {
  const reply = await probe.request(
    { address: '/g_queryTree', args: [group, 0] },
    '/g_queryTree.reply',
    3000,
    (r) => r.args[1]?.value === group,
  )
  const values = numericArgs(reply)
  const ids: number[] = []
  for (let i = 3; i + 1 < values.length; i += 2) {
    if (values[i + 1] === -1) ids.push(values[i] as number)
  }
  return ids
}

/** The strip nodes in `group`, in order — the follower (#92) sits among them, after its engine's strip. */
async function stripsIn(group: number): Promise<number[]> {
  const strips = new Set(stripNodeIds())
  return (await synthsIn(group)).filter((id) => strips.has(id))
}

/** A node's `bus` control, from `/s_get`. */
async function busOf(nodeId: number): Promise<number> {
  const reply = await probe.request(
    { address: '/s_get', args: [nodeId, 'bus'] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  return reply.args[2]?.value as number
}

/** One second of the master output with A3 held on `source` from the moment it starts. */
async function heldTake(name: string, source: string) {
  await probe.sync()
  let nodeId: number | null = null
  const { analysis } = await session.record({
    seconds: 1,
    name,
    onStarted: () => {
      nodeId = rack.noteOn(A3, 40, source)
    },
  })
  rack.noteOff(A3, source)
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  expect(nodeId).not.toBeNull()
  return { analysis, nodeId: nodeId as number | null }
}

describe('voices reach the mix through their engine’s bus (#87, real SuperCollider)', () => {
  it('builds one strip node per engine in the strips group, in rail order, on its engine’s bus', async () => {
    expect(await stripsIn(STRIPS_GROUP)).toEqual(stripNodeIds())
    const buses = await Promise.all(stripNodeIds().map(busOf))
    expect(buses).toEqual([...session.buses.engineBuses])
    expect(buses).toEqual(ENGINE_IDS.map((_, i) => session.buses.engineBuses[0] + 2 * i))
  })

  it('a voice sounds through its strip node, and only through it: freed, the engine falls silent', async () => {
    const through = await heldTake('voice-bus-through', 'through')
    expect(through.analysis.silent).toBe(false)
    expect(through.analysis.rmsDb).toBeGreaterThan(-45)

    // Without the subtractive strip node, nothing of the voice reaches bus 0.
    probe.nFree(stripNodeId('subtractive'))
    await probe.sync()
    const cut = await heldTake('voice-bus-cut', 'cut')
    expect(cut.analysis.silent).toBe(true)
  })

  it('CmdPeriod rebuilds every strip node, and the next note sounds again', async () => {
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    expect(await stripsIn(STRIPS_GROUP)).toEqual(stripNodeIds())
    const after = await heldTake('voice-bus-after-cmdperiod', 'after')
    expect(after.analysis.silent).toBe(false)
    expect(after.analysis.rmsDb).toBeGreaterThan(-45)
  })

  it('once the released voice has ended, its engine bus holds nothing: the mix is silent', async () => {
    // heldTake waits for the voice's /n_end; a stale bus would keep sounding through the strip node.
    await heldTake('voice-bus-before-silence', 'released')
    await probe.sync()
    const { analysis } = await session.record({ seconds: 0.5, name: 'voice-bus-after-release' })
    expect(analysis.silent).toBe(true)
  })
})
