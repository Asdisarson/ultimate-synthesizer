import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { fft } from '../audio/fft.js'
import { mixdown } from '../audio/spectrum.js'
import { levelTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { INSERT_SLOTS, STRIPS_GROUP, stripNodeId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import {
  INSERT_TYPES,
  type InsertPatch,
  insertDefName,
  RESONATOR_RATIOS,
  SHAPER_CURVES,
} from './mix/inserts.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The inserts (#90) on real SuperCollider (SC_INTEGRATION=1, BlackHole 16ch):
 * every insert compiles, each changes the sound as it should, and a reorder
 * and bypass under a held note leave no gap, no failure and no stray node.
 * Every type's dry/wet mix blends from dry to wet, and delta listen plays
 * only what an insert adds or takes away (#174).
 * Sound: one subtractive voice at velocity 40 (amp ≈ 0.09); the drive take
 * runs it through 36 dB of saturation at 0 dB out, under the master limiter.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: reads the node tree without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer
const A3 = 57
const ENGINE = 'subtractive'

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-inserts-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0, cutoff: 2000 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterEach(async () => {
  const ended = rack
    .inserts()
    [ENGINE].map((slot, i) => (slot ? i : -1))
    .filter((i) => i >= 0)
  for (const slot of ended) rack.clearInsert(ENGINE, slot)
  await insertNodesSettled([])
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

/** The synth node ids in STRIPS_GROUP with their def names, in order, from `/g_queryTree`. */
async function stripsTree(): Promise<{ node: number; def: string }[]> {
  return probe.synthsIn(STRIPS_GROUP)
}

/** Resolves once the subtractive strip's insert nodes are exactly `defs`, in order (polled by reply). */
async function insertNodesSettled(defs: readonly string[], timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  let seen: string[] = []
  while (performance.now() < deadline) {
    await probe.sync()
    const tree = await stripsTree()
    const strip = tree.findIndex((entry) => entry.node === stripNodeId(ENGINE))
    // Other engines' strips (and their inserts) come before; ours are the run right before its strip.
    const ours: string[] = []
    for (let i = strip - 1; i >= 0 && tree[i]?.def.startsWith('usyn-insert-'); i--) {
      ours.unshift(tree[i]?.def ?? '')
    }
    seen = ours
    if (JSON.stringify(seen) === JSON.stringify(defs)) return
    // Waiting on scsynth's own /n_end of a fading insert: ask again after its
    // next reply (the timer is this poll's cadence, in case the /n_end already came).
    await new Promise<void>((resolve) => {
      const done = () => {
        session.off('nodeEnd', done)
        resolve()
      }
      session.on('nodeEnd', done)
      setTimeout(done, 100).unref()
    })
  }
  throw new Error(`insert nodes ${JSON.stringify(seen)}, wanted ${JSON.stringify(defs)}`)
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

/** L − R as a one-channel take, for a band measure of the side alone. */
function sideOf(data: WavData): WavData {
  const samples = new Float32Array(data.frames)
  for (let i = 0; i < data.frames; i++) {
    samples[i] = (data.samples[i * data.channels] ?? 0) - (data.samples[i * data.channels + 1] ?? 0)
  }
  return { ...data, channels: 1, samples }
}

/** One second (or `seconds`) of the mix with A3 held from the moment it starts, at `velocity`. */
async function heldTake(name: string, seconds = 1, velocity = 40) {
  await probe.sync()
  const source = `inserts-${name}`
  const { path, analysis } = await session.record({
    seconds,
    name,
    onStarted: () => {
      rack.noteOn(A3, velocity, source)
    },
  })
  rack.noteOff(A3, source)
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  return { analysis, wav: await wavOf(path) }
}

/** A dry take, then one through `patch` in slot 0. */
async function throughInsert(patch: InsertPatch & { type: (typeof INSERT_TYPES)[number] }) {
  const dry = await heldTake(`${patch.type}-dry`)
  rack.setInsert(ENGINE, 0, patch)
  await insertNodesSettled([insertDefName(patch.type)])
  const wet = await heldTake(`${patch.type}-wet`)
  return { dry, wet }
}

const centroid = (take: Awaited<ReturnType<typeof heldTake>>) =>
  take.analysis.spectrum?.centroidHz ?? Number.NaN

const BAND_FFT = 16384
/** 4-term Blackman–Harris: its sidelobes (−92 dB) keep A3's partials out of a band 30 Hz away. */
const BAND_WINDOW = Float64Array.from({ length: BAND_FFT }, (_, n) => {
  const x = (2 * Math.PI * n) / (BAND_FFT - 1)
  return 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x)
})

/**
 * The mean power, in dB, within ±1.5 bins (±4.4 Hz at 48 kHz) of `hz`, over
 * the take from `fromSec` to `toSec`: past a comb's build-up, before the
 * release. Read as wet minus dry it is the insert's gain at `hz`.
 */
function bandDb(data: WavData, hz: number, fromSec: number, toSec: number): number {
  const mono = mixdown(data)
  const center = (hz * BAND_FFT) / data.sampleRate
  const re = new Float64Array(BAND_FFT)
  const im = new Float64Array(BAND_FFT)
  let sum = 0
  let frames = 0
  const end = Math.min(mono.length, Math.round(toSec * data.sampleRate))
  for (
    let start = Math.round(fromSec * data.sampleRate);
    start + BAND_FFT <= end;
    start += BAND_FFT / 4
  ) {
    for (let i = 0; i < BAND_FFT; i++) {
      re[i] = (mono[start + i] ?? 0) * (BAND_WINDOW[i] ?? 0)
      im[i] = 0
    }
    fft(re, im)
    for (let k = Math.ceil(center - 1.5); k <= Math.floor(center + 1.5); k++) {
      sum += (re[k] ?? 0) ** 2 + (im[k] ?? 0) ** 2
    }
    frames++
  }
  if (frames === 0) throw new Error(`take too short for a ${BAND_FFT}-point band`)
  return 10 * Math.log10(sum / frames)
}

describe('inserts on real SuperCollider (#90)', () => {
  it('every insert SynthDef compiles and installs at boot', () => {
    const insertDefs = new Set(INSERT_TYPES.map(insertDefName))
    expect(session.synthDefFailures.filter((failure) => insertDefs.has(failure.def))).toEqual([])
  })

  it('drive: 36 dB of saturation squares the near-sine voice off — its crest factor collapses', async () => {
    rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet } = await throughInsert({
        type: 'drive',
        params: { driveDb: 36, toneHz: 18000, outDb: 0 },
      })
      const crest = (take: typeof dry) => take.analysis.peakDb - take.analysis.rmsDb
      expect(wet.analysis.silent).toBe(false)
      expect(crest(dry)).toBeGreaterThan(2.5)
      expect(crest(wet)).toBeLessThan(crest(dry) - 1.5)
    } finally {
      rack.setParams({ cutoff: 2000 })
    }
  })

  it('eq: a −15 dB high shelf from 1 kHz moves the spectrum down', async () => {
    const { dry, wet } = await throughInsert({ type: 'eq', params: { highDb: -15, highHz: 1000 } })
    expect(centroid(wet)).toBeLessThan(centroid(dry) * 0.75)
  })

  it('compressor: a low threshold at ratio 10 takes level off', async () => {
    const { dry, wet } = await throughInsert({
      type: 'compressor',
      params: { thresholdDb: -40, ratio: 10, attackMs: 1 },
    })
    expect(dry.analysis.rmsDb - wet.analysis.rmsDb).toBeGreaterThan(6)
  })

  it('chorus: the modulated delay spreads the centred voice across the stereo field', async () => {
    const { dry, wet } = await throughInsert({
      type: 'chorus',
      params: { rateHz: 2, depthMs: 5, delayMs: 10, mix: 1 },
    })
    expect(sideDb(dry.wav)).toBeLessThan(-70)
    expect(sideDb(wet.wav)).toBeGreaterThan(-40)
  })

  it('bitcrusher: 6 bits at 4 kHz fold noise and images up the spectrum', async () => {
    // At 3 bits the step (0.25) passes the voice's whole swing (≈ 0.09): silence.
    const { dry, wet } = await throughInsert({
      type: 'bitcrusher',
      params: { bits: 6, rateHz: 4000, mix: 1 },
    })
    expect(wet.analysis.silent).toBe(false)
    expect(centroid(wet)).toBeGreaterThan(centroid(dry) * 1.2)
  })

  it('phaser: its stereo sweep makes the centred voice differ left and right', async () => {
    const { dry, wet } = await throughInsert({
      type: 'phaser',
      params: { rateHz: 1, depth: 1, feedback: 0.7, mix: 0.5 },
    })
    expect(sideDb(dry.wav)).toBeLessThan(-70)
    expect(sideDb(wet.wav)).toBeGreaterThan(-50)
  })

  it('autofilter: a 300 Hz resonant low-pass moves the spectrum down', async () => {
    const { dry, wet } = await throughInsert({
      type: 'autofilter',
      params: { cutoffHz: 300, depthOct: 0, resonance: 0, mix: 1 },
    })
    expect(centroid(wet)).toBeLessThan(centroid(dry) * 0.6)
  })

  it('tape: a 1 kHz warmth darkens it', async () => {
    const { dry, wet } = await throughInsert({
      type: 'tape',
      params: { driveDb: 0, warmthHz: 1000, wow: 0, outDb: 0 },
    })
    expect(centroid(wet)).toBeLessThan(centroid(dry) * 0.75)
  })

  it('gate: closed above the voice’s level it silences it; open below, it lets it through', async () => {
    const { dry, wet } = await throughInsert({ type: 'gate', params: { thresholdDb: -6 } })
    expect(dry.analysis.silent).toBe(false)
    expect(wet.analysis.silent).toBe(true)
    rack.setInsert(ENGINE, 0, { params: { thresholdDb: -70 } })
    expect((await heldTake('gate-open')).analysis.silent).toBe(false)
  })

  it('shaper: each of the five curves adds its own harmonics to a near-sine voice, with no DC left (#140)', async () => {
    rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet } = await throughInsert({
        type: 'shaper',
        params: { driveDb: 40, curve: 0, bias: 0, toneHz: 18000, outDb: -12 },
      })
      const takes = [wet]
      for (let curve = 1; curve < SHAPER_CURVES.length; curve++) {
        rack.setInsert(ENGINE, 0, { params: { curve } })
        takes.push(await heldTake(`shaper-${SHAPER_CURVES[curve]}`))
      }
      const prints = takes.map(
        (take, curve) =>
          `${SHAPER_CURVES[curve]} ${centroid(take).toFixed(0)} Hz ${take.analysis.rmsDb.toFixed(1)} dB`,
      )
      const heard = `dry ${centroid(dry).toFixed(0)} Hz | ${prints.join(' | ')}`
      for (const [curve, take] of takes.entries()) {
        const name = `${SHAPER_CURVES[curve]} (${heard})`
        expect(take.analysis.silent, name).toBe(false)
        expect(take.analysis.clipped, name).toBe(false)
        expect(centroid(take), name).toBeGreaterThan(centroid(dry) * 1.05)
      }
      // No two curves leave the same spectrum and level.
      expect(new Set(prints.map((print) => print.split(' ').slice(1).join(' '))).size, heard).toBe(
        SHAPER_CURVES.length,
      )

      // The rectifier with a bias is all DC before LeakDC: none of it reaches the mix.
      rack.setInsert(ENGINE, 0, { params: { curve: 1, bias: 0.5 } })
      const biased = await heldTake('shaper-biased')
      let sum = 0
      for (const sample of biased.wav.samples) sum += sample
      expect(Math.abs(sum / biased.wav.samples.length)).toBeLessThan(0.01)
      expect(biased.analysis.silent).toBe(false)
    } finally {
      rack.setParams({ cutoff: 2000 })
    }
  })

  it('resonator: noise through it rings at the root and at its set’s ratios, and the pick changes which (#175)', async () => {
    // Mostly noise, no sub (its 330 Hz partial would sit beside the bands), the
    // filter open. The root, 250 Hz, is off A3's series: the nearest partial
    // (220 Hz) is 30 Hz away, past the window's main lobe.
    rack.setParams({ noise: 1, sub: 0, cutoff: 8000 })
    const ROOT = 250
    // Long takes: a narrow band of noise is a noisy measure, ≈ 1 dB at 5 s.
    const SECONDS = 5
    // A 2 s decay builds up in ≈ 0.3 s; the release starts at the take's end.
    const from = 0.5
    const to = SECONDS - 0.1
    const at = [1, 1.2, 1.25, 1.4, 1.5, 2, 2.25]
    const ratiosOf = (word: (typeof RESONATOR_RATIOS)[number]) => RESONATOR_RATIOS.indexOf(word)
    try {
      const dry = await heldTake('resonator-dry', SECONDS)
      // The dry is flat noise at every band (no partial of A3 within 30 Hz of
      // one): one mean level is the reference, steadier than each band's own.
      const dryDb = at.reduce((sum, r) => sum + bandDb(dry.wav, ROOT * r, from, to), 0) / at.length
      const dryBands = at.map(
        (r) => `${r}:${(bandDb(dry.wav, ROOT * r, from, to) - dryDb).toFixed(1)}`,
      )
      // The gain at root × ratio, in dB.
      const gainOf = (take: Take) => (ratio: number) =>
        bandDb(take.wav, ROOT * ratio, from, to) - dryDb

      rack.setInsert(ENGINE, 0, {
        type: 'resonator',
        params: { rootHz: ROOT, decayMs: 2000, ratios: ratiosOf('octaves'), outDb: 0, mix: 0 },
      })
      await insertNodesSettled([insertDefName('resonator')])
      // At mix 0 nothing rings: the gain is flat.
      const flat = gainOf(await heldTake('resonator-mix0', SECONDS))
      const takes: Record<string, (ratio: number) => number> = {}
      rack.setInsert(ENGINE, 0, { params: { mix: 1 } })
      for (const word of ['octaves', 'fifths', 'minor', 'major'] as const) {
        rack.setInsert(ENGINE, 0, { params: { ratios: ratiosOf(word) } })
        const take = await heldTake(`resonator-${word}`, SECONDS)
        expect(take.analysis.silent, word).toBe(false)
        expect(take.analysis.clipped, word).toBe(false)
        takes[word] = gainOf(take)
      }
      const heardGains = [
        `dry ${dryBands.join(' ')}`,
        `mix 0 ${at.map((r) => `${r}:${flat(r).toFixed(1)}`).join(' ')}`,
        ...Object.entries(takes).map(
          ([word, gain]) => `${word} ${at.map((r) => `${r}:${gain(r).toFixed(1)}`).join(' ')}`,
        ),
      ].join(' | ')
      const gain = (word: string) => takes[word] ?? (() => Number.NaN)

      // At mix 0 the bands stay level: nothing rings.
      for (const r of [1, 1.5, 2]) expect(Math.abs(flat(r) - flat(1.4)), heardGains).toBeLessThan(4)
      // 1.4 × the root is off every set's combs: the reference each ring stands above.
      // Every set rings at the root (and its comb at twice the root).
      for (const word of Object.keys(takes)) {
        expect(gain(word)(1) - gain(word)(1.4), `${word}: ${heardGains}`).toBeGreaterThan(10)
        expect(gain(word)(2) - gain(word)(1.4), `${word}: ${heardGains}`).toBeGreaterThan(10)
      }
      // Each set rings at its own ratios, and not at another's.
      expect(gain('octaves')(1.5) - gain('octaves')(1.4), heardGains).toBeLessThan(5)
      expect(gain('fifths')(1.5) - gain('fifths')(1.4), heardGains).toBeGreaterThan(10)
      expect(gain('fifths')(2.25) - gain('fifths')(1.4), heardGains).toBeGreaterThan(10)
      expect(gain('minor')(1.2) - gain('minor')(1.25), heardGains).toBeGreaterThan(10)
      expect(gain('minor')(1.5) - gain('minor')(1.4), heardGains).toBeGreaterThan(10)
      expect(gain('major')(1.25) - gain('major')(1.2), heardGains).toBeGreaterThan(10)
      expect(gain('major')(1.5) - gain('major')(1.4), heardGains).toBeGreaterThan(10)
    } finally {
      rack.setParams({ noise: 0, sub: 0.3, cutoff: 2000 })
    }
  })

  it('width: 0 makes the channels equal, 100 % leaves the sound as it was, the low band goes mono below the corner, and Haas gives a centred source a side (#176)', async () => {
    // A stereo source: the phaser's sides sweep half a cycle apart; at 10 Hz a
    // 1 s take averages ten sweeps, so two takes compare.
    rack.setInsert(ENGINE, 0, { type: 'phaser', params: { rateHz: 10, depth: 1, mix: 0.5 } })
    await insertNodesSettled([insertDefName('phaser')])
    const stereo = await heldTake('width-stereo')
    rack.setInsert(ENGINE, 1, { type: 'width' })
    await insertNodesSettled([insertDefName('phaser'), insertDefName('width')])
    const neutral = await heldTake('width-100')
    rack.setInsert(ENGINE, 1, { params: { width: 0 } })
    const mono = await heldTake('width-0')
    rack.setInsert(ENGINE, 1, { params: { width: 2 } })
    const wide = await heldTake('width-200')

    // The low band: a dark voice (most of it under 300 Hz) against a 1 kHz corner.
    rack.setParams({ cutoff: 300 })
    let low: Take
    let lowMono: Take
    try {
      rack.setInsert(ENGINE, 1, { params: { width: 1 } })
      low = await heldTake('width-low')
      rack.setInsert(ENGINE, 1, { params: { monoHz: 1000 } })
      lowMono = await heldTake('width-low-mono')
    } finally {
      rack.setParams({ cutoff: 2000 })
    }

    // Haas on a centred source: the phaser out, the width alone.
    rack.clearInsert(ENGINE, 0)
    rack.setInsert(ENGINE, 1, { params: { monoHz: 20, haasMs: 0 } })
    await insertNodesSettled([insertDefName('width')])
    const centred = await heldTake('width-centred')
    rack.setInsert(ENGINE, 1, { params: { haasMs: 15 } })
    const haas = await heldTake('width-haas')

    const side = (take: Take) => sideDb(take.wav)
    const what = [
      `stereo ${heard(stereo)} side ${side(stereo).toFixed(1)}`,
      `100 % ${heard(neutral)} side ${side(neutral).toFixed(1)}`,
      `0 % side ${side(mono).toFixed(1)}`,
      `200 % side ${side(wide).toFixed(1)}`,
      `low ${heard(low)} side ${side(low).toFixed(1)}`,
      `low mono ${heard(lowMono)} side ${side(lowMono).toFixed(1)}`,
      `centred side ${side(centred).toFixed(1)}`,
      `haas ${heard(haas)} side ${side(haas).toFixed(1)}`,
    ].join(' | ')
    // The source is stereo to begin with.
    expect(side(stereo), what).toBeGreaterThan(-60)
    // 100 %, the corner at its lowest: the bands sum flat, level and side as they came in.
    expect(Math.abs(neutral.analysis.rmsDb - stereo.analysis.rmsDb), what).toBeLessThan(1)
    expect(Math.abs(side(neutral) - side(stereo)), what).toBeLessThan(1.5)
    // 0: equal channels.
    expect(mono.analysis.silent, what).toBe(false)
    expect(side(mono), what).toBeLessThan(-70)
    // 200 %: twice the side.
    expect(side(wide) - side(neutral), what).toBeGreaterThan(4.5)
    expect(side(wide) - side(neutral), what).toBeLessThan(7.5)
    // Below the corner the channels come together; the mid is not filtered.
    // Read at A3's fundamental, 220 Hz, a fifth of the corner: the split's
    // 6 dB per octave takes ≈ 10 dB off the side there (the harmonics nearer
    // the corner lose less, so the whole side is the weaker measure).
    const sideAt220 = (take: Take) => bandDb(sideOf(take.wav), 220, 0.2, 0.95)
    const lowDrop = sideAt220(low) - sideAt220(lowMono)
    expect(lowDrop, `side at 220 Hz down ${lowDrop.toFixed(1)} dB | ${what}`).toBeGreaterThan(7)
    expect(side(low) - side(lowMono), what).toBeGreaterThan(3)
    expect(wide.analysis.clipped, what).toBe(false)
    expect(Math.abs(lowMono.analysis.rmsDb - low.analysis.rmsDb), what).toBeLessThan(1.5)
    // A centred source has no side until the Haas delay gives it one.
    expect(side(centred), what).toBeLessThan(-70)
    expect(side(haas), what).toBeGreaterThan(-50)
    expect(haas.analysis.clipped, what).toBe(false)
  })

  it('transient: the first milliseconds rise and fall with the attack knob, the tail stays where it was, and the extremes never click (#177)', async () => {
    // A sharp start (2 ms) into the default sustain: a start to shape, a tail to compare.
    rack.setParams({ attack: 0.002 })
    try {
      rack.setInsert(ENGINE, 0, { type: 'transient' })
      await insertNodesSettled([insertDefName('transient')])
      const takes: Record<string, Take> = {}
      for (const attackDb of [0, 12, -12, 18, -18]) {
        rack.setInsert(ENGINE, 0, { params: { attackDb } })
        takes[attackDb] = await heldTake(`transient-${attackDb}`)
      }
      // The start: the first 15 ms from the first sample above −60 dB. The tail: 0.4 s later, 0.3 s long.
      const shape = (take: Take) => {
        const mono = mixdown(take.wav)
        const rate = take.wav.sampleRate
        const first = mono.findIndex((sample) => Math.abs(sample) > 0.001)
        const db = (from: number, to: number) => {
          let sum = 0
          for (let i = from; i < to; i++) sum += (mono[i] ?? 0) ** 2
          return 10 * Math.log10(sum / (to - from) + 1e-12)
        }
        // The largest step between two samples, against the take's peak: a click is a step near the peak.
        let step = 0
        let peak = 0
        for (let i = 1; i < mono.length; i++) {
          step = Math.max(step, Math.abs((mono[i] ?? 0) - (mono[i - 1] ?? 0)))
          peak = Math.max(peak, Math.abs(mono[i] ?? 0))
        }
        return {
          start: db(first, first + Math.round(0.015 * rate)),
          tail: db(first + Math.round(0.4 * rate), first + Math.round(0.7 * rate)),
          step: step / peak,
        }
      }
      const shapes = Object.fromEntries(
        Object.entries(takes).map(([attackDb, take]) => [attackDb, shape(take)]),
      )
      const at = (attackDb: number) => shapes[attackDb] ?? { start: NaN, tail: NaN, step: NaN }
      const what = Object.entries(shapes)
        .map(
          ([attackDb, s]) =>
            `${attackDb} dB: start ${s.start.toFixed(1)} tail ${s.tail.toFixed(1)} step ${s.step.toFixed(2)}`,
        )
        .join(' | ')
      // The start follows the knob, both ways, and further at the extremes.
      expect(at(12).start - at(0).start, what).toBeGreaterThan(4)
      expect(at(0).start - at(-12).start, what).toBeGreaterThan(4)
      expect(at(18).start, what).toBeGreaterThan(at(12).start + 1)
      expect(at(-18).start, what).toBeLessThan(at(-12).start - 1)
      // The tail does not: within 1 dB of the unshaped take's.
      for (const attackDb of [12, -12, 18, -18]) {
        expect(Math.abs(at(attackDb).tail - at(0).tail), `${attackDb}: ${what}`).toBeLessThan(1)
      }
      // The shortest detection time is the hardest on the tail (the envelopes ripple most against it).
      rack.setInsert(ENGINE, 0, { params: { attackDb: 18, detectMs: 5 } })
      const short = shape(await heldTake('transient-18-short'))
      expect(
        Math.abs(short.tail - at(0).tail),
        `detect 5 ms: tail ${short.tail.toFixed(1)} | ${what}`,
      ).toBeLessThan(1)
      expect(short.start, what).toBeGreaterThan(at(0).start + 1)
      // No click: the shaped takes step no more, against their peak, than the unshaped one does (a margin for the sharper start).
      for (const attackDb of [18, -18]) {
        expect(at(attackDb).step, `${attackDb}: ${what}`).toBeLessThan(at(0).step * 2 + 0.05)
        expect(takes[attackDb]?.analysis.clipped, `${attackDb}: ${what}`).toBe(false)
      }
    } finally {
      rack.setParams({ attack: 0.005 })
    }
  })

  it('lo-fi bed: each part sounds alone and goes silent at 0, the hiss follows its centre, the sag moves a held note, and the bed sits under it (#178)', async () => {
    /** One second of the mix with no note: the bed alone. */
    const aloneTake = async (name: string) => {
      await probe.sync()
      const { path, analysis } = await session.record({ seconds: 1, name })
      return { analysis, wav: await wavOf(path) }
    }
    const OFF = { crackle: 0, hiss: 0, sagDb: 0 }
    const plain = await heldTake('lofi-dry-note', 2)
    rack.setInsert(ENGINE, 0, { type: 'lofi', params: OFF })
    await insertNodesSettled([insertDefName('lofi')])
    const off = await aloneTake('lofi-off')
    // The sag alone makes no sound (taken before any noise part was on: nothing is fading).
    rack.setInsert(ENGINE, 0, { params: { ...OFF, sagDb: 12, sagHz: 5 } })
    const sagAlone = await aloneTake('lofi-sag-alone')
    rack.setInsert(ENGINE, 0, { params: { ...OFF, hiss: 1, hissHz: 2000 } })
    const hissLow = await aloneTake('lofi-hiss-2k')
    rack.setInsert(ENGINE, 0, { params: { hissHz: 8000 } })
    const hissHigh = await aloneTake('lofi-hiss-8k')
    rack.setInsert(ENGINE, 0, { params: { ...OFF, crackle: 50 } })
    const crackle = await aloneTake('lofi-crackle')
    // Under a held note the sag moves the level.
    rack.setInsert(ENGINE, 0, { params: { ...OFF, sagDb: 12, sagHz: 5 } })
    const sagged = await heldTake('lofi-sag-note', 2)
    rack.setInsert(ENGINE, 0, { params: OFF })
    const steady = await heldTake('lofi-off-note', 2)
    // The bed under a note: the hiss at 8 kHz lifts the take's brightness.
    rack.setInsert(ENGINE, 0, { params: { ...OFF, hiss: 1, hissHz: 8000 } })
    const under = await heldTake('lofi-hiss-note')

    /** The spread, in dB, of a held take's 50 ms levels (its first and last frames left out). */
    const swing = (take: Take) => {
      const levels = levelTrack(take.wav, 0.05)
        .slice(2, -3)
        .map((point) => point.db)
      return Math.max(...levels) - Math.min(...levels)
    }
    const what = [
      `plain ${heard(plain)}`,
      `off ${off.analysis.rmsDb.toFixed(1)}`,
      `hiss 2k ${heard(hissLow)}`,
      `hiss 8k ${heard(hissHigh)}`,
      `crackle peak ${crackle.analysis.peakDb.toFixed(1)} rms ${crackle.analysis.rmsDb.toFixed(1)}`,
      `sag alone ${sagAlone.analysis.rmsDb.toFixed(1)}`,
      `sagged swing ${swing(sagged).toFixed(1)}`,
      `steady swing ${swing(steady).toFixed(1)} ${heard(steady)}`,
      `under ${heard(under)}`,
    ].join(' | ')
    // Every part at 0: nothing.
    expect(off.analysis.silent, what).toBe(true)
    expect(sagAlone.analysis.silent, what).toBe(true)
    // The hiss alone: measurable, and a band that follows its centre.
    expect(hissLow.analysis.silent, what).toBe(false)
    expect(hissHigh.analysis.rmsDb, what).toBeGreaterThan(-45)
    expect(centroid(hissHigh) / centroid(hissLow), what).toBeGreaterThan(2)
    expect(sideDb(hissHigh.wav), what).toBeGreaterThan(-60)
    // The crackle alone: measurable.
    expect(crackle.analysis.silent, what).toBe(false)
    expect(crackle.analysis.clipped, what).toBe(false)
    // The sag only takes level away, on average half its depth: the note is
    // quieter over the take, and its level moves more than a steady note's.
    // (The sag is random: how far it swings in two seconds varies, the mean far less.)
    expect(steady.analysis.rmsDb - sagged.analysis.rmsDb, what).toBeGreaterThan(2)
    expect(swing(sagged), what).toBeGreaterThan(swing(steady) + 1)
    // With every part at 0 a held note is the note itself.
    expect(Math.abs(steady.analysis.rmsDb - plain.analysis.rmsDb), what).toBeLessThan(0.5)
    expect(centroid(steady) / centroid(plain), what).toBeGreaterThan(0.95)
    expect(centroid(steady) / centroid(plain), what).toBeLessThan(1.05)
    // Under a note the bed is heard: the take is brighter than the note alone.
    expect(centroid(under) / centroid(steady), what).toBeGreaterThan(1.3)
    expect(under.analysis.clipped, what).toBe(false)
  })

  it('envelope filter: a loud note measures brighter than a soft one through it, more than their dry takes differ, and depth 0 leaves them as far apart as dry (#179)', async () => {
    const softDry = await heldTake('envfilter-soft-dry', 1, 20)
    const loudDry = await heldTake('envfilter-loud-dry', 1, 120)
    rack.setInsert(ENGINE, 0, { type: 'envfilter', params: { resonance: 0.3 } })
    await insertNodesSettled([insertDefName('envfilter')])
    const soft = await heldTake('envfilter-soft', 1, 20)
    const loud = await heldTake('envfilter-loud', 1, 120)
    rack.setInsert(ENGINE, 0, { params: { depthOct: 0 } })
    const softFlat = await heldTake('envfilter-soft-flat', 1, 20)
    const loudFlat = await heldTake('envfilter-loud-flat', 1, 120)
    const what = [
      `dry soft ${heard(softDry)}`,
      `dry loud ${heard(loudDry)}`,
      `soft ${heard(soft)}`,
      `loud ${heard(loud)}`,
      `flat soft ${heard(softFlat)}`,
      `flat loud ${heard(loudFlat)}`,
    ].join(' | ')
    const dryRatio = centroid(loudDry) / centroid(softDry)
    // The filter opens with the level: the loud note is brighter than the soft
    // one, by more than the voice's own velocity response.
    expect(centroid(loud) / centroid(soft), what).toBeGreaterThan(1.5)
    expect(centroid(loud) / centroid(soft), what).toBeGreaterThan(dryRatio * 1.3)
    // With no depth the cutoff stays at rest for both: no brighter than dry apart.
    expect(centroid(loudFlat) / centroid(softFlat), what).toBeLessThan(dryRatio * 1.15)
    // At rest (200 Hz) both are darker than their dry takes.
    expect(centroid(softFlat), what).toBeLessThan(centroid(softDry))
    expect(loud.analysis.clipped, what).toBe(false)
    // Every sweep knob at its top: 5 kHz × 2⁸ is far past Nyquist, and the
    // capped cutoff still gives a sound, open and whole.
    rack.setInsert(ENGINE, 0, { params: { cutoffHz: 5000, depthOct: 8, sensDb: 36 } })
    const top = await heldTake('envfilter-top', 1, 120)
    const topHeard = `top ${heard(top)} | ${what}`
    expect(top.analysis.silent, topHeard).toBe(false)
    expect(top.analysis.clipped, topHeard).toBe(false)
    expect(Number.isFinite(top.analysis.rmsDb), topHeard).toBe(true)
    expect(Math.abs(top.analysis.rmsDb - loudDry.analysis.rmsDb), topHeard).toBeLessThan(3)
  })

  it('two-band dynamics: at ratio 1 the output is the input across the crossover, and a loud low band is reduced without moving the high band (#180)', async () => {
    // A3's partials sit either side of a 600 Hz crossover: 220 and 440 Hz below, 880 Hz and up above.
    const LOW_HZ = 220
    const HIGH_HZ = 1760
    const at = (take: Take, hz: number) => bandDb(take.wav, hz, 0.3, 0.95)
    const dry = await heldTake('multiband-dry', 1, 120)
    rack.setInsert(ENGINE, 0, {
      type: 'multiband',
      params: { crossHz: 600, lowRatio: 1, highRatio: 1 },
    })
    await insertNodesSettled([insertDefName('multiband')])
    const flat = await heldTake('multiband-flat', 1, 120)
    // The low band squeezed hard, the high band left alone.
    rack.setInsert(ENGINE, 0, { params: { lowThresholdDb: -50, lowRatio: 10 } })
    const squeezed = await heldTake('multiband-low', 1, 120)
    const bands = (take: Take) =>
      `${at(take, LOW_HZ).toFixed(1)} / ${at(take, 440).toFixed(1)} / ${at(take, 880).toFixed(1)} / ${at(take, HIGH_HZ).toFixed(1)}`
    const what = `220 / 440 / 880 / 1760 Hz: dry ${bands(dry)} | ratio 1 ${bands(flat)} | low squeezed ${bands(squeezed)} | ${heard(dry)} | ${heard(flat)} | ${heard(squeezed)}`
    // Ratio 1 either side: every partial, the two beside the crossover too, within 0.5 dB of the input.
    for (const hz of [LOW_HZ, 440, 880, HIGH_HZ]) {
      expect(Math.abs(at(flat, hz) - at(dry, hz)), `${hz} Hz: ${what}`).toBeLessThan(0.5)
    }
    expect(Math.abs(flat.analysis.rmsDb - dry.analysis.rmsDb), what).toBeLessThan(0.5)
    // The loud low band comes down; the high band stays where it was.
    expect(at(flat, LOW_HZ) - at(squeezed, LOW_HZ), what).toBeGreaterThan(6)
    expect(Math.abs(at(squeezed, HIGH_HZ) - at(flat, HIGH_HZ)), what).toBeLessThan(1)

    // Each band is keyed by itself. With the crossover at 3 kHz the high band
    // is the voice's faint top (its filter is at 2 kHz), far under a −30 dB
    // threshold, while the whole voice is far over it: a high compressor keyed
    // by anything but its own band would take that top down by many dB.
    const TOP_HZ = 3080
    rack.setInsert(ENGINE, 0, {
      params: { crossHz: 3000, lowThresholdDb: -20, lowRatio: 1, highRatio: 1 },
    })
    const topFlat = await heldTake('multiband-top-flat', 1, 120)
    rack.setInsert(ENGINE, 0, { params: { highThresholdDb: -30, highRatio: 10 } })
    const topKeyed = await heldTake('multiband-top-keyed', 1, 120)
    const top = `3080 Hz: ratio 1 ${at(topFlat, TOP_HZ).toFixed(1)} | high ratio 10 at −30 dB ${at(topKeyed, TOP_HZ).toFixed(1)} | peak ${topFlat.analysis.peakDb.toFixed(1)} | ${what}`
    expect(topFlat.analysis.peakDb, top).toBeGreaterThan(-24)
    expect(Math.abs(at(topKeyed, TOP_HZ) - at(topFlat, TOP_HZ)), top).toBeLessThan(1.5)
  })

  it('reorder and bypass under a held note: no gap, no failure, no stray node', async () => {
    const failures: string[] = []
    const onPost = (line: string) => {
      if (/FAILURE|not found/i.test(line)) failures.push(line)
    }
    session.on('post', onPost)
    try {
      rack.setInsert(ENGINE, 0, { type: 'drive', params: { driveDb: 6, outDb: 0 } })
      rack.setInsert(ENGINE, 1, { type: 'eq', params: { lowDb: 3 } })
      rack.setInsert(ENGINE, 2, { type: 'chorus' })
      await insertNodesSettled(['usyn-insert-drive', 'usyn-insert-eq', 'usyn-insert-chorus'])
      await probe.sync()
      const source = 'inserts-held'
      const step = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      const { path } = await session.record({
        seconds: 2,
        name: 'inserts-reorder-bypass',
        onStarted: () => {
          rack.noteOn(A3, 40, source)
          // Moves spread over the take, while the note holds.
          void (async () => {
            await step(300)
            rack.moveInsert(ENGINE, 2, 0)
            await step(300)
            rack.setInsert(ENGINE, 1, { bypass: true })
            await step(300)
            rack.moveInsert(ENGINE, 0, 3)
            await step(300)
            rack.setInsert(ENGINE, 0, { bypass: false })
            rack.setInsert(ENGINE, 1, { type: 'tape' })
            await step(300)
            rack.clearInsert(ENGINE, 3)
          })()
        },
      })
      rack.noteOff(A3, source)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source))

      // [drive, eq, chorus] → chorus first → drive (slot 1) bypassed → chorus to
      // the end → drive back on, eq replaced by tape → the chorus (slot 3) cleared.
      expect(rack.inserts()[ENGINE].map((slot) => slot?.type ?? null)).toEqual([
        'drive',
        'tape',
        null,
        null,
      ])
      expect(rack.inserts()[ENGINE][0]?.bypass).toBe(false)
      await insertNodesSettled(['usyn-insert-drive', 'usyn-insert-tape'])
      // No gap: every 50 ms of the held note sounds (skipping the onset and the release).
      const levels = levelTrack(await wavOf(path), 0.05).slice(1, -2)
      expect(Math.min(...levels.map((point) => point.db))).toBeGreaterThan(-60)
      expect(failures).toEqual([])
      expect(INSERT_SLOTS).toBe(4)
    } finally {
      session.off('post', onPost)
    }
  })

  it('survives a CmdPeriod: the rebuilt tree gets the chain back, in order', async () => {
    rack.setInsert(ENGINE, 0, { type: 'gate', params: { thresholdDb: -6 } })
    rack.setInsert(ENGINE, 1, { type: 'eq' })
    await insertNodesSettled(['usyn-insert-gate', 'usyn-insert-eq'])
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    await insertNodesSettled(['usyn-insert-gate', 'usyn-insert-eq'])
    expect((await heldTake('gate-after-cmdperiod')).analysis.silent).toBe(true)
    expect(numericArgs).toBeDefined()
  })
})

type Take = Awaited<ReturnType<typeof heldTake>>
const crest = (take: Take) => take.analysis.peakDb - take.analysis.rmsDb

/**
 * Each type at settings that make it plain (the takes above), and how its
 * fully wet take differs from the dry one. The drive and the shaper play the
 * near-sine voice (cutoff 300 Hz): their harmonics are what they add.
 */
const BLENDS: readonly {
  type: (typeof INSERT_TYPES)[number]
  params: Record<string, number>
  dark?: boolean
  wet: (dry: Take, wet: Take) => boolean
}[] = [
  {
    type: 'drive',
    params: { driveDb: 36, toneHz: 18000, outDb: 0 },
    dark: true,
    wet: (dry, wet) => crest(wet) < crest(dry) - 1.5,
  },
  {
    type: 'eq',
    params: { highDb: -15, highHz: 1000 },
    wet: (dry, wet) => centroid(wet) < centroid(dry) * 0.75,
  },
  {
    type: 'compressor',
    params: { thresholdDb: -40, ratio: 10, attackMs: 1 },
    wet: (dry, wet) => dry.analysis.rmsDb - wet.analysis.rmsDb > 6,
  },
  {
    type: 'chorus',
    params: { rateHz: 2, depthMs: 5, delayMs: 10 },
    wet: (_dry, wet) => sideDb(wet.wav) > -40,
  },
  {
    type: 'bitcrusher',
    params: { bits: 6, rateHz: 4000 },
    wet: (dry, wet) => centroid(wet) > centroid(dry) * 1.2,
  },
  {
    type: 'phaser',
    params: { rateHz: 1, depth: 1, feedback: 0.7 },
    wet: (_dry, wet) => sideDb(wet.wav) > -50,
  },
  {
    type: 'autofilter',
    params: { cutoffHz: 300, depthOct: 0, resonance: 0 },
    wet: (dry, wet) => centroid(wet) < centroid(dry) * 0.6,
  },
  {
    type: 'tape',
    params: { driveDb: 0, warmthHz: 1000, wow: 0, outDb: 0 },
    wet: (dry, wet) => centroid(wet) < centroid(dry) * 0.75,
  },
  { type: 'gate', params: { thresholdDb: -6 }, wet: (_dry, wet) => wet.analysis.silent },
  {
    type: 'shaper',
    params: { driveDb: 40, curve: 0, bias: 0, toneHz: 18000, outDb: -12 },
    dark: true,
    wet: (dry, wet) => centroid(wet) > centroid(dry) * 1.05,
  },
]

/** A take's level, brightness and width, for the failure message. */
const heard = (take: Take) =>
  `${take.analysis.rmsDb.toFixed(1)} dB, ${centroid(take).toFixed(0)} Hz, side ${sideDb(take.wav).toFixed(1)} dB, crest ${crest(take).toFixed(1)} dB`

describe('dry/wet and delta listen on real SuperCollider (#174)', () => {
  it.each(BLENDS)('$type: at mix 0 it is the dry sound, at mix 1 its effect', async (blend) => {
    if (blend.dark) rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet: dryMix } = await throughInsert({
        type: blend.type,
        params: { ...blend.params, mix: 0 },
      })
      rack.setInsert(ENGINE, 0, { params: { mix: 1 } })
      const wet = await heldTake(`${blend.type}-mix1`)
      const what = `dry ${heard(dry)} | mix 0 ${heard(dryMix)} | mix 1 ${heard(wet)}`
      // Mix 0: the dry signal itself — the same level, brightness and centre.
      expect(dryMix.analysis.silent, what).toBe(false)
      expect(Math.abs(dryMix.analysis.rmsDb - dry.analysis.rmsDb), what).toBeLessThan(1)
      expect(centroid(dryMix) / centroid(dry), what).toBeGreaterThan(0.9)
      expect(centroid(dryMix) / centroid(dry), what).toBeLessThan(1.1)
      expect(Math.abs(crest(dryMix) - crest(dry)), what).toBeLessThan(0.75)
      expect(sideDb(dryMix.wav), what).toBeLessThan(-70)
      expect(blend.wet(dry, dryMix), what).toBe(false)
      // Mix 1: the effect, as its own take above shows it.
      expect(blend.wet(dry, wet), what).toBe(true)
    } finally {
      if (blend.dark) rack.setParams({ cutoff: 2000 })
    }
  })

  it('a closed gate at mix 0.5 is the dry at half its level (−6 dB)', async () => {
    const { dry, wet } = await throughInsert({
      type: 'gate',
      params: { thresholdDb: -6, mix: 0.5 },
    })
    expect(wet.analysis.rmsDb - dry.analysis.rmsDb, `${heard(dry)} | ${heard(wet)}`).toBeCloseTo(
      -6.02,
      0,
    )
  })

  it('delta plays what the insert takes away, past the mix: a closed gate’s delta is the whole dry sound', async () => {
    // At mix 0 the gate is inaudible; its delta ignores the mix and plays wet − dry = −dry.
    const { dry } = await throughInsert({ type: 'gate', params: { thresholdDb: -6, mix: 0 } })
    expect(rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } }).delta).toEqual({
      engine: ENGINE,
      slot: 0,
    })
    const delta = await heldTake('gate-delta')
    expect(delta.analysis.silent).toBe(false)
    expect(
      Math.abs(delta.analysis.rmsDb - dry.analysis.rmsDb),
      `${heard(dry)} | ${heard(delta)}`,
    ).toBeLessThan(1)
  })

  it('a flat EQ adds nothing: its delta is all but silent', async () => {
    const { dry } = await throughInsert({ type: 'eq', params: {} })
    rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
    const delta = await heldTake('eq-flat-delta')
    expect(dry.analysis.silent).toBe(false)
    expect(delta.analysis.rmsDb, heard(delta)).toBeLessThan(-60)
  })

  it('the delta of a bypassed insert is silence; unbypassing ends delta, and a plain bypass is the dry', async () => {
    const { dry } = await throughInsert({
      type: 'drive',
      params: { driveDb: 36, toneHz: 18000, outDb: 0 },
    })
    rack.setInsert(ENGINE, 0, { bypass: true })
    rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
    const bypassedDelta = await heldTake('drive-bypassed-delta')
    expect(bypassedDelta.analysis.silent, heard(bypassedDelta)).toBe(true)

    // Unbypassing ends delta (as any bypass change does): the drive itself is heard again.
    rack.setInsert(ENGINE, 0, { bypass: false })
    expect(rack.mixState().delta).toBeNull()
    rack.setInsert(ENGINE, 0, { bypass: true })
    const back = await heldTake('drive-bypassed-after-delta')
    expect(
      Math.abs(back.analysis.rmsDb - dry.analysis.rmsDb),
      `${heard(dry)} | ${heard(back)}`,
    ).toBeLessThan(1)
  })

  it('delta ignores the mix on an insert that adds content: a drive’s delta is the same at mix 0.3 and 1', async () => {
    // The near-sine voice (as the drive take above): what the drive adds is its harmonics.
    rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet } = await throughInsert({
        type: 'drive',
        params: { driveDb: 36, toneHz: 18000, outDb: 0, mix: 1 },
      })
      rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
      const full = await heldTake('drive-delta-mix1')
      rack.mix({ action: 'set', delta: null })
      rack.setInsert(ENGINE, 0, { params: { mix: 0.3 } })
      rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
      const partial = await heldTake('drive-delta-mix03')
      const what = `dry ${heard(dry)} | wet ${heard(wet)} | delta@1 ${heard(full)} | delta@0.3 ${heard(partial)}`
      expect(full.analysis.silent, what).toBe(false)
      expect(Math.abs(partial.analysis.rmsDb - full.analysis.rmsDb), what).toBeLessThan(1)
      // Wet minus dry is the driven signal less a quiet sine: far louder than the dry and
      // squared off (a lower crest), never the dry itself.
      expect(full.analysis.rmsDb - dry.analysis.rmsDb, what).toBeGreaterThan(10)
      expect(crest(dry) - crest(full), what).toBeGreaterThan(2)
    } finally {
      rack.setParams({ cutoff: 2000 })
    }
  })

  it('an insert put in with no mix sounds at its default: a drive at 1, a chorus at 0.5', async () => {
    const drive = { driveDb: 36, toneHz: 18000, outDb: 0 }
    await throughInsert({ type: 'drive', params: drive })
    const unset = await heldTake('drive-mix-unset')
    rack.setInsert(ENGINE, 0, { params: { mix: 1 } })
    const one = await heldTake('drive-mix-one')
    expect(
      Math.abs(unset.analysis.rmsDb - one.analysis.rmsDb),
      `${heard(unset)} | ${heard(one)}`,
    ).toBeLessThan(0.5)
    expect(Math.abs(crest(unset) - crest(one)), `${heard(unset)} | ${heard(one)}`).toBeLessThan(0.5)
    rack.clearInsert(ENGINE, 0)
    await insertNodesSettled([])
    const chorus = { rateHz: 2, depthMs: 5 }
    rack.setInsert(ENGINE, 0, { type: 'chorus', params: chorus })
    await insertNodesSettled(['usyn-insert-chorus'])
    const chorusUnset = await heldTake('chorus-mix-unset')
    rack.setInsert(ENGINE, 0, { params: { mix: 0.5 } })
    const half = await heldTake('chorus-mix-half')
    const what = `${heard(chorusUnset)} | ${heard(half)}`
    expect(Math.abs(chorusUnset.analysis.rmsDb - half.analysis.rmsDb), what).toBeLessThan(1)
    expect(Math.abs(sideDb(chorusUnset.wav) - sideDb(half.wav)), what).toBeLessThan(3)
  })

  it('bypassing, replacing or clearing the insert listened to under a held note ends delta to the dry: never a dropout', async () => {
    const dry = await heldTake('delta-ends-dry-ref')
    rack.setInsert(ENGINE, 0, { type: 'drive', params: { driveDb: 36, toneHz: 18000, outDb: 0 } })
    await insertNodesSettled(['usyn-insert-drive'])
    await probe.sync()
    const source = 'inserts-delta-ends'
    const step = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const ends: string[] = []
    const listen = () => rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
    const { path } = await session.record({
      seconds: 2.4,
      name: 'inserts-delta-ends',
      onStarted: () => {
        rack.noteOn(A3, 40, source)
        listen()
        // Each end lands while delta is on, the note holding through all of them.
        void (async () => {
          await step(400)
          rack.setInsert(ENGINE, 0, { bypass: true })
          ends.push(JSON.stringify(rack.mixState().delta))
          await step(300)
          rack.setInsert(ENGINE, 0, { bypass: false })
          listen()
          await step(300)
          // A gate at mix 0 is the dry; its delta, −dry, is never quiet.
          rack.setInsert(ENGINE, 0, { type: 'gate', params: { thresholdDb: -6, mix: 0 } })
          ends.push(JSON.stringify(rack.mixState().delta))
          await step(300)
          listen()
          await step(300)
          rack.clearInsert(ENGINE, 0)
          ends.push(JSON.stringify(rack.mixState().delta))
        })()
      },
    })
    rack.noteOff(A3, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
    expect(ends).toEqual(['null', 'null', 'null'])
    const levels = levelTrack(await wavOf(path), 0.05).slice(1, -2)
    // No 50 ms of the held note goes quiet: an end fades to the dry, never to silence.
    const quietest = Math.min(...levels.map((point) => point.db))
    expect(quietest, `${quietest.toFixed(1)} | ${heard(dry)}`).toBeGreaterThan(
      dry.analysis.rmsDb - 12,
    )
    // After the clear's fade the chain is empty: the dry, at its level.
    const last = levels.slice(-4).map((point) => point.db)
    const lastDb = 10 * Math.log10(last.reduce((sum, db) => sum + 10 ** (db / 10), 0) / last.length)
    expect(
      Math.abs(lastDb - dry.analysis.rmsDb),
      `${lastDb.toFixed(1)} | ${heard(dry)}`,
    ).toBeLessThan(3)
  })
})
