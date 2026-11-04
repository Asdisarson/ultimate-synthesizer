import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets } from '../audio/spectrum.js'
import { levelTrack, peakTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import type { PerformanceClock } from '../perform/clock.js'
import { RETURNS_GROUP } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { DEFAULT_RETURNS } from './mix/returns.js'
import { DEFAULT_STRIP } from './mix/strip.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The returns (#91) on real SuperCollider (SC_INTEGRATION=1, BlackHole 16ch):
 * a send adds wet signal, the delay's repeats land on the clock's grid and
 * follow a tempo change without zipper noise, a reverb type switch neither
 * spikes nor clicks, and the returns come back after a CmdPeriod. Sound: one
 * subtractive voice at velocity 40 (amp ≈ 0.09) and its repeats or tail.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer
const A3 = 57
const ENGINE = 'subtractive'

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-returns-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0, cutoff: 2000 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterEach(async () => {
  rack.setStrip(ENGINE, DEFAULT_STRIP)
  rack.setReverb(DEFAULT_RETURNS.reverb)
  rack.setDelay(DEFAULT_RETURNS.delay)
  ;(rack.clock as PerformanceClock).set({ bpm: 120 })
  await returnsSettled(['usyn-return-freeverb', 'usyn-return-delay'])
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

/** A return node's control, from `/s_get`. */
async function controlOf(nodeId: number, name: string): Promise<number> {
  const reply = await probe.request(
    { address: '/s_get', args: [nodeId, name] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  return reply.args[2]?.value as number
}

/** The synths in the returns' group: node id and def name, from `/g_queryTree`. */
async function returnsNodes(): Promise<{ node: number; def: string }[]> {
  const reply = await probe.request(
    { address: '/g_queryTree', args: [RETURNS_GROUP, 0] },
    '/g_queryTree.reply',
    3000,
    (r) => r.args[1]?.value === RETURNS_GROUP,
  )
  const args = reply.args.map((arg) => arg.value)
  const nodes: { node: number; def: string }[] = []
  for (let i = 3; i + 2 < args.length; i += 3) {
    if (args[i + 1] === -1) nodes.push({ node: args[i] as number, def: String(args[i + 2]) })
  }
  return nodes
}

/** The def names of the synths in the returns' group, sorted, from `/g_queryTree`. */
async function returnsTree(): Promise<string[]> {
  const reply = await probe.request(
    { address: '/g_queryTree', args: [RETURNS_GROUP, 0] },
    '/g_queryTree.reply',
    3000,
    (r) => r.args[1]?.value === RETURNS_GROUP,
  )
  const args = reply.args.map((arg) => arg.value)
  const defs: string[] = []
  for (let i = 3; i + 2 < args.length; i += 3) {
    if (args[i + 1] === -1) defs.push(String(args[i + 2]))
  }
  return defs.sort()
}

/** Resolves once the returns' group holds exactly `defs` (a retired node's free lands on its timetag). */
async function returnsSettled(defs: readonly string[], timeoutMs = 3000): Promise<void> {
  const wanted = JSON.stringify([...defs].sort())
  const deadline = performance.now() + timeoutMs
  let seen = '[]'
  while (performance.now() < deadline) {
    await probe.sync()
    seen = JSON.stringify(await returnsTree())
    if (seen === wanted) return
    await new Promise<void>((resolve) => {
      const done = () => {
        session.off('nodeEnd', done)
        resolve()
      }
      session.on('nodeEnd', done)
      setTimeout(done, 100).unref() // this poll's cadence, in case the /n_end already came
    })
  }
  throw new Error(`returns ${seen}, wanted ${wanted}`)
}

async function wavOf(path: string): Promise<WavData> {
  const bytes = await readFile(path)
  return decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
}

/** RMS in dB of L − R: a centred voice has none; a stereo effect makes some. */
function sideDb(data: WavData): number {
  let sum = 0
  for (let i = 0; i < data.frames; i++) {
    const side = (data.samples[i * data.channels] ?? 0) - (data.samples[i * data.channels + 1] ?? 0)
    sum += side * side
  }
  const rms = Math.sqrt(sum / Math.max(1, data.frames))
  return rms <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(rms)
}

/**
 * The time of the first 10 ms frame (two periods of A3) whose peak is more
 * than 6 dB above both its neighbours — a click — or null.
 */
function clickAt(data: WavData): number | null {
  const track = peakTrack(data, 0.01)
  for (let i = 1; i + 1 < track.length; i++) {
    const peak = track[i]?.peak ?? 0
    const before = track[i - 1]?.peak ?? 0
    const after = track[i + 1]?.peak ?? 0
    if (peak > 0.02 && peak > 2 * before && peak > 2 * after) return track[i]?.t ?? null
  }
  return null
}

const step = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A take of `seconds` with A3 struck at the start and released after
 * `holdMs` (a burst leaves room to hear what the returns add); `during`
 * starts with the recording and paces its own changes.
 */
async function take(name: string, seconds: number, holdMs: number, during?: () => Promise<void>) {
  await probe.sync()
  const source = `returns-${name}`
  const { path, analysis } = await session.record({
    seconds,
    name,
    onStarted: () => {
      rack.noteOn(A3, 40, source)
      void during?.()
      void (async () => {
        await step(holdMs)
        rack.noteOff(A3, source)
      })()
    },
  })
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  return { analysis, wav: await wavOf(path) }
}

/** The loudest 10 ms frame between `from` and `to` seconds, in dB. */
function loudestDb(data: WavData, from: number, to: number): number {
  return Math.max(
    ...levelTrack(data)
      .filter((point) => point.t >= from && point.t <= to)
      .map((p) => p.db),
  )
}

describe('the returns on real SuperCollider (#91)', () => {
  it('the reverb and the delay sit in the returns’ group after boot, and again after a CmdPeriod', async () => {
    await returnsSettled(['usyn-return-freeverb', 'usyn-return-delay'])
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    await returnsSettled(['usyn-return-freeverb', 'usyn-return-delay'])
  })

  it('a reverb send adds a tail: silence after the burst without it, a decaying tail with it', async () => {
    rack.setReverb({ size: 0.9, damp: 0.2 })
    const dry = await take('reverb-dry', 1.5, 60)
    expect(loudestDb(dry.wav, 0.5, 1.4)).toBeLessThan(-70)
    rack.setStrip(ENGINE, { sendReverb: 0.9 })
    const wet = await take('reverb-wet', 1.5, 60)
    expect(loudestDb(wet.wav, 0.5, 1.4)).toBeGreaterThan(-55)
    expect(wet.analysis.spectrum?.activeDurationSec ?? 0).toBeGreaterThan(
      (dry.analysis.spectrum?.activeDurationSec ?? 0) + 0.3,
    )
  })

  it('the delay’s repeats land on the clock’s grid: an eighth at 120 BPM every 250 ms', async () => {
    rack.setDelay({ feedback: 0.6 })
    rack.setStrip(ENGINE, { sendDelay: 0.9 })
    const { wav } = await take('delay-grid-120', 2, 40)
    const onsets = envelopeOnsets(wav)
    expect(onsets.length).toBeGreaterThanOrEqual(4)
    for (let i = 1; i < 4; i++) {
      expect((onsets[i] as number) - (onsets[i - 1] as number)).toBeCloseTo(0.25, 1.5)
    }
  })

  it('at 60 BPM the same division repeats every 500 ms', async () => {
    ;(rack.clock as PerformanceClock).set({ bpm: 60 })
    rack.setDelay({ feedback: 0.6 })
    rack.setStrip(ENGINE, { sendDelay: 0.9 })
    const { wav } = await take('delay-grid-60', 2, 40)
    const onsets = envelopeOnsets(wav)
    expect(onsets.length).toBeGreaterThanOrEqual(3)
    for (let i = 1; i < 3; i++) {
      expect((onsets[i] as number) - (onsets[i - 1] as number)).toBeCloseTo(0.5, 1.5)
    }
  })

  it('a tempo change under a held note glides the delay: no click, no dropout', async () => {
    rack.setDelay({ feedback: 0.5 })
    rack.setStrip(ENGINE, { sendDelay: 0.8 })
    // The change lands at ~0.8 s, while the note holds.
    const { wav } = await take('delay-tempo-change', 2.5, 2300, async () => {
      await step(800)
      ;(rack.clock as PerformanceClock).set({ bpm: 90 })
    })
    expect(clickAt(wav)).toBeNull()
    const levels = levelTrack(wav, 0.05).slice(2, -6)
    expect(Math.min(...levels.map((point) => point.db))).toBeGreaterThan(-60)
    // And the delay now runs at the new tempo: an eighth at 90 BPM is 333 ms.
    const delay = (await returnsNodes()).find((entry) => entry.def === 'usyn-return-delay')
    expect(delay).toBeDefined()
    expect(await controlOf(delay?.node as number, 'delayTime')).toBeCloseTo(60 / 90 / 2, 3)
  })

  it('switching the reverb type under a held note with a send: no spike, no click, no dropout, old node gone', async () => {
    rack.setStrip(ENGINE, { sendReverb: 0.8 })
    const { wav, analysis } = await take('reverb-switch', 2, 1800, async () => {
      await step(800)
      rack.setReverb({ type: 'gverb' })
    })
    expect(analysis.peak).toBeLessThan(0.5)
    expect(clickAt(wav)).toBeNull()
    const levels = levelTrack(wav, 0.05).slice(1, -5)
    expect(Math.min(...levels.map((point) => point.db))).toBeGreaterThan(-60)
    await returnsSettled(['usyn-return-gverb', 'usyn-return-delay'])
  })

  it('ping-pong spreads the repeats across the sides; straight repeats stay centred', async () => {
    rack.setDelay({ feedback: 0.5 })
    rack.setStrip(ENGINE, { sendDelay: 0.9 })
    const straight = await take('delay-straight', 1.2, 40)
    expect(sideDb(straight.wav)).toBeLessThan(-70)
    rack.setDelay({ pingPong: true })
    const pingPong = await take('delay-pingpong', 1.2, 40)
    expect(sideDb(pingPong.wav)).toBeGreaterThan(-55)
  })
})
