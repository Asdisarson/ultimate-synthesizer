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
 * The FM engine played through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1), one boot for the file. Its signature: phase modulation at
 * a whole-number ratio keeps every sideband on a harmonic of the note, while
 * the index widens the spectrum — and no setting leaves a DC offset on the
 * output or drives the feedback modulator into Nyquist hash. Sound: one voice
 * at a time at velocity 64 (amp ≈ 0.15), A3 except one A1, about 22 s in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: answers /sync without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

/** A3: above the ~150 Hz floor where the analyzer's harmonicity is reliable (#8). */
const A3 = 57
/** A1, 55 Hz: at ratio 0.25 a 13.75 Hz modulator — the slower it is, the less margin SinOscFB has. */
const A1 = 33

/** A steady patch: ratio 1, no feedback, a constant index (no index envelope), full sustain. */
const STEADY = {
  ratio: 1,
  feedback: 0,
  index: 2,
  indexEnv: 0,
  modDecay: 0.8,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-fm-'))
  // Knobs work while SC is off: engine and patch are chosen before there is any session.
  rack.select('fm')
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
  /**
   * Channel 0's mean over its peak: the DC share of the output. The analyzer's
   * spectrum drops the DC bin, so this is the only metric that sees an offset.
   */
  readonly dcRatio: number
}

/** One second of the master output, analyzed against the note's known f0. */
async function take(name: string, note = A3): Promise<Take> {
  // scsynth handles commands in arrival order, so a probe round trip proves the
  // rack's /n_set is in place before the recorder (via sclang) starts.
  await probe.sync()
  const { path } = await session.record({ seconds: 1, name })
  const buf = await readFile(path)
  const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  // record() analyzes without an f0, which leaves harmonicity and evenOddRatio null.
  const analysis = analyzeWavData(wav, { f0Hz: midiToFreq(note) })
  expect(analysis.silent).toBe(false)
  expect(analysis.clipped).toBe(false)
  expect(analysis.spectrum).toBeDefined()
  return {
    analysis,
    spectrum: analysis.spectrum as SpectralSummary,
    wav,
    dcRatio: channelZeroDcRatio(wav),
  }
}

/**
 * Channel 0's share of its power at or above `hz`, over half-overlapping
 * 4096-point Hann frames. SinOscFB's hunting puts its power at 20–24 kHz.
 */
function highBandShare({ wav }: Take, hz: number): number {
  const size = 4096
  const firstBin = Math.ceil(hz / (wav.sampleRate / size))
  let high = 0
  let total = 0
  for (let start = 0; start + size <= wav.frames; start += size / 2) {
    const re = new Float64Array(size)
    const im = new Float64Array(size)
    for (let i = 0; i < size; i++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size)
      re[i] = (wav.samples[(start + i) * wav.channels] as number) * hann
    }
    fft(re, im)
    for (let k = 1; k <= size / 2; k++) {
      const power = (re[k] as number) ** 2 + (im[k] as number) ** 2
      total += power
      if (k >= firstBin) high += power
    }
  }
  return total > 0 ? high / total : 0
}

/** Channel 0's mean / peak; the samples are interleaved, so it strides by the channel count. */
function channelZeroDcRatio({ samples, channels, frames }: WavData): number {
  let sum = 0
  let peak = 0
  for (let frame = 0; frame < frames; frame++) {
    const sample = samples[frame * channels] as number
    sum += sample
    peak = Math.max(peak, Math.abs(sample))
  }
  return peak > 0 ? sum / frames / peak : 0
}

/** Let `ms` pass: long enough here to clear the rack's 16 ms knob window (param-coalescer.ts). */
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const metric = (value: number | null): number => {
  expect(value).not.toBeNull()
  return value as number
}

describe('the FM engine through the EngineRack (real SuperCollider)', () => {
  it('installs every engine SynthDef and plays FM with the knobs set while SC was off', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
    const { activeEngine, params, unavailable } = rack.snapshot()
    expect(activeEngine).toBe('fm')
    expect(params.fm).toMatchObject(STEADY)
    expect(unavailable.fm).toBeUndefined()
  })

  it('index 0.1 vs 6 at ratio 1: the spread widens ≥ 2× and both stay harmonic (≥ 0.8)', async () => {
    rack.setParams({ index: 0.1 })
    const [near, wide] = await holding('index', async () => {
      const sine = await take('fm-index-0.1')
      rack.setParams({ index: 6 }) // retunes the sounding voice through its group
      return [sine, await take('fm-index-6')]
    })
    rack.setParams({ index: STEADY.index })
    expect(metric(near.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
    expect(metric(wide.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
    expect(metric(wide.spectrum.spreadHz) / metric(near.spectrum.spreadHz)).toBeGreaterThanOrEqual(
      2,
    )
  })

  it('the mod wheel adds 8 to the index: at index 0.1, full mod widens the spread ≥ 2×', async () => {
    rack.setParams({ index: 0.1 })
    const [still, modulated] = await holding('mod', async () => {
      const unmodded = await take('fm-mod-0')
      rack.mod(1)
      try {
        return [unmodded, await take('fm-mod-1')]
      } finally {
        rack.mod(0)
      }
    })
    rack.setParams({ index: STEADY.index })
    expect(rack.snapshot().params.fm?.index).toBe(STEADY.index) // the wheel never moves the knob
    expect(metric(modulated.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
    expect(
      metric(modulated.spectrum.spreadHz) / metric(still.spectrum.spreadHz),
    ).toBeGreaterThanOrEqual(2)
  })

  it('ratio 2 lands every sideband on an odd harmonic: evenOddRatio < 0.05, where ratio 1 reads > 0.5', async () => {
    const [one, two] = await holding('ratio', async () => {
      const unison = await take('fm-ratio-1')
      rack.setParams({ ratio: 2 })
      return [unison, await take('fm-ratio-2')]
    })
    rack.setParams({ ratio: STEADY.ratio })
    expect(metric(one.spectrum.evenOddRatio)).toBeGreaterThan(0.5)
    expect(metric(two.spectrum.evenOddRatio)).toBeLessThan(0.05)
    expect(metric(two.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.8)
  })

  it('feedback bends the modulator from a sine toward a saw: at index 2, full feedback widens the spread ≥ 2×', async () => {
    const [plain, fed] = await holding('feedback', async () => {
      const sine = await take('fm-feedback-0')
      rack.setParams({ feedback: 1 })
      return [sine, await take('fm-feedback-1')]
    })
    rack.setParams({ feedback: STEADY.feedback })
    expect(metric(fed.spectrum.spreadHz) / metric(plain.spectrum.spreadHz)).toBeGreaterThanOrEqual(
      2,
    )
  })

  // SinOscFB feeds its last sample straight back into its phase. Past 1 rad
  // that loop period-doubles into a tone at the sample rate's Nyquist — hash,
  // not the saw the knob promises — and the wider the excursion, the more power
  // goes there. A fresh note per case: the voice never sees a knob move.
  it('full feedback stays out of SinOscFB’s hunting at A3 (ratio 1, index 2): < 1% of channel 0’s power at ≥ 12 kHz, harmonicity ≥ 0.9', async () => {
    rack.setParams({ feedback: 1 })
    const fed = await holding('feedback-max-a3', () => take('fm-feedback-max-a3'))
    rack.setParams({ feedback: STEADY.feedback })
    expect(highBandShare(fed, 12_000)).toBeLessThan(0.01)
    expect(metric(fed.spectrum.harmonicity)).toBeGreaterThanOrEqual(0.9)
  })

  it('full feedback stays out of SinOscFB’s hunting on the slowest modulator, A1 at ratio 0.25 (index 2): < 1% of channel 0’s power at ≥ 12 kHz', async () => {
    // 13.75 Hz: the one-sample loop is least damped on a slow modulator. No
    // harmonicity check: it is unreliable below ~150 Hz (#8).
    rack.setParams({ ratio: 0.25, feedback: 1 })
    const fed = await holding('feedback-max-a1', () => take('fm-feedback-max-a1', A1), A1)
    rack.setParams({ ratio: STEADY.ratio, feedback: STEADY.feedback })
    expect(highBandShare(fed, 12_000)).toBeLessThan(0.01)
  })

  it('the index envelope decays the brightness without ending the note', async () => {
    // indexEnv 1: the whole index rides a 50 ms decay, long gone by the first take.
    rack.setParams({ index: 6, indexEnv: 1, modDecay: 0.05 })
    const [decayed, held] = await holding('index-env', async () => {
      const afterDecay = await take('fm-index-env-decayed')
      rack.setParams({ indexEnv: 0 }) // the same voice, its full index back
      return [afterDecay, await take('fm-index-env-off')]
    })
    rack.setParams({ index: STEADY.index, indexEnv: STEADY.indexEnv, modDecay: STEADY.modDecay })
    // take() already proved the decayed voice still sounds: the index envelope frees nothing.
    expect(
      metric(held.spectrum.spreadHz) / metric(decayed.spectrum.spreadHz),
    ).toBeGreaterThanOrEqual(2)
  })

  it('the index envelope starts every note bright and fades it over modDecay', async () => {
    // A fresh note per take: the index envelope has no gate, so an /n_set never
    // retriggers it, and modDecay must reach the voice in its /s_new.
    rack.setParams({ index: 6, indexEnv: 1, modDecay: 10 })
    const slow = await holding('index-env-slow', () => take('fm-index-env-slow'))
    rack.setParams({ modDecay: 0.05 })
    const fast = await holding('index-env-fast', () => take('fm-index-env-fast'))
    rack.setParams({ indexEnv: 0 })
    const full = await holding('index-env-full', () => take('fm-index-env-full'))
    rack.setParams({ index: STEADY.index, indexEnv: STEADY.indexEnv, modDecay: STEADY.modDecay })
    const spread = ({ spectrum }: Take) => metric(spectrum.spreadHz)
    // An envelope stuck at 0 (never bright) or at 1 (never fading) reads the same
    // both ways. SC 3.14.1: 362 vs 6.8 Hz.
    expect(spread(slow) / spread(fast)).toBeGreaterThanOrEqual(2)
    // Bright from the start: a second into a 10 s fade the index is still most of
    // the knob's (0.90 of the full index's spread). An envelope that rises over
    // modDecay instead — Env.perc's arguments swapped — reads 0.34, yet still
    // passes the check above (3.1×).
    expect(spread(slow) / spread(full)).toBeGreaterThanOrEqual(0.5)
  })

  it('full feedback puts no DC on the output: channel 0 mean < 1% of its peak', async () => {
    // A saw-like modulator breaks the odd symmetry that keeps sine-on-sine PM at
    // zero mean: without the voice's DC blocker this reads 2.9% (defs/fm.ts).
    // Index 2 is near that offset's peak: offline, index 3 gives ≈ 1.2%.
    rack.setParams({ feedback: 1 })
    const fed = await holding('feedback-dc', () => take('fm-feedback-dc'))
    rack.setParams({ feedback: STEADY.feedback })
    expect(Math.abs(fed.dcRatio)).toBeLessThan(0.01)
  })

  // Back at ratio 1 after a detour, the modulator sits at some phase φ from the
  // carrier, and the n = −1 sideband lands on 0 Hz at J1(index)·sin φ. φ turns at
  // 0.37 × 220 Hz ≈ 81 Hz through the detour, so three lengths keep a lucky φ ≈ 0
  // from passing a voice that does not block DC (without it: 56%, 26%, 57%).
  it.each([137, 263, 411])(
    'a %i ms ratio detour on a held note leaves no DC: back at ratio 1, channel 0 mean < 1% of its peak',
    async (detourMs) => {
      const back = await holding(`ratio-detour-${detourMs}`, async () => {
        rack.setParams({ ratio: 1.37 })
        await probe.sync()
        await pause(detourMs)
        rack.setParams({ ratio: STEADY.ratio })
        await pause(100)
        return take(`fm-ratio-detour-${detourMs}`)
      })
      expect(Math.abs(back.dcRatio)).toBeLessThan(0.01)
    },
  )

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
