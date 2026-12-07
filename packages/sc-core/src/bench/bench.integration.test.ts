import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { decodeWav } from '../audio/wav.js'
import { EngineRack } from '../engines/rack.js'
import { BENCH_GROUP } from '../server/layout.js'
import { ScSession } from '../session.js'
import { Bench } from './bench.js'
import { BENCH_BASE_DEF, BENCH_OUT_DEF, benchDefName, benchSynthDefs } from './defs.js'
import { EMPTY_PATCH } from './patch.js'

/**
 * The Bench's playing slice (#232) on real SuperCollider (SC_INTEGRATION=1,
 * BlackHole 16ch): every module's def runs on scsynth with core UGens, the
 * chain sounds, each processor changes what is recorded, a connection moves
 * its param (each destination on its own), a morphed recall glides, and the
 * patch comes back after a CmdPeriod. Quiet: one or two generators at 0.2.
 */

let dir: string
let session: ScSession
const bench = new Bench()

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-bench-'))
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  bench.attach(session)
})

afterAll(async () => {
  bench.detach()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  bench.load(EMPTY_PATCH)
  await bench.settled()
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Take {
  readonly rmsDb: number
  readonly silent: boolean
  readonly centroidHz: number
  readonly flatness: number
  /** The left channel. */
  readonly left: Float32Array
  readonly sampleRate: number
}

let takes = 0
async function record(seconds: number, onStarted?: () => void): Promise<Take> {
  const { analysis, path } = await session.record({
    seconds,
    name: `bench-${takes++}`,
    ...(onStarted ? { onStarted } : {}),
  })
  const wav = decodeWav(await readFile(path))
  const left = new Float32Array(wav.frames)
  for (let i = 0; i < wav.frames; i++) left[i] = wav.samples[i * wav.channels] as number
  return {
    rmsDb: analysis.rmsDb,
    silent: analysis.silent,
    centroidHz: analysis.spectrum?.centroidHz ?? 0,
    flatness: analysis.spectrum?.flatness ?? 0,
    left,
    sampleRate: wav.sampleRate,
  }
}

/** The level of `hz` in each window of the take (Goertzel), skipping the first and last 100 ms. */
function envelope(take: Take, hz: number, windowMs = 50): number[] {
  const size = Math.round((take.sampleRate * windowMs) / 1000)
  const skip = Math.round(take.sampleRate * 0.1)
  const coeff = 2 * Math.cos((2 * Math.PI * hz) / take.sampleRate)
  const out: number[] = []
  for (let start = skip; start + size <= take.left.length - skip; start += size) {
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < size; i++) {
      const s0 = (take.left[start + i] as number) + coeff * s1 - s2
      s2 = s1
      s1 = s0
    }
    out.push(Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / size)
  }
  return out
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
function spread(xs: readonly number[]): number {
  const m = mean(xs)
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))) / m
}
function correlation(a: readonly number[], b: readonly number[]): number {
  const ma = mean(a)
  const mb = mean(b)
  const cov = mean(a.map((x, i) => (x - ma) * ((b[i] as number) - mb)))
  const sa = Math.sqrt(mean(a.map((x) => (x - ma) ** 2)))
  const sb = Math.sqrt(mean(b.map((x) => (x - mb) ** 2)))
  return cov / (sa * sb)
}

/** One sine, dead centre in neither ear: voice 0 pans left with spread, so spread 0. */
const sine = (freq: number) => ({ freq, count: 1, shape: 0, noise: 0, spread: 0, level: 0.2 })
const noise = { noise: 1, level: 0.2 }

describe('the Bench on real SuperCollider', () => {
  it('installs every def, and every module runs on scsynth with core UGens only', async () => {
    const names = benchSynthDefs().map((def) => def.name)
    expect(session.synthDefFailures.filter((f) => names.includes(f.def))).toEqual([])
    const ids = ['gen', 'play', 'band', 'pitch', 'time', 'gain', 'viz', 'comb'].map((type) =>
      bench.add(type as never),
    )
    const comb = ids[7] as string
    for (const type of ['agitate', 'lever', 'peak'] as const) {
      bench.connect(bench.add(type), { module: comb, param: 'mix' }, 0.1)
    }
    await bench.settled()
    // A def scsynth dropped (a UGen it lacks) leaves no node: count what is really there.
    const running = (await session.synthsIn(BENCH_GROUP)).map((synth) => synth.def)
    expect(running).toEqual([
      BENCH_BASE_DEF,
      benchDefName('peak'),
      benchDefName('lever'),
      benchDefName('agitate'),
      ...['gen', 'play', 'band', 'pitch', 'time', 'gain', 'viz', 'comb'].map((t) =>
        benchDefName(t as never),
      ),
      BENCH_OUT_DEF,
    ])
  })

  it('is silent when empty, and sounds with one generator', async () => {
    expect((await record(0.5)).silent).toBe(true)
    bench.add('gen', { params: sine(220) })
    const take = await record(0.8)
    expect(take.silent).toBe(false)
    expect(take.rmsDb).toBeGreaterThan(-35)
    expect(take.centroidHz).toBeGreaterThan(180)
    expect(take.centroidHz).toBeLessThan(280)
    // Its level into the mix.
    bench.setLevel(0)
    await wait(300)
    expect((await record(0.5)).silent).toBe(true)
  })

  it('the player loops SuperCollider’s bundled sample from a copy in the audio dir', async () => {
    bench.add('play')
    await bench.settled()
    const take = await record(1)
    expect(take.silent).toBe(false)
    expect(take.rmsDb).toBeGreaterThan(-45)
  })

  it('a player records what reaches it and plays it once the source is gone; a one-shot waits for its trigger and ends by itself (#242)', async () => {
    const gen = bench.add('gen', { params: sine(440) })
    const play = bench.add('play', { params: { level: 1 } })
    await bench.settled()
    await bench.record(play, 1)
    bench.remove(gen)
    await wait(300)
    const looped = await record(0.8)
    // The bundled sample is speech: a steady 440 Hz is the recording.
    expect(looped.silent).toBe(false)
    expect(Math.min(...envelope(looped, 440))).toBeGreaterThan(0.01)
    expect(spread(envelope(looped, 440))).toBeLessThan(0.2)

    // Two heads an octave apart: the second sounds the recording at 880 Hz.
    expect(mean(envelope(looped, 880))).toBeLessThan(0.002)
    bench.set(play, { heads: 2, ratio: 2 })
    await wait(300)
    expect(mean(envelope(await record(0.6), 880))).toBeGreaterThan(0.01)
    bench.set(play, { heads: 1, ratio: 1 })

    bench.set(play, { loop: 0, length: 0.4 })
    await wait(300)
    expect((await record(0.5)).rmsDb).toBeLessThan(-60)
    const once = await record(1.5, () => bench.trigger(play))
    const shape = envelope(once, 440)
    expect(Math.max(...shape)).toBeGreaterThan(0.01)
    expect(Math.max(...shape.slice(-8))).toBeLessThan(0.001)

    // Fired again while it plays, it fades and starts over: no step in the wave (a 440 Hz
    // sine moves under 6% of its peak a sample; a bare jump back could move twice the peak).
    const twice = await record(1, () => {
      bench.trigger(play)
      setTimeout(() => bench.trigger(play), 137)
    })
    let peak = 0
    let step = 0
    for (let i = 1; i < twice.left.length; i++) {
      peak = Math.max(peak, Math.abs(twice.left[i] as number))
      step = Math.max(step, Math.abs((twice.left[i] as number) - (twice.left[i - 1] as number)))
    }
    expect(peak).toBeGreaterThan(0.02)
    expect(step).toBeLessThan(peak * 0.15)
  })

  it('the chain is serial: bands carve the noise, and moving the generator after them undoes it', async () => {
    const gen = bench.add('gen', { params: noise })
    const plain = await record(0.8)
    bench.add('band', { params: { freq: 2000, spacing: 1, width: 0.05, reject: 0, gain: 1 } })
    const carved = await record(0.8)
    expect(plain.flatness).toBeGreaterThan(carved.flatness * 3)
    expect(carved.centroidHz).toBeGreaterThan(1500)
    expect(carved.centroidHz).toBeLessThan(2600)
    bench.move(gen, 1)
    const after = await record(0.8)
    expect(after.flatness).toBeGreaterThan(carved.flatness * 3)
  })

  it('the comb rings at its pitch', async () => {
    bench.add('gen', { params: noise })
    const plain = await record(0.8)
    bench.add('comb', { params: { pitch: 57, ratio: 1, decay: 4, damp: 12000, mix: 1 } })
    await wait(300)
    const rung = await record(1)
    // A3 and its harmonics stand out of the noise: far less flat, and 220 Hz carries more than 311 Hz.
    expect(rung.flatness).toBeLessThan(plain.flatness / 2)
    expect(mean(envelope(rung, 220))).toBeGreaterThan(mean(envelope(rung, 311)) * 3)
  })

  it('pitch shifts an octave up', async () => {
    bench.add('gen', { params: sine(220) })
    bench.add('pitch', { params: { shift: 12, scatter: 0, detune: 0, feedback: 0, mix: 1 } })
    await wait(400)
    const take = await record(1)
    expect(mean(envelope(take, 440))).toBeGreaterThan(mean(envelope(take, 220)) * 4)
  })

  it('time holds the sound back by its delay', async () => {
    const gen = bench.add('gen', { params: sine(330) })
    bench.bypass(gen, true)
    bench.add('time', { params: { time: 1.2, spacing: 1, feedback: 0, damp: 18000, mix: 1 } })
    await wait(200)
    const early = await record(0.6, () => bench.bypass(gen, false))
    expect(early.rmsDb).toBeLessThan(-60)
    await wait(1000)
    const late = await record(0.6)
    expect(late.rmsDb).toBeGreaterThan(-35)
  })

  it('gain: farther is quieter and duller, and level 0 is silence', async () => {
    bench.add('gen', { params: noise })
    const gain = bench.add('gain')
    const near = await record(0.8)
    bench.set(gain, { distance: 1 })
    await wait(300)
    const far = await record(0.8)
    expect(far.rmsDb).toBeLessThan(near.rmsDb - 3)
    expect(far.centroidHz).toBeLessThan(near.centroidHz * 0.7)
    bench.set(gain, { level: 0 })
    await wait(300)
    expect((await record(0.5)).rmsDb).toBeLessThan(-60)
  })

  it('the visualizer reports the level at its point of the chain', async () => {
    const before = bench.add('viz')
    const gen = bench.add('gen', { params: sine(220) })
    const after = bench.add('viz')
    await bench.settled()
    await wait(500)
    const upstream = await bench.levels(before)
    const downstream = await bench.levels(after)
    expect(upstream.peak[0]).toBeLessThan(0.001)
    expect(downstream.peak[0]).toBeGreaterThan(0.05)
    expect(downstream.rms[0]).toBeGreaterThan(0.03)
    expect(downstream.rms[0]).toBeLessThan(downstream.peak[0] + 0.01)
    bench.bypass(gen, true)
    await wait(1500)
    expect((await bench.levels(after)).rms[0]).toBeLessThan(0.005)
  })

  it('a connection moves its param, each destination on its own, and taking it off puts the value back', async () => {
    const low = bench.add('gen', { params: sine(300) })
    const high = bench.add('gen', { params: sine(3000) })
    const steady = await record(2)
    expect(spread(envelope(steady, 300))).toBeLessThan(0.05)
    expect(spread(envelope(steady, 3000))).toBeLessThan(0.05)

    const agitate = bench.add('agitate', { params: { rate: 10, amount: 1, ease: 0 } })
    const first = bench.connect(agitate, { module: low, param: 'level' }, 0.4)
    const second = bench.connect(agitate, { module: high, param: 'level' }, 0.4)
    await wait(200)
    const moving = await record(4)
    const a = envelope(moving, 300)
    const b = envelope(moving, 3000)
    expect(spread(a)).toBeGreaterThan(0.2)
    expect(spread(b)).toBeGreaterThan(0.2)
    // One modulator, two connections, two motions.
    expect(Math.abs(correlation(a, b))).toBeLessThan(0.7)

    bench.disconnect(first)
    bench.disconnect(second)
    await wait(300)
    const back = await record(1.5)
    expect(spread(envelope(back, 300))).toBeLessThan(0.05)
    expect(mean(envelope(back, 300))).toBeCloseTo(mean(envelope(steady, 300)), 2)
  })

  it('a modulator moves another modulator’s param: a lever opens an agitate’s amount, and taking it off closes it (#238)', async () => {
    const low = bench.add('gen', { params: sine(300) })
    const agitate = bench.add('agitate', { params: { rate: 10, amount: 0, ease: 0 } })
    bench.connect(agitate, { module: low, param: 'level' }, 0.4)
    const lever = bench.add('lever', { params: { value: 0, smooth: 0.02 } })
    const onto = bench.connect(lever, { module: agitate, param: 'amount' }, 1)
    await wait(200)
    expect(spread(envelope(await record(2), 300))).toBeLessThan(0.05)

    bench.set(lever, { value: 1 })
    await wait(200)
    expect(spread(envelope(await record(4), 300))).toBeGreaterThan(0.2)

    bench.disconnect(onto)
    await wait(300)
    expect(spread(envelope(await record(2), 300))).toBeLessThan(0.05)
  })

  it('an engine sent into the Bench is heard through its chain, and only there at 1 (#237)', async () => {
    const rack = new EngineRack()
    rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0, cutoff: 2000 })
    rack.attach(session)
    try {
      rack.noteOn(57, 40, 'bench-test')
      await wait(300)
      const dry = await record(0.6)
      expect(dry.silent).toBe(false)
      // All of it onto the Bench's bus: with an empty chain it comes out as it went in.
      rack.setStrip('subtractive', { toBench: 1 })
      await wait(300)
      const through = await record(0.6)
      expect(Math.abs(through.rmsDb - dry.rmsDb)).toBeLessThan(3)
      // A processor on the Bench changes it: an octave up moves the weight off 220 Hz.
      bench.add('pitch', { params: { shift: 12, scatter: 0, detune: 0, feedback: 0, mix: 1 } })
      await wait(400)
      const shifted = await record(0.6)
      const share = (take: Take) => mean(envelope(take, 220)) / mean(envelope(take, 440))
      expect(share(shifted)).toBeLessThan(share(through) / 3)
      // Nothing of it is left in the mix: the Bench's level at 0 is silence.
      bench.setLevel(0)
      await wait(300)
      expect((await record(0.5)).rmsDb).toBeLessThan(-60)
      // Back at 0 the engine is in the mix again, whatever the Bench does.
      rack.setStrip('subtractive', { toBench: 0 })
      await wait(300)
      expect(Math.abs((await record(0.6)).rmsDb - dry.rmsDb)).toBeLessThan(3)
    } finally {
      rack.allNotesOff()
      // Past the release (50 ms): the next clause's first take must not catch this note's tail.
      await wait(250)
      rack.dispose()
      bench.setLevel(1)
    }
  })

  it('a lever moves every param it holds, and a Peak fires when triggered', async () => {
    const gen = bench.add('gen', { params: { ...sine(300), level: 0 } })
    const lever = bench.add('lever', { params: { value: 0, smooth: 0.02 } })
    bench.connect(lever, { module: gen, param: 'level' }, 0.3)
    expect((await record(0.5)).rmsDb).toBeLessThan(-60)
    bench.set(lever, { value: 1 })
    await wait(200)
    expect((await record(0.5)).rmsDb).toBeGreaterThan(-35)
    bench.remove(lever)

    const peak = bench.add('peak', {
      params: { attack: 0.005, decay: 0.2, rate: 0, chance: 1, amount: 1 },
    })
    bench.connect(peak, { module: gen, param: 'level' }, 0.3)
    await wait(200)
    expect((await record(0.5)).rmsDb).toBeLessThan(-60)
    const hit = await record(1, () => bench.trigger(peak))
    const shape = envelope(hit, 300)
    expect(Math.max(...shape)).toBeGreaterThan(0.01)
    expect(shape.at(-1) as number).toBeLessThan(Math.max(...shape) * 0.1)
  })

  it('a recall with a morph glides to the stored values', async () => {
    const gen = bench.add('gen', { params: sine(200) })
    bench.store(gen, 0)
    bench.set(gen, { freq: 800 })
    await wait(200)
    const during = await record(0.8, () => bench.recall(gen, 0, 2))
    // Under way, it is neither where it was nor where it is going.
    expect(mean(envelope(during, 800).slice(4))).toBeLessThan(0.01)
    expect(mean(envelope(during, 200))).toBeLessThan(0.01)
    expect(during.silent).toBe(false)
    await wait(2500)
    const landed = await record(0.6)
    expect(mean(envelope(landed, 200))).toBeGreaterThan(0.03)
    expect(bench.patch().processors[0]?.params.freq).toBe(200)
  })

  it('comes back whole after a CmdPeriod: the chain, the connection and its buffers', async () => {
    const gen = bench.add('gen', { params: sine(300) })
    bench.add('viz')
    const lever = bench.add('lever', { params: { value: 1, smooth: 0.02 } })
    bench.set(gen, { level: 0 })
    bench.connect(lever, { module: gen, param: 'level' }, 0.3)
    await bench.settled()
    await session.stopAll()
    await bench.settled()
    await wait(300)
    expect((await session.synthsIn(BENCH_GROUP)).map((synth) => synth.def)).toEqual([
      BENCH_BASE_DEF,
      benchDefName('lever'),
      benchDefName('gen'),
      benchDefName('viz'),
      BENCH_OUT_DEF,
    ])
    const take = await record(0.6)
    expect(take.rmsDb).toBeGreaterThan(-35)
    expect((await bench.levels(bench.patch().processors[1]?.id as string)).peak[0]).toBeGreaterThan(
      0.05,
    )
  })

  it('detached, leaves nothing of its own on the tree', async () => {
    bench.add('gen', { params: sine(300) })
    const comb = bench.add('comb')
    bench.connect(bench.add('agitate'), { module: comb, param: 'pitch' })
    bench.detach()
    await wait(200)
    expect(await session.synthsIn(BENCH_GROUP)).toEqual([])
    expect((await record(0.5)).silent).toBe(true)
    bench.attach(session)
  })
})
