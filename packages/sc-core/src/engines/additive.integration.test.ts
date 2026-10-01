import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData, type WavAnalysis } from '../audio/analyze.js'
import { fft } from '../audio/fft.js'
import type { SpectralSummary } from '../audio/spectrum.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { isPidAlive, ScSession } from '../session.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The additive engine played through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1), one boot for the file. Its signature: a sum of sines on
 * the harmonic series whose balance the knobs set directly — tilt moves the
 * centroid, evenLevel empties the even harmonics, stretch pulls the partials
 * off the series. Sound: one voice at a time at velocity 64 (amp ≈ 0.15),
 * A3 except one C7, about 16 s in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: answers /sync without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

/** A3: above the ~150 Hz floor where the analyzer's harmonicity is reliable (#8). */
const A3 = 57
/** C7, 2093 Hz: its 11th partial is already above 0.45 × 48 kHz. */
const C7 = 96

/** A steady patch: 16 harmonic partials at 1/k, no shimmer or stretch, full sustain. */
const STEADY = {
  partials: 16,
  stretch: 0,
  tilt: 1,
  evenLevel: 1,
  shimmer: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-additive-'))
  // Knobs work while SC is off: engine and patch are chosen before there is any session.
  rack.select('additive')
  rack.setParams(STEADY)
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

/**
 * Hold `note` at velocity 64 on `source` while `body` runs, then release it and
 * wait for its /n_end — so a voice that never frees itself fails the test.
 */
async function holding<T>(source: string, body: () => Promise<T>, note = A3): Promise<T> {
  expect(rack.noteOn(note, 64, source)).not.toBeNull()
  try {
    return await body()
  } finally {
    rack.noteOff(note, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  }
}

interface Take {
  readonly analysis: WavAnalysis
  readonly spectrum: SpectralSummary
  readonly wav: WavData
}

/** One second of the master output, analyzed against the note's known f0. */
async function take(name: string, note = A3): Promise<Take> {
  // scsynth handles commands in arrival order, so a probe round trip proves the
  // rack's /n_set is in place before the recorder (via sclang) starts.
  await probe.sync()
  const { path } = await session.record({ seconds: 1, name })
  const bytes = await readFile(path)
  const wav = decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  // record() analyzes without an f0, which leaves harmonicity and evenOddRatio null.
  const analysis = analyzeWavData(wav, { f0Hz: midiToFreq(note) })
  expect(analysis.silent).toBe(false)
  expect(analysis.clipped).toBe(false)
  expect(analysis.spectrum).toBeDefined()
  return { analysis, spectrum: analysis.spectrum as SpectralSummary, wav }
}

/**
 * How far the 2nd harmonic's level wanders against the 1st over a take: the
 * standard deviation (dB) of their power ratio across half-overlapping
 * 4096-point Hann frames — 0 for partials at fixed levels.
 */
function harmonicBalanceWanderDb({ wav }: Take, f0: number): number {
  const size = 4096
  const binHz = wav.sampleRate / size
  const mono = new Float64Array(wav.frames)
  for (let i = 0; i < wav.frames; i++) {
    for (let c = 0; c < wav.channels; c++) {
      mono[i] = (mono[i] as number) + (wav.samples[i * wav.channels + c] as number)
    }
  }
  const ratiosDb: number[] = []
  for (let start = 0; start + size <= mono.length; start += size / 2) {
    const re = new Float64Array(size)
    const im = new Float64Array(size)
    for (let i = 0; i < size; i++) {
      re[i] = (mono[start + i] as number) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))
    }
    fft(re, im)
    const bandPower = (hz: number) => {
      const center = Math.round(hz / binHz)
      let power = 0
      for (let k = center - 2; k <= center + 2; k++) {
        power += (re[k] as number) ** 2 + (im[k] as number) ** 2
      }
      return power
    }
    ratiosDb.push(10 * Math.log10((bandPower(2 * f0) + 1e-20) / (bandPower(f0) + 1e-20)))
  }
  const mean = ratiosDb.reduce((sum, value) => sum + value, 0) / ratiosDb.length
  return Math.sqrt(ratiosDb.reduce((sum, value) => sum + (value - mean) ** 2, 0) / ratiosDb.length)
}

const metric = (value: number | null): number => {
  expect(value).not.toBeNull()
  return value as number
}

describe('the additive engine through the EngineRack (real SuperCollider)', () => {
  it('installs every engine SynthDef and plays additive with the knobs set while SC was off', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
    const { activeEngine, params, unavailable } = rack.snapshot()
    expect(activeEngine).toBe('additive')
    expect(params.additive).toMatchObject(STEADY)
    expect(unavailable.additive).toBeUndefined()
  })

  it('tilt 2.5 vs 0.5: the spectral centroid rises ≥ 2×', async () => {
    rack.setParams({ tilt: 2.5 })
    const [dark, bright] = await holding('tilt', async () => {
      const steep = await take('additive-tilt-2.5')
      rack.setParams({ tilt: 0.5 }) // retunes the sounding voice through its group
      return [steep, await take('additive-tilt-0.5')]
    })
    rack.setParams({ tilt: STEADY.tilt })
    expect(metric(dark.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
    expect(metric(bright.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
    expect(
      metric(bright.spectrum.centroidHz) / metric(dark.spectrum.centroidHz),
    ).toBeGreaterThanOrEqual(2)
  })

  it('evenLevel 0 empties the even harmonics: evenOddRatio < 0.05, where evenLevel 1 reads > 0.2', async () => {
    const [full, hollow] = await holding('even', async () => {
      const all = await take('additive-even-1')
      rack.setParams({ evenLevel: 0 })
      return [all, await take('additive-even-0')]
    })
    rack.setParams({ evenLevel: STEADY.evenLevel })
    expect(metric(full.spectrum.evenOddRatio)).toBeGreaterThan(0.2)
    expect(metric(hollow.spectrum.evenOddRatio)).toBeLessThan(0.05)
    expect(metric(hollow.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
  })

  it('the mod wheel flattens the tilt (tilt × (1 − mod)): at tilt 2.5, full mod lifts the centroid ≥ 2×', async () => {
    rack.setParams({ tilt: 2.5 })
    const [still, modulated] = await holding('mod', async () => {
      const unmodded = await take('additive-mod-0')
      rack.mod(1)
      try {
        return [unmodded, await take('additive-mod-1')]
      } finally {
        rack.mod(0)
      }
    })
    rack.setParams({ tilt: STEADY.tilt })
    expect(rack.snapshot().params.additive?.tilt).toBe(STEADY.tilt) // the wheel never moves the knob
    expect(
      metric(modulated.spectrum.centroidHz) / metric(still.spectrum.centroidHz),
    ).toBeGreaterThanOrEqual(2)
  })

  it('partials 1 is a sine on the note; 32 equal partials reach the 32nd harmonic at the same level', async () => {
    rack.setParams({ partials: 1, tilt: 0 })
    const [sine, full] = await holding('partials', async () => {
      const one = await take('additive-partials-1')
      rack.setParams({ partials: 32 })
      return [one, await take('additive-partials-32')]
    })
    rack.setParams({ partials: STEADY.partials, tilt: STEADY.tilt })
    const f0 = midiToFreq(A3)
    expect(Math.abs(metric(sine.spectrum.centroidHz) - f0) / f0).toBeLessThanOrEqual(0.03)
    // 32 equal partials center on 16.5 × f0; 16 would center on 8.5 × f0.
    expect(metric(full.spectrum.centroidHz)).toBeGreaterThanOrEqual(12 * f0)
    // The sum is divided by Σa_k: 32 partials peak no higher than the one sine
    // (velocity 64 → amp ≈ 0.15, × 0.71 centre pan). Unnormalized, they would hit the limiter.
    expect(full.analysis.peak).toBeLessThan(0.2)
    expect(sine.analysis.peak).toBeLessThan(0.2)
  })

  it('stretch 0.02 pulls the partials off the harmonic series: harmonicity < 0.5, from ≥ 0.9 at 0', async () => {
    rack.setParams({ tilt: 0 })
    const [series, stretched] = await holding('stretch', async () => {
      const harmonic = await take('additive-stretch-0')
      rack.setParams({ stretch: 0.02 })
      return [harmonic, await take('additive-stretch-0.02')]
    })
    rack.setParams({ tilt: STEADY.tilt, stretch: STEADY.stretch })
    expect(metric(series.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.9)
    expect(metric(stretched.spectrum.harmonicity)).toBeLessThan(0.5)
  })

  it('shimmer makes each partial flutter: the 2nd harmonic wanders ≥ 0.3 dB against the 1st, < 0.1 dB at shimmer 0', async () => {
    const [still, shimmering] = await holding('shimmer', async () => {
      const fixed = await take('additive-shimmer-0')
      rack.setParams({ shimmer: 1 })
      return [fixed, await take('additive-shimmer-1')]
    })
    rack.setParams({ shimmer: STEADY.shimmer })
    const f0 = midiToFreq(A3)
    expect(harmonicBalanceWanderDb(still, f0)).toBeLessThan(0.1)
    // Each partial's own LFNoise1 (1.3–6 Hz); modelled over 200 random seeds the
    // wander never fell below 0.56 dB (median 4.5 dB).
    expect(harmonicBalanceWanderDb(shimmering, f0)).toBeGreaterThanOrEqual(0.3)
  })

  it('a high note never aliases: partials above 0.45 × the sample rate are gated, so C7 stays harmonic', async () => {
    // 32 equal partials of 2093 Hz: from the 12th up they would fold back between the harmonics.
    rack.setParams({ partials: 32, tilt: 0 })
    const high = await holding('alias', () => take('additive-c7', C7), C7)
    rack.setParams({ partials: STEADY.partials, tilt: STEADY.tilt })
    expect(metric(high.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.9)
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
