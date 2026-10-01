import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData, type WavAnalysis } from '../audio/analyze.js'
import { fft } from '../audio/fft.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { isPidAlive, ScSession } from '../session.js'
import { getEngine, presetParams, synthDefNames } from './catalog.js'
import { TUBE_MAX_HZ } from './defs/physical.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The physical engine (#17) played through the EngineRack on real
 * SuperCollider (SC_INTEGRATION=1), one boot for the file. Every note is one
 * voice at velocity 64 (amp ≈ 0.15), started on `/usyn/recstarted` so a
 * recording begins at the note's onset; the steal check plays a −40 dB,
 * velocity-20 cluster.
 *
 * Signatures are relative A/B comparisons within this boot (grill #2), with
 * harmonicity measured against the known note f0 at ≥ 150 Hz (#8 note 2).
 * Tuning is checked to the cent — the analyzer's integer-lag f0 is ±8 ¢ at
 * 440 Hz (sc-reply-facts fact 6): the sustained tube by a fractional-lag
 * autocorrelation, the decaying string by the peak of its fundamental.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: answers /g_queryTree and /sync without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

const GROUP = engineGroupId('physical')
const C3 = 48
const C4 = 60
const A4 = 69
const C5 = 72
const C6 = 84
const MODEL = { string: 0, bar: 1, tube: 2 } as const
type Model = keyof typeof MODEL

/** The engine defaults, with a flat ADSR so only the model shapes the sound, and a short release. */
const BASE = {
  material: 0.5,
  breath: 0.6,
  noise: 0.1,
  brightness: 0.6,
  decayTime: 2,
  damping: 0.3,
  attack: 0.001,
  decay: 0.5,
  sustain: 1,
  release: 0.1,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-physical-'))
  rack.select('physical')
  rack.setParams(BASE)
  session = await ScSession.create({
    runDir: join(dir, 'run'),
    recordingsDir: join(dir, 'recordings'),
  })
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

const noVoiceFrom = (source: string) => (voices: readonly RackVoice[]) =>
  voices.every((voice) => voice.source !== source)

/** `[nodeId, SynthDef name]` of every synth in `group`, from `/g_queryTree`. */
async function synthsIn(group: number): Promise<Array<[number, string]>> {
  const reply = await probe.request(
    { address: '/g_queryTree', args: [group, 0] },
    '/g_queryTree.reply',
    3000,
    (r) => r.args[1]?.value === group,
  )
  // [flag, group, n, then per child: id, childCount (−1 = synth), defName (synths only)]
  const args = reply.args.map((arg) => arg.value)
  const synths: Array<[number, string]> = []
  for (let i = 3; i + 1 < args.length; ) {
    const id = args[i] as number
    if (args[i + 1] === -1) {
      synths.push([id, String(args[i + 2])])
      i += 3
    } else {
      i += 2
    }
  }
  return synths
}

interface Struck {
  readonly analysis: WavAnalysis
  readonly data: WavData
}

let strikes = 0

/**
 * Play `note` on `model` from the recorder's first block, hold it for the
 * whole recording, then release it and wait for its `/n_end`.
 */
async function strike(
  model: Model,
  note: number,
  seconds: number,
  params: Record<string, number> = {},
): Promise<Struck> {
  rack.setParams({ ...BASE, ...params, model: MODEL[model] })
  const source = `strike:${++strikes}`
  let nodeId: number | null = null
  await probe.sync() // the knobs' /n_set lands before the recorder (via sclang) starts
  const { path } = await session.record({
    seconds,
    name: `physical-${model}-${note}-${strikes}`,
    onStarted: () => {
      nodeId = rack.noteOn(note, 64, source)
    },
  })
  rack.noteOff(note, source)
  await voicesUntil(noVoiceFrom(source))
  expect(nodeId).not.toBeNull()
  const data = decodeWav(new Uint8Array(await readFile(path)))
  return { analysis: analyzeWavData(data), data }
}

/** The recording from `fromSec` on — the onset skipped. */
function after(data: WavData, fromSec: number): WavData {
  const start = Math.round(fromSec * data.sampleRate) * data.channels
  const samples = data.samples.subarray(start)
  return { ...data, samples, frames: samples.length / data.channels }
}

function monoOf(data: WavData): Float64Array {
  const { channels, frames } = data
  const x = new Float64Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    for (let c = 0; c < channels; c++) sum += data.samples[i * channels + c] as number
    x[i] = sum / channels
  }
  return x
}

/**
 * f0 to a fraction of a cent: the normalized autocorrelation's best lag within
 * ±40% of the expected period, refined by a parabola through its neighbours
 * (the research probe's estimator, sc-reply-facts fact 6).
 */
function preciseF0Hz(data: WavData, expectHz: number): number {
  const { sampleRate, frames } = data
  const x = monoOf(data)
  const period = sampleRate / expectHz
  const minLag = Math.max(2, Math.floor(0.6 * period))
  const maxLag = Math.ceil(1.4 * period)
  const span = frames - maxLag - 2
  const r = new Float64Array(maxLag + 2)
  let e0 = 0
  for (let n = 0; n < span; n++) e0 += (x[n] as number) ** 2
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let cross = 0
    let el = 0
    for (let n = 0; n < span; n++) {
      cross += (x[n] as number) * (x[n + lag] as number)
      el += (x[n + lag] as number) ** 2
    }
    r[lag] = cross / Math.sqrt(e0 * el)
  }
  let best = minLag
  for (let lag = minLag; lag <= maxLag; lag++) {
    if ((r[lag] as number) > (r[best] as number)) best = lag
  }
  const [a, b, c] = [r[best - 1] as number, r[best] as number, r[best + 1] as number]
  const den = a - 2 * b + c
  return sampleRate / (best + (den === 0 ? 0 : (0.5 * (a - c)) / den))
}

/**
 * The fundamental's own frequency: the strongest bin within ±5% of `expectHz`
 * in a 2^20-point zero-padded spectrum of the whole (decaying) note, refined by
 * a parabola through the log magnitudes. Unlike the autocorrelation, it is not
 * pulled sharp by upper partials that a loss filter delays less.
 */
function fundamentalHz(data: WavData, expectHz: number): number {
  const size = 1 << 20
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  re.set(monoOf(data).subarray(0, size))
  fft(re, im)
  const binHz = data.sampleRate / size
  const level = (k: number) => Math.log(Math.hypot(re[k] as number, im[k] as number) + 1e-30)
  let best = Math.ceil((0.95 * expectHz) / binHz)
  for (let k = best; k <= Math.floor((1.05 * expectHz) / binHz); k++) {
    if (level(k) > level(best)) best = k
  }
  const [a, b, c] = [level(best - 1), level(best), level(best + 1)]
  const den = a - 2 * b + c
  return (best + (den === 0 ? 0 : (0.5 * (a - c)) / den)) * binHz
}

const cents = (measured: number, target: number) => 1200 * Math.log2(measured / target)

/** Logs a test's measurements — visible with `--reporter=default` (the agent reporter hides them). */
function measured(label: string, values: Record<string, number | null | undefined>): void {
  const fields = Object.entries(values).map(
    ([key, value]) => `${key}=${typeof value === 'number' ? Number(value.toFixed(3)) : value}`,
  )
  console.info(`[physical] ${label}: ${fields.join(' ')}`)
}

const within = (actual: number | null | undefined, expected: number, tolerance: number) => {
  expect(actual).not.toBeNull()
  expect(actual).toBeDefined()
  expect(Math.abs((actual as number) - expected) / expected).toBeLessThanOrEqual(tolerance)
}

describe('the physical engine through the EngineRack (real SuperCollider)', () => {
  it('installs every model’s SynthDef: string, bar and tube are all playable', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
    for (const model of Object.values(MODEL)) {
      rack.setParams({ model })
      expect(rack.snapshot().unavailable.physical).toBeUndefined()
    }
    expect(synthDefNames(getEngine('physical'))).toEqual([
      'usyn-phys-string',
      'usyn-phys-bar',
      'usyn-phys-tube',
    ])
  })

  it('the string decays, and decayTime 1 decays ≥ 1.8× faster than decayTime 4', async () => {
    const short = await strike('string', C4, 2.5, { decayTime: 1 })
    const long = await strike('string', C4, 2.5, { decayTime: 4 })
    const fast = short.analysis.spectrum?.decayDbPerSec as number
    const slow = long.analysis.spectrum?.decayDbPerSec as number
    measured('string decay dB/s', { decayTime1: fast, decayTime4: slow, ratio: fast / slow })
    for (const { analysis } of [short, long]) {
      expect(analysis.silent).toBe(false)
      expect(analysis.clipped).toBe(false)
    }
    expect(fast).toBeLessThan(-5)
    expect(slow).toBeLessThan(-5)
    expect(fast / slow).toBeGreaterThanOrEqual(1.8)
  })

  it('the tube sustains at its pitch: C3 plays 130.8 Hz ±3%, envModDepth < 0.3 (attack skipped)', async () => {
    const { data } = await strike('tube', C3, 2)
    const held = analyzeWavData(after(data, 0.5), { f0Hz: midiToFreq(C3) })
    measured('tube C3', {
      f0Hz: held.f0Hz,
      envModDepth: held.spectrum?.envModDepth,
      harmonicity: held.spectrum?.harmonicity,
      rmsDb: held.rmsDb,
    })
    expect(held.silent).toBe(false)
    expect(held.clipped).toBe(false)
    expect(held.rmsDb).toBeGreaterThan(-40)
    expect(held.spectrum?.envModDepth).toBeLessThan(0.3)
    within(held.f0Hz, midiToFreq(C3), 0.03) // an inverted loop would play 65.4 Hz
    expect(midiToFreq(C3)).toBeCloseTo(130.81, 1)
    expect(held.spectrum?.harmonicity).toBeGreaterThan(0.9)
  })

  it('the bar is less harmonic than the string (C4, both at their defaults)', async () => {
    const f0Hz = midiToFreq(C4)
    const string = analyzeWavData((await strike('string', C4, 1.5)).data, { f0Hz })
    const bar = analyzeWavData((await strike('bar', C4, 1.5)).data, { f0Hz })
    const stringHarmonicity = string.spectrum?.harmonicity as number
    const barHarmonicity = bar.spectrum?.harmonicity as number
    measured('harmonicity at C4', { string: stringHarmonicity, bar: barHarmonicity })
    expect(bar.silent).toBe(false)
    expect(bar.clipped).toBe(false)
    expect(barHarmonicity).toBeLessThan(stringHarmonicity)
    expect(stringHarmonicity - barHarmonicity).toBeGreaterThanOrEqual(0.1)
  })

  it('material 0 tunes the bar’s modes to harmonics; material 1 to a free bar', async () => {
    const f0Hz = midiToFreq(C4)
    const harmonic = analyzeWavData((await strike('bar', C4, 1.5, { material: 0 })).data, { f0Hz })
    const free = analyzeWavData((await strike('bar', C4, 1.5, { material: 1 })).data, { f0Hz })
    measured('bar harmonicity by material', {
      material0: harmonic.spectrum?.harmonicity,
      material1: free.spectrum?.harmonicity,
    })
    expect(harmonic.spectrum?.harmonicity).toBeGreaterThan(0.95)
    expect(free.spectrum?.harmonicity).toBeLessThan(0.9)
  })

  it('the tube stays in tune where its loss filter is heaviest (C5, damping 1: within ±10 ¢)', async () => {
    // Uncompensated, the OnePole's phase delay plays this ≈ 40 ¢ flat.
    const { data } = await strike('tube', C5, 2, { damping: 1 })
    const off = cents(preciseF0Hz(after(data, 0.5), midiToFreq(C5)), midiToFreq(C5))
    measured('tube C5 damping 1', { cents: off })
    expect(Math.abs(off)).toBeLessThanOrEqual(10)
  })

  it('a heavily damped tube speaks on every strike: it never latches onto DC (6× C5, damping 1)', async () => {
    // The loss low-pass passes DC ~2% a trip more than this fundamental, so without
    // the LeakDC inside the loop most strikes latch onto a DC level and play silence
    // (measured: 2 of 3, −75 dB). With it, DC has no loop gain at all.
    const levels: number[] = []
    for (let i = 0; i < 6; i++) {
      const { data } = await strike('tube', C5, 1, { damping: 1 })
      levels.push(analyzeWavData(after(data, 0.5)).rmsDb)
    }
    measured('tube C5 damping 1, rmsDb per strike', Object.fromEntries(levels.entries()))
    for (const rmsDb of levels) expect(rmsDb).toBeGreaterThan(-40)
  })

  it('the string stays in tune with heavy damping (A4, damping 0.6: within ±6 ¢)', async () => {
    // Uncompensated, Pluck's loss filter plays this ≈ 18 ¢ flat.
    const { data } = await strike('string', A4, 1.5, { damping: 0.6 })
    const off = cents(fundamentalHz(data, midiToFreq(A4)), midiToFreq(A4))
    measured('string A4 damping 0.6', { cents: off })
    expect(Math.abs(off)).toBeLessThanOrEqual(6)
  })

  it('a gentle breath, just past the threshold, still speaks (C5, breath 0.12)', async () => {
    const { data } = await strike('tube', C5, 2, { breath: 0.12, noise: 0 })
    const held = analyzeWavData(after(data, 0.8))
    measured('tube C5 breath 0.12', { rmsDb: held.rmsDb, f0Hz: held.f0Hz })
    expect(held.rmsDb).toBeGreaterThan(-45)
    within(held.f0Hz, midiToFreq(C5), 0.03)
  })

  it(`the tube caps its pitch at ${TUBE_MAX_HZ} Hz: C6 (1046.5 Hz) plays ${TUBE_MAX_HZ} Hz ±3%`, async () => {
    const { data } = await strike('tube', C6, 2)
    const held = analyzeWavData(after(data, 0.5))
    measured('tube C6', { f0Hz: held.f0Hz })
    expect(held.silent).toBe(false)
    within(held.f0Hz, TUBE_MAX_HZ, 0.03)
  })

  it.each(getEngine('physical').presets.map((preset) => [preset.name, preset] as const))(
    'factory preset %s sounds at C4, unclipped',
    async (_name, preset) => {
      const params = presetParams(getEngine('physical'), preset)
      const model = (Object.keys(MODEL) as Model[])[params.model as number] as Model
      const { data } = await strike(model, C4, 1.5, params)
      const heard = analyzeWavData(model === 'tube' ? after(data, 0.5) : data)
      measured(`preset ${preset.name}`, { rmsDb: heard.rmsDb, f0Hz: heard.f0Hz })
      expect(heard.silent).toBe(false)
      expect(heard.clipped).toBe(false)
      expect(heard.rmsDb).toBeGreaterThan(-50)
      if (model !== 'bar') within(heard.f0Hz, midiToFreq(C4), 0.03)
    },
  )

  it.each(['string', 'bar'] as const)(
    'a held %s rings out and frees itself: /n_end with the key still down',
    async (model) => {
      rack.setParams({ ...BASE, decayTime: 0.1, model: MODEL[model] })
      const source = `ring-out:${model}`
      const nodeId = rack.noteOn(C4, 64, source)
      expect(nodeId).not.toBeNull()
      // No noteOff: DetectSilence ends the node, and its /n_end removes the voice.
      await voicesUntil(noVoiceFrom(source), 3000)
      expect(await synthsIn(GROUP)).toEqual([])
      rack.noteOff(C4, source) // the key comes up later: nothing left to release
      expect(rack.snapshot().voices).toEqual([])
    },
  )

  it('releasing a held tube frees it', async () => {
    rack.setParams({ ...BASE, model: MODEL.tube })
    const nodeId = rack.noteOn(C3, 64, 'tube-held')
    expect(nodeId).not.toBeNull()
    await probe.sync()
    expect(await synthsIn(GROUP)).toEqual([[nodeId, 'usyn-phys-tube']])
    rack.noteOff(C3, 'tube-held')
    await voicesUntil(noVoiceFrom('tube-held'), 3000)
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('the model is picked per note: a sounding string keeps its def when the model changes', async () => {
    rack.setParams({ ...BASE, decayTime: 4, model: MODEL.string })
    const string = rack.noteOn(C4, 64, 'switch')
    rack.setParams({ model: MODEL.tube })
    const tube = rack.noteOn(C3, 64, 'switch')
    rack.setParams({ model: MODEL.bar })
    const bar = rack.noteOn(A4, 64, 'switch')
    try {
      await probe.sync()
      expect(await synthsIn(GROUP)).toEqual([
        [string, 'usyn-phys-string'],
        [tube, 'usyn-phys-tube'],
        [bar, 'usyn-phys-bar'],
      ])
    } finally {
      rack.releaseSource('switch')
      await voicesUntil(noVoiceFrom('switch'))
    }
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('17 held tubes → 16 synths: the oldest is stolen and ends', async () => {
    rack.setParams({ ...BASE, level: -40, model: MODEL.tube })
    try {
      for (let i = 0; i < 17; i++) expect(rack.noteOn(36 + i, 20, 'cap')).not.toBeNull()
      const voices = await voicesUntil(
        (current) => current.length === 16 && current.every((voice) => voice.state === 'held'),
      )
      expect(voices.map((voice) => voice.note)).toEqual(
        Array.from({ length: 16 }, (_, i) => 37 + i),
      )
      const synths = await synthsIn(GROUP)
      expect(synths.map(([id]) => id).sort()).toEqual(voices.map((voice) => voice.nodeId).sort())
    } finally {
      rack.releaseSource('cap')
      await voicesUntil(noVoiceFrom('cap'))
      rack.setParams({ level: 0 })
    }
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('disposes cleanly, leaving no SC processes behind', async () => {
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    rack.dispose()
    await session.dispose()
    expect(rack.snapshot().voices).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (pids.sclang) expect(isPidAlive(pids.sclang)).toBe(false)
    if (pids.scsynth) expect(isPidAlive(pids.scsynth)).toBe(false)
  })
})
