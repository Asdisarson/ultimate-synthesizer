import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData, channelRmsDb } from '../audio/analyze.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import type { PerformanceClock } from '../perform/clock.js'
import { wallClockMs } from '../perform/scheduler.js'
import { MODULATION_GROUP } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { DEFAULT_LFO, DEFAULT_MODULATION } from './mix/modulation.js'
import { DEFAULT_STRIP } from './mix/strip.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * Modulation (#92) on real SuperCollider (SC_INTEGRATION=1, BlackHole 16ch):
 * the sources and assignments come up (and back after a CmdPeriod), a synced
 * LFO moves the filter on the clock's grid, a knob moved while modulated
 * keeps its modulation, and a macro knob swings a strip's pan. Sound: one
 * subtractive voice at velocity 40 (amp ≈ 0.09).
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer
const A3 = 57
const ENGINE = 'subtractive'

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-modulation-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0, cutoff: 2000 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterEach(async () => {
  for (const a of rack.modulation().assignments) rack.unassign(a.id)
  for (let i = 0; i < 4; i++) rack.setLfo(i, DEFAULT_LFO)
  for (let i = 0; i < 8; i++) rack.setMacro(i, 0)
  rack.setStrip(ENGINE, DEFAULT_STRIP)
  rack.setParams({ cutoff: 2000 })
  await probe.sync()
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

/** The synths in a group: node id and def name, from `/g_queryTree`. */
async function synthsIn(group: number): Promise<{ node: number; def: string }[]> {
  return probe.synthsIn(group)
}

/** A node's control, from `/s_get` (a mapped control answers with its own last value, not the bus). */
async function controlOf(nodeId: number, name: string): Promise<number> {
  const reply = await probe.request(
    { address: '/s_get', args: [nodeId, name] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  return reply.args[2]?.value as number
}

async function wavOf(path: string): Promise<WavData> {
  const bytes = await readFile(path)
  return decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
}

/** The spectral centroid of each `windowSec` of the take (NaN where silent). */
function centroids(data: WavData, windowSec: number): number[] {
  const frames = Math.round(data.sampleRate * windowSec)
  const out: number[] = []
  for (let start = 0; start + frames <= data.frames; start += frames) {
    const samples = data.samples.subarray(start * data.channels, (start + frames) * data.channels)
    const analysis = analyzeWavData({ ...data, frames, samples })
    out.push(analysis.spectrum?.centroidHz ?? Number.NaN)
  }
  return out
}

/** Windows classed bright (true) or dark against the median (a square's duty is 50 %). */
function brightRuns(values: number[]): { bright: boolean; length: number; start: number }[] {
  const valid = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  const mid = valid[Math.floor(valid.length / 2)] ?? 0
  const runs: { bright: boolean; length: number; start: number }[] = []
  values.forEach((v, i) => {
    const bright = v > mid
    const last = runs.at(-1)
    if (last && last.bright === bright) last.length += 1
    else runs.push({ bright, length: 1, start: i })
  })
  return runs
}

const step = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A take of `seconds` with A3 held throughout; `during` starts with the recording. */
async function heldTake(name: string, seconds: number, during?: () => Promise<void>) {
  await probe.sync()
  const source = `mod-${name}`
  let startedAt = 0
  let nodeId: number | null = null
  const { path, analysis } = await session.record({
    seconds,
    name,
    onStarted: () => {
      startedAt = wallClockMs()
      nodeId = rack.noteOn(A3, 40, source)
      void during?.()
    },
  })
  rack.noteOff(A3, source)
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  return { analysis, wav: await wavOf(path), startedAt, nodeId: nodeId as number | null }
}

describe('modulation on real SuperCollider (#92)', () => {
  it('every modulation def installs; the sources sit in the modulation group, and again after a CmdPeriod', async () => {
    expect(session.synthDefFailures.filter((f) => f.def.startsWith('usyn-'))).toEqual([])
    await probe.sync()
    const defs = (await synthsIn(MODULATION_GROUP)).map((n) => n.def)
    expect(defs.filter((d) => d === 'usyn-lfo')).toHaveLength(4)
    expect(defs.filter((d) => d === 'usyn-macro')).toHaveLength(8)
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    await probe.sync()
    expect(
      (await synthsIn(MODULATION_GROUP)).map((n) => n.def).filter((d) => d === 'usyn-lfo'),
    ).toHaveLength(4)
    expect(rack.modulation()).toEqual(DEFAULT_MODULATION)
  })

  it('the wander shapes move their bus within −1..1 and never settle (#140)', async () => {
    const lfo = (await synthsIn(MODULATION_GROUP)).find((n) => n.def === 'usyn-lfo')?.node as number
    const bus = await controlOf(lfo, 'bus')
    /** The LFO's bus, read `count` times about 30 ms apart: a look at its motion, not a wait for it. */
    const watch = async (count: number): Promise<number[]> => {
      const values: number[] = []
      for (let i = 0; i < count; i++) {
        const reply = await probe.request(
          { address: '/c_get', args: [bus] },
          '/c_set',
          3000,
          (r) => r.args[0]?.value === bus,
        )
        values.push(reply.args[1]?.value as number)
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      return values
    }
    try {
      for (const shape of ['smooth', 'drift', 'lorenz'] as const) {
        rack.setLfo(0, { shape, rateHz: 8, sync: null })
        await probe.sync()
        const values = await watch(80)
        const print = `${shape}: ${Math.min(...values).toFixed(2)}..${Math.max(...values).toFixed(2)}`
        expect(
          values.every((v) => v >= -1 && v <= 1),
          print,
        ).toBe(true)
        expect(Math.max(...values) - Math.min(...values), print).toBeGreaterThan(0.5)
        // It moves between looks, and doesn't sit on the rails.
        const moved = values.filter((v, i) => i > 0 && v !== values[i - 1]).length
        expect(moved, print).toBeGreaterThan(values.length * 0.8)
        const railed = values.filter((v) => Math.abs(v) > 0.999).length
        expect(railed, print).toBeLessThan(values.length * 0.2)
      }
    } finally {
      rack.setLfo(0, DEFAULT_LFO)
    }
  })

  it('a square LFO synced to a half note moves the filter on the grid: a beat bright, a beat dark', async () => {
    ;(rack.clock as PerformanceClock).set({ bpm: 120 })
    rack.setParams({ cutoff: 4000 })
    rack.setLfo(0, { shape: 'square', sync: '1/2' })
    rack.assign({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'param', engine: ENGINE, param: 'cutoff' },
      depth: 0.2, // ≈ 400–7600 Hz: a swing the centroid can't miss, even with the beat timer's jitter
    })
    const { wav, startedAt } = await heldTake('lfo-grid', 3)
    // The centroid, averaged over each beat-aligned 500 ms span from the first
    // whole beat after the take began: a square LFO on the grid makes them
    // alternate bright, dark, bright… An LFO off the grid would average out.
    const clock = rack.clock
    const firstBeat = Math.ceil(clock.beatAt(startedAt) + 0.05)
    const windows = centroids(wav, 0.05)
    const spans: number[] = []
    for (let beat = firstBeat; ; beat++) {
      const from = Math.round((clock.timeAt(beat) - startedAt) / 50)
      if (from + 10 > windows.length) break
      const values = windows.slice(from, from + 10).filter((v) => Number.isFinite(v))
      spans.push(values.reduce((sum, v) => sum + v, 0) / values.length)
    }
    expect(spans.length, JSON.stringify(windows.map((w) => Math.round(w)))).toBeGreaterThanOrEqual(
      4,
    )
    // Each span stands out from the mean of its neighbours by at least 10 %,
    // alternately above and below: bright, dark, bright, dark.
    const rounded = JSON.stringify(spans.map(Math.round))
    for (let i = 1; i + 1 < spans.length; i++) {
      const neighbours = ((spans[i - 1] as number) + (spans[i + 1] as number)) / 2
      const contrast = ((spans[i] as number) - neighbours) / neighbours
      expect(Math.abs(contrast), rounded).toBeGreaterThan(0.1)
      if (i >= 2)
        expect(Math.sign(contrast), rounded).not.toBe(
          Math.sign(
            (spans[i - 1] as number) - ((spans[i - 2] as number) + (spans[i] as number)) / 2,
          ),
        )
    }
  })

  it('a knob moved while its param is modulated keeps the modulation: the voice stays mapped, the base moves', async () => {
    rack.setLfo(1, { shape: 'square', sync: '1/2' })
    rack.assign({
      source: { kind: 'lfo', index: 1 },
      target: { kind: 'param', engine: ENGINE, param: 'cutoff' },
      depth: 1,
    })
    let voiceCutoff = Number.NaN
    let base = Number.NaN
    const { wav } = await heldTake('knob-under-modulation', 2.5, async () => {
      await step(1000)
      rack.setParams({ cutoff: 400 })
      await step(300)
      // The voice's own cutoff control is still the spawn-time value: a /n_set
      // would have replaced it (and unmapped it); the map still drives it.
      const voice = rack.snapshot().voices.find((v) => v.source === 'mod-knob-under-modulation')
      voiceCutoff = await controlOf(voice?.nodeId as number, 'cutoff')
      const assign = (await synthsIn(MODULATION_GROUP)).find((n) => n.def === 'usyn-assign')
      base = await controlOf(assign?.node as number, 'base')
    })
    expect(voiceCutoff).toBeCloseTo(2000, 0)
    expect(base).toBeCloseTo(400, 3)
    // And it still alternates after the knob moved.
    const late = brightRuns(centroids(wav, 0.1).slice(12))
    expect(late.length).toBeGreaterThanOrEqual(2)
    expect(rack.snapshot().params.subtractive.cutoff).toBe(400)
  })

  it('a macro knob on a strip’s pan swings it: at 1, the voice is hard right', async () => {
    rack.assign({
      source: { kind: 'macro', index: 0 },
      target: { kind: 'strip', engine: ENGINE, control: 'pan' },
      depth: 1,
    })
    rack.setMacro(0, 1)
    const { wav } = await heldTake('macro-pan', 1)
    const [left = -Infinity, right = -Infinity] = channelRmsDb(wav)
    expect(right, `left ${left} right ${right}`).toBeGreaterThan(-45)
    expect(left, `left ${left} right ${right}`).toBeLessThan(right - 40)
  })
})
