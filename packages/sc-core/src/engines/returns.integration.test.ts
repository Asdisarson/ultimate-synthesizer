import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets } from '../audio/spectrum.js'
import { levelTrack, peakTrack, pitchTrack } from '../audio/tracks.js'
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
  return (await probe.synthsIn(RETURNS_GROUP)).map((synth) => synth.def).sort()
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

  it('freeze (#185): a frozen loop is still within 3 dB after 30 s, a tempo change does not re-time it, and unfreezing decays as before', async () => {
    rack.setDelay({ feedback: 0.6 })
    rack.setStrip(ENGINE, { sendDelay: 0.9 })
    const delayNode = async () =>
      (await returnsNodes()).find((entry) => entry.def === 'usyn-return-delay')?.node ?? -1
    let frozenTime = Number.NaN
    // The note fills the loop for 0.6 s; frozen at 0.8 s; the tempo moves at 5 s; let go at 30.5 s.
    const { wav } = await take('delay-freeze', 33, 600, async () => {
      await step(800)
      rack.setDelay({ freeze: true })
      await step(4200)
      ;(rack.clock as PerformanceClock).set({ bpm: 90 })
      await step(1000)
      frozenTime = await controlOf(await delayNode(), 'delayTime')
      // A second, louder burst at 12 s, into the frozen loop: it must not enter.
      await step(6000)
      rack.noteOn(A3 + 7, 110, 'returns-freeze-late')
      await step(300)
      rack.noteOff(A3 + 7, 'returns-freeze-late')
      // The brake at 16 s for a second: a frozen loop ignores it.
      await step(3700)
      rack.setDelay({ brake: true })
      await step(1000)
      rack.setDelay({ brake: false })
      await step(13500)
      rack.setDelay({ freeze: false })
    })
    const early = loudestDb(wav, 1.5, 2.5)
    const late = loudestDb(wav, 29, 30)
    const after = loudestDb(wav, 32.3, 32.9)
    const what = `early ${early.toFixed(1)} dB, at 30 s ${late.toFixed(1)} dB, 2 s after unfreezing ${after.toFixed(1)} dB, time while frozen ${frozenTime}`
    expect(early, what).toBeGreaterThan(-50)
    expect(Math.abs(late - early), what).toBeLessThan(3)
    // The burst at 12 s is heard dry and is gone when it ends: the loop is as loud after as before.
    expect(Math.abs(loudestDb(wav, 13.2, 14.5) - loudestDb(wav, 10, 11.5)), what).toBeLessThan(1.5)
    // The brake at 16 s neither silenced the frozen loop nor changed it.
    expect(Math.abs(loudestDb(wav, 16.6, 17) - loudestDb(wav, 14.5, 15.5)), what).toBeLessThan(1.5)
    expect(Math.abs(loudestDb(wav, 18, 19.5) - loudestDb(wav, 14.5, 15.5)), what).toBeLessThan(1.5)
    // Still an eighth at 120 BPM a second after the clock went to 90.
    expect(frozenTime, what).toBeCloseTo(0.25, 3)
    // Let go, the loop decays again (feedback 0.6), and takes the clock's time.
    expect(late - after, what).toBeGreaterThan(12)
    expect(await controlOf(await delayNode(), 'delayTime'), what).toBeCloseTo(1 / 3, 2)
    expect(clickAt(wav), what).toBeNull()
  })

  it('freeze (#185): new notes do not enter a frozen loop', async () => {
    rack.setDelay({ feedback: 0.6, freeze: true })
    rack.setStrip(ENGINE, { sendDelay: 0.9 })
    const frozen = await take('delay-frozen-empty', 1.5, 60)
    // The burst itself, then nothing: no repeat was written.
    expect(loudestDb(frozen.wav, 0.5, 1.4)).toBeLessThan(-70)
    rack.setDelay({ freeze: false })
    const open = await take('delay-open', 1.5, 60)
    expect(loudestDb(open.wav, 0.5, 1.4)).toBeGreaterThan(-55)
  })

  it('brake (#186): held, the echo falls in pitch to silence; released, it comes back at the set time without a click; a tempo change waits for the release', async () => {
    rack.setDelay({ feedback: 0.85 })
    rack.setStrip(ENGINE, { sendDelay: 0.9 })
    const delayNode = async () =>
      (await returnsNodes()).find((entry) => entry.def === 'usyn-return-delay')?.node ?? -1
    let heldTime = Number.NaN
    // A 300 ms burst; the brake goes on at 1 s and off at 3.5 s; the tempo moves at 2 s.
    const { wav } = await take('delay-brake', 6, 300, async () => {
      await step(1000)
      rack.setDelay({ brake: true })
      await step(1000)
      ;(rack.clock as PerformanceClock).set({ bpm: 90 })
      await step(500)
      heldTime = await controlOf(await delayNode(), 'delayTime')
      await step(1000)
      rack.setDelay({ brake: false })
    })
    const before = loudestDb(wav, 0.6, 1.0)
    const held = loudestDb(wav, 2.8, 3.4)
    const back = loudestDb(wav, 4.5, 5.5)
    // No DC left in the loop: the take's mean is nothing beside its level.
    const mean = Math.abs(wav.samples.reduce((sum, sample) => sum + sample, 0) / wav.samples.length)
    // The echo's pitch as the brake bites: the lowest reading while it is still heard.
    const falling = pitchTrack(wav)
      .filter((point) => point.t >= 1.3 && point.t <= 2.1 && point.hz !== null)
      .map((point) => point.hz as number)
    const lowest = falling.length > 0 ? Math.min(...falling) : Number.NaN
    const what = `echo before ${before.toFixed(1)} dB, held ${held.toFixed(1)} dB, back ${back.toFixed(1)} dB, lowest pitch while braking ${lowest.toFixed(0)} Hz, time while held ${heldTime}`
    expect(before, what).toBeGreaterThan(-50)
    expect(held, what).toBeLessThan(-70)
    // A3 is 220 Hz: the braking echo is heard well under it before it is gone.
    expect(lowest, what).toBeLessThan(200)
    // Released: the loop was written all along, and it is heard again, within
    // what 3.5 s of feedback 0.85 leaves of it (14 passes, 20 dB) and not above it.
    expect(back, what).toBeGreaterThan(before - 30)
    expect(back, what).toBeLessThan(before)
    expect(mean, `mean ${mean} | ${what}`).toBeLessThan(0.001)
    expect(clickAt(wav), what).toBeNull()
    // The tempo change waited: an eighth at 120 while held, at 90 after.
    expect(heldTime, what).toBeCloseTo(0.25, 3)
    expect(await controlOf(await delayNode(), 'delayTime'), what).toBeCloseTo(1 / 3, 2)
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
