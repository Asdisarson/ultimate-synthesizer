import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { analyzeWavData, type WavAnalysis } from '../audio/analyze.js'
import type { SpectralSummary } from '../audio/spectrum.js'
import { decodeWav, sineWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The granular engine through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1), one boot for the file. Its signature: grains are heard
 * as grains — a sparse cloud is mostly gaps and strongly gated, a dense one
 * continuous — while every grain still plays the sample at the note's pitch.
 * Sound: one voice at a time, velocity 64 (amp ≈ 0.15), about 15 s in all.
 *
 * The order matters: the density A/B runs on SuperCollider's bundled
 * a11wlk01.wav (the default sample) before the pitch test loads a fixture;
 * `loadSample` with `path: null` would put the default back, but these cases
 * rely on the order instead.
 */

let dir: string
let session: ScSession
const rack = new EngineRack({ installers: [] })
/** A second scsynth client: answers /sync without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

const MIDDLE_C = 60
const A3 = 57
/** The pitch fixture's rate: no server here runs at it, so BufRateScale is proven. */
const FIXTURE_RATE = 32_000

/**
 * One fixed grain stream: no spray, scan, jitter or spread, the mod wheel at
 * rest, a short attack (so the take hears the grains, not the envelope), and
 * the root on the note so the grains play at the sample's own pitch.
 */
const STEADY = {
  root: MIDDLE_C,
  position: 0,
  density: 20,
  size: 0.1,
  scan: 0,
  spray: 0,
  pitchJitter: 0,
  spread: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-granular-it-'))
  // Knobs work while SC is off: engine and patch are chosen before there is any session.
  rack.select('granular')
  rack.setParams(STEADY)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  // Granular gets its sample like the sampler: once its def is installed, every boot.
  await vi.waitFor(() => expect(rack.snapshot().unavailable.granular).toBeUndefined(), {
    timeout: 20_000,
    interval: 50,
  })
})

afterAll(async () => {
  rack.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean, timeoutMs = 5000) {
  return vi.waitFor(
    () => {
      const { voices } = rack.snapshot()
      if (!done(voices)) throw new Error(`voices never settled: ${JSON.stringify(voices)}`)
      return voices
    },
    { timeout: timeoutMs, interval: 20 },
  )
}

interface Take {
  readonly analysis: WavAnalysis
  readonly spectrum: SpectralSummary
  readonly wav: WavData
}

/**
 * Hold `note` at velocity 64 with `params` (and the mod wheel at `mod`),
 * record one second of the master, release it and wait for its /n_end — so a
 * voice that never frees itself fails the test.
 */
async function hear(
  name: string,
  note: number,
  params: Record<string, number> = {},
  mod = 0,
): Promise<Take> {
  rack.setParams({ ...STEADY, ...params })
  rack.mod(mod)
  const source = `hear:${name}`
  expect(rack.noteOn(note, 64, source)).not.toBeNull()
  try {
    await probe.sync() // the /s_new and /n_sets reached scsynth before the recorder starts (via sclang)
    const { path } = await session.record({ seconds: 1, name })
    const buf = await readFile(path)
    const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    const analysis = analyzeWavData(wav)
    expect(analysis.spectrum, `${name}: silent`).toBeDefined()
    return { analysis, spectrum: analysis.spectrum as SpectralSummary, wav }
  } finally {
    rack.noteOff(note, source)
    rack.mod(0)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  }
}

function within(actual: number | null, expected: number, tolerance: number): void {
  expect(actual).not.toBeNull()
  expect(Math.abs((actual as number) / expected - 1)).toBeLessThanOrEqual(tolerance)
}

/**
 * Where the loudest `seconds`-long window of a sound file starts, 0–1 of its
 * length (GrainBuf's `pos` is a grain's START): a grain placed there is the
 * sample at its loudest, so a gap in the take is a gap between grains, not a
 * quiet stretch of the recording.
 */
function loudestWindow(wav: WavData, seconds: number): number {
  const { samples, channels, frames, sampleRate } = wav
  const width = Math.round(seconds * sampleRate)
  const energy = new Float64Array(frames + 1)
  for (let i = 0; i < frames; i++) {
    const value = samples[i * channels] as number // channel 0, as the bank loads it
    energy[i + 1] = (energy[i] as number) + value * value
  }
  let best = 0
  let bestEnergy = -1
  for (let start = 0; start + width <= frames; start += 32) {
    const sum = (energy[start + width] as number) - (energy[start] as number)
    if (sum > bestEnergy) {
      bestEnergy = sum
      best = start
    }
  }
  return best / frames
}

describe('granular engine (real SC)', () => {
  it('plays SuperCollider’s bundled a11wlk01.wav by default', () => {
    expect(rack.snapshot().samples.granular).toMatchObject({
      name: 'a11wlk01.wav',
      isDefault: true,
      frames: 188_893,
      channels: 1,
    })
  })

  it('density 3 is mostly gaps and gated, density 80 a continuous cloud', async () => {
    const file = await readFile(join(session.resourceDir as string, 'sounds', 'a11wlk01.wav'))
    const sample = decodeWav(new Uint8Array(file.buffer, file.byteOffset, file.byteLength))
    const position = loudestWindow(sample, STEADY.size)
    expect(position).toBeGreaterThan(0)
    expect(position).toBeLessThan(1)

    const sparse = await hear('density-3', MIDDLE_C, { position, density: 3 })
    const dense = await hear('density-80', MIDDLE_C, { position, density: 80 })

    expect(sparse.spectrum.silentFrameFraction).toBeGreaterThanOrEqual(0.5)
    expect(dense.spectrum.silentFrameFraction).toBeLessThanOrEqual(0.15)
    expect(sparse.spectrum.envModDepth as number).toBeGreaterThan(
      dense.spectrum.envModDepth as number,
    )
    expect(sparse.analysis.clipped).toBe(false)
    expect(dense.analysis.clipped).toBe(false)
  })

  it('no NaN, infinity or blow-up at the extremes of every param', async () => {
    const extremes: [string, number, Record<string, number>, number][] = [
      // A dense cloud of long grains, scanning forward, sprayed over the whole file by the
      // mod wheel, jittered ±12 st, five octaves above the lowest root.
      [
        'dense-high',
        96,
        { root: 24, density: 200, size: 0.5, scan: 1, spray: 1, pitchJitter: 12, spread: 1 },
        1,
      ],
      // The same, scanning backward, six octaves below the highest root.
      [
        'dense-low',
        24,
        { root: 96, density: 200, size: 0.5, scan: -1, spray: 1, pitchJitter: 12, spread: 1 },
        1,
      ],
      ['dense-short', MIDDLE_C, { density: 200, size: 0.01, spray: 1, pitchJitter: 12 }, 0],
      ['sparse-short', MIDDLE_C, { density: 1, size: 0.01 }, 0],
    ]
    for (const [name, note, params, mod] of extremes) {
      rack.setParams({ ...STEADY, ...params })
      rack.mod(mod)
      const source = `extreme:${name}`
      expect(rack.noteOn(note, 64, source)).not.toBeNull()
      let wav: WavData
      try {
        await probe.sync()
        const { path } = await session.record({ seconds: 1, name })
        const buf = await readFile(path)
        wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
      } finally {
        rack.noteOff(note, source)
        rack.mod(0)
        await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
      }
      // The recorder writes 32-bit float: a NaN or ±inf in the voice would reach the file.
      const bad = wav.samples.findIndex((value) => !Number.isFinite(value))
      expect(bad, `${name}: non-finite sample at ${bad}`).toBe(-1)
      const analysis = analyzeWavData(wav)
      expect(analysis.clipped, name).toBe(false)
      // The sparse one may land between its one grain a second; the others must sound.
      if (name !== 'sparse-short') expect(analysis.silent, name).toBe(false)
    }
  })

  it('a 220 Hz sample: grains play 220 Hz at the root and 440 Hz an octave up (±3 %)', async () => {
    const path = join(dir, 'tone-220.wav')
    await writeFile(path, sineWav({ freq: 220, seconds: 3, sampleRate: FIXTURE_RATE }))
    const { sample } = await rack.execute({ op: 'loadSample', engine: 'granular', path })
    expect(sample).toMatchObject({ name: 'tone-220.wav', sampleRate: FIXTURE_RATE })

    // Grains from one position, 55 a second: the spacing is a whole number of periods
    // at both pitches (4 and 8), so overlapping grains add in phase instead of
    // partly cancelling, and density × size = 4 Hann grains overlap to a flat sum.
    const stream = { root: A3, position: 0.3, density: 55, size: 4 / 55 }
    const atRoot = await hear('root', A3, stream)
    within(atRoot.analysis.f0Hz, 220, 0.03)
    const octaveUp = await hear('root-plus-12', A3 + 12, stream)
    within(octaveUp.analysis.f0Hz, 440, 0.03)
    // And a dense cloud stays continuous on a steady tone.
    expect(atRoot.spectrum.silentFrameFraction).toBeLessThanOrEqual(0.05)
  })
  it.each([
    ['A3', 57, 220],
    ['C4', 60, 261.63],
    ['E4', 64, 329.63],
  ])(
    'Lock (#198): on %s the grains start at the note’s own frequency, a comb in tune; off, they do not',
    async (name, note, hz) => {
      // Short grains from one spot: every grain the same, so the stream's period is the grains' rate.
      const spot = { position: 0.3, size: 0.02 }
      const locked = await hear(`lock-${name}`, note, { ...spot, lock: 1, lockRatio: 1 })
      const free = await hear(`free-${name}`, note, { ...spot, lock: 0 })
      const at = (take: Take) =>
        analyzeWavData(take.wav, { f0Hz: hz }).spectrum?.harmonicity as number
      // Locked, the power sits on the note's harmonics; free (20 grains a second), it does not.
      expect(at(locked)).toBeGreaterThan(0.9)
      expect(at(free)).toBeLessThan(at(locked) - 0.2)
      within(locked.analysis.f0Hz, hz, 0.03)
    },
  )
})
