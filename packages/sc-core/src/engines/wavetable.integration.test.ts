import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { WavAnalysis } from '../audio/analyze.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { isPidAlive, ScSession, type SessionState } from '../session.js'
import { type EngineInstaller, EngineRack, type RackVoice } from './rack.js'
import { WAVETABLES, wavetableInstaller } from './wavetables.js'

/**
 * The wavetable engine through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1). One session for the file — rebooted once, by killing
 * sclang, to prove a new scsynth generation rebuilds the tables. Sound: one
 * voice at velocity 64 (amp ≈ 0.15) at a time.
 */

let dir: string
let session: ScSession
/** Every install the rack ran, with how it ended. */
const installs: { outcome: 'pending' | 'done' | 'failed' }[] = []
const counting: EngineInstaller = {
  ...wavetableInstaller,
  async install(ctx) {
    const record: (typeof installs)[number] = { outcome: 'pending' }
    installs.push(record)
    try {
      const controls = await wavetableInstaller.install(ctx)
      record.outcome = 'done'
      return controls
    } catch (err) {
      record.outcome = 'failed'
      throw err
    }
  },
}
const rack = new EngineRack({ installers: [counting] })
/** A second scsynth client: answers /b_query and /sync without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

const A3 = 57
const F0 = 220

/** A plain, steady patch: no detune or LFO, the filter wide open, full sustain. */
const STEADY = {
  position: 0,
  detune: 0,
  cutoff: 18_000,
  res: 0,
  lfoRate: 0.5,
  lfoDepth: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-wavetable-'))
  // Knobs work while SC is off: the patch is set before there is any session.
  rack.select('wavetable')
  rack.setParams(STEADY)
  session = await ScSession.create({
    runDir: join(dir, 'run'),
    recordingsDir: join(dir, 'recordings'),
  })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await playable()
})

afterAll(async () => {
  rack.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

/** Resolves once the rack can play the wavetable engine (its tables are built). */
function playable(timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (session.state !== 'ready' || rack.snapshot().unavailable.wavetable !== undefined) return
      clearTimeout(timer)
      rack.off('state', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('state', check)
      reject(new Error(`wavetable never playable: ${rack.snapshot().unavailable.wavetable}`))
    }, timeoutMs)
    rack.on('state', check)
    check()
  })
}

/** Resolves with the rack's voices once `done` holds — re-checked on every `voices` event. */
function voicesUntil(
  done: (voices: readonly RackVoice[]) => boolean,
  timeoutMs = 5000,
): Promise<readonly RackVoice[]> {
  return new Promise((resolve, reject) => {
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

/** `/b_query` from the probe: [bufnum, frames, channels, sampleRate]. */
async function bufferInfo(bufnum: number): Promise<number[]> {
  const reply = await probe.request(
    { address: '/b_query', args: [bufnum] },
    '/b_info',
    3000,
    (r) => r.args[0]?.value === bufnum,
  )
  return numericArgs(reply)
}

/**
 * Hold A3 at velocity 64 with `params` (every voice spawns with the rack's
 * current params, so no knob send is in flight), record it, release it and
 * wait for its /n_end.
 */
async function hear(
  name: string,
  params: Record<string, number>,
  seconds = 1,
): Promise<WavAnalysis> {
  rack.setParams({ ...STEADY, ...params })
  const source = `hear:${name}`
  expect(rack.noteOn(A3, 64, source)).not.toBeNull()
  try {
    await probe.sync() // the /s_new reached scsynth before the recorder starts (via sclang)
    const { analysis } = await session.record({ seconds, name })
    return analysis
  } finally {
    rack.noteOff(A3, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  }
}

const centroidOf = (analysis: WavAnalysis): number => {
  expect(analysis.silent).toBe(false)
  expect(analysis.clipped).toBe(false)
  const centroid = analysis.spectrum?.centroidHz
  expect(centroid).toBeGreaterThan(0)
  return centroid as number
}

/** Position 0 (pure sine) heard at the start, for later comparisons. */
let sineCentroid = 0
let topCentroid = 0

describe('the wavetable engine through the EngineRack (real SuperCollider)', () => {
  it('builds the eight tables at 256–263 on boot, as 2048-frame mono buffers; 264 stays empty', async () => {
    expect(session.synthDefFailures).toEqual([])
    expect(installs.map((install) => install.outcome)).toEqual(['done'])
    for (let bufnum = 256; bufnum <= 263; bufnum++) {
      const [b, frames, channels] = await bufferInfo(bufnum)
      expect([b, frames, channels]).toEqual([bufnum, 2048, 1])
    }
    // The guard after the last table: VOsc's overshoot target holds nothing.
    expect((await bufferInfo(264)).slice(0, 3)).toEqual([264, 0, 0])
  })

  it('position 0 vs 1: the spectral centroid rises ≥ 3×', async () => {
    sineCentroid = centroidOf(await hear('wt-pos-0', { position: 0 }))
    topCentroid = centroidOf(await hear('wt-pos-1', { position: 1 }))
    // A pure sine at A3 sits on its fundamental.
    expect(Math.abs(sineCentroid - F0) / F0).toBeLessThan(0.05)
    expect(topCentroid / sineCentroid).toBeGreaterThanOrEqual(3)
  })

  it('gets brighter at every table along the position', async () => {
    const centroids: number[] = []
    for (let table = 0; table < WAVETABLES.length; table++) {
      const position = table / (WAVETABLES.length - 1)
      centroids.push(centroidOf(await hear(`wt-table-${table}`, { position }, 0.5)))
    }
    // The smallest step, sine → triangle, is ≈ 3.6% (wavetables.test.ts).
    for (let i = 1; i < centroids.length; i++) {
      expect(centroids[i], `table ${i} vs ${i - 1}: ${centroids}`).toBeGreaterThan(
        (centroids[i - 1] as number) * 1.01,
      )
    }
  })

  it('position, LFO and mod wheel together never scan past the last table', async () => {
    // Summed they reach 2 before the clip; a bufpos ≥ 263 would read the empty 264 (silence).
    rack.mod(1)
    try {
      const pushed = await hear('wt-pushed', { position: 1, lfoDepth: 1, lfoRate: 20 })
      expect(pushed.silent).toBe(false)
      expect(pushed.spectrum?.silentFrameFraction).toBe(0)
      expect(centroidOf(pushed) / sineCentroid).toBeGreaterThanOrEqual(3)
    } finally {
      rack.mod(0)
    }
  })

  it('CmdPeriod keeps the tables: no rebuild, and the next note is as bright', async () => {
    rack.noteOn(A3, 64, 'held')
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    expect(installs).toHaveLength(1)
    expect(rack.snapshot().unavailable.wavetable).toBeUndefined()
    expect((await bufferInfo(263)).slice(0, 3)).toEqual([263, 2048, 1])
    const after = centroidOf(await hear('wt-after-stopall', { position: 1 }))
    expect(Math.abs(after - topCentroid) / topCentroid).toBeLessThan(0.05)
  })

  it('refuses a bad /b_gen with scsynth’s own reason (the /fail path)', async () => {
    await expect(
      session.bufferCommand({ address: '/b_gen', args: [300, 'nonsense', 7, 1] }),
    ).rejects.toThrow(/^\/b_gen 300 failed: \S/)
  })

  it('a new scsynth generation rebuilds the tables: sclang dies, the session reboots, the engine plays', async () => {
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8')) as {
      sclang: number
      scsynth: number
    }
    const states: SessionState[] = []
    const onState = (state: SessionState) => states.push(state)
    session.on('state', onState)
    try {
      const rebooted = new Promise<void>((resolve, reject) => {
        const onSettled = (state: SessionState, detail?: string) => {
          if (state !== 'ready' && state !== 'crashed') return
          session.off('state', onSettled)
          if (state === 'ready') resolve()
          else reject(new Error(`the reboot failed: ${detail}`))
        }
        session.on('state', onSettled)
      })
      process.kill(pids.sclang, 'SIGKILL') // our own sclang: the session reboots it (and scsynth)
      await rebooted
      await playable(30_000)
    } finally {
      session.off('state', onState)
    }
    expect(states[0]).toBe('booting')
    expect(states.at(-1)).toBe('ready')
    expect(installs.map((install) => install.outcome)).toEqual(['done', 'done'])
    // The old scsynth is gone; the new one has its own tables.
    expect(isPidAlive(pids.scsynth)).toBe(false)
    probe.dispose()
    probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
    for (const bufnum of [256, 263]) {
      expect((await bufferInfo(bufnum)).slice(0, 3)).toEqual([bufnum, 2048, 1])
    }
    const reborn = centroidOf(await hear('wt-reborn-pos-1', { position: 1 }))
    expect(Math.abs(reborn - topCentroid) / topCentroid).toBeLessThan(0.05)
  })

  it('disposes cleanly, leaving no SC processes behind', async () => {
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    rack.dispose()
    await session.dispose()
    await expect(session.bufferCommand({ address: '/b_free', args: [256] })).rejects.toThrow(
      /disposed/,
    )
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (pids.sclang) expect(isPidAlive(pids.sclang)).toBe(false)
    if (pids.scsynth) expect(isPidAlive(pids.scsynth)).toBe(false)
  })
})
