import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData } from '../audio/analyze.js'
import { fft } from '../audio/fft.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { ScSession } from '../session.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The scale-stepped wheel on real SuperCollider (SC_INTEGRATION=1, #170): a C
 * major triad (C4 E4 G4) bent up one step must land on the next in-key triad,
 * D4 F4 A4 — each voice its own interval (2, 1 and 2 semitones), read off the
 * recording's spectrum. The smooth wheel (FM's bendRange is 2) would give C#4
 * F4 G#4, which the switch off must still give. Two steps down lands on A3 C4
 * E4. A key pressed while the wheel is up starts at its stepped pitch: G4 to
 * A4, where the smooth wheel's G#4 differs. The FM engine with no modulation
 * is a sine, so each voice is one partial (as chord.integration).
 * Sound: up to three sine voices at velocity 30 at −12 dB, about 4 s.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()

const A3 = 57
const C4 = 60
const CS4 = 61
const D4 = 62
const E4 = 64
const F4 = 65
const G4 = 67
const GS4 = 68
const A4 = 69

/** FM with index 0 and no feedback: a pure sine carrier, flat sustain. */
const SINE = {
  ratio: 1,
  feedback: 0,
  index: 0,
  indexEnv: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: -12,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-wheel-steps-'))
  rack.select('fm')
  rack.setParams(SINE)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
})

afterEach(() => {
  rack.bend(0)
})

afterAll(async () => {
  rack.dispose()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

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

const FFT_SIZE = 16384

/** Channel 0's power spectrum, pooled over half-overlapping Hann frames; bin k is k·sr/FFT_SIZE Hz. */
function pooledPower({ samples, channels, frames }: WavData): Float64Array {
  const power = new Float64Array(FFT_SIZE / 2 + 1)
  for (let start = 0; start + FFT_SIZE <= frames; start += FFT_SIZE / 2) {
    const re = new Float64Array(FFT_SIZE)
    const im = new Float64Array(FFT_SIZE)
    for (let i = 0; i < FFT_SIZE; i++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE)
      re[i] = (samples[(start + i) * channels] as number) * hann
    }
    fft(re, im)
    for (let k = 0; k < power.length; k++) {
      power[k] = (power[k] as number) + (re[k] as number) ** 2 + (im[k] as number) ** 2
    }
  }
  return power
}

/** The `count` strongest local maxima above DC, as Hz, strongest first. */
function peaks(power: Float64Array, sampleRate: number, count: number): number[] {
  const maxima: { hz: number; power: number }[] = []
  for (let k = 2; k < power.length - 1; k++) {
    const p = power[k] as number
    if (p > (power[k - 1] as number) && p >= (power[k + 1] as number)) {
      maxima.push({ hz: (k * sampleRate) / FFT_SIZE, power: p })
    }
  }
  return maxima
    .sort((a, b) => b.power - a.power)
    .slice(0, count)
    .map((peak) => peak.hz)
}

/** Share of the power within ±`halfWidthHz` of any of `freqs`. */
function shareNear(
  power: Float64Array,
  sampleRate: number,
  freqs: readonly number[],
  halfWidthHz: number,
): number {
  let near = 0
  let total = 0
  for (let k = 1; k < power.length; k++) {
    const hz = (k * sampleRate) / FFT_SIZE
    const p = power[k] as number
    total += p
    if (freqs.some((f) => Math.abs(hz - f) <= halfWidthHz)) near += p
  }
  return total > 0 ? near / total : 0
}

/** Record 1 s and check its strongest `notes.length` partials are exactly `notes`, and nothing else is. */
async function expectPitches(name: string, notes: readonly number[], absent: readonly number[]) {
  const { path } = await session.record({ seconds: 1, name })
  const buf = await readFile(path)
  const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  const analysis = analyzeWavData(wav)
  expect(analysis.silent).toBe(false)
  expect(analysis.clipped).toBe(false)
  const power = pooledPower(wav)
  const binHz = wav.sampleRate / FFT_SIZE
  const expected = notes.map(midiToFreq)
  const found = peaks(power, wav.sampleRate, notes.length).sort((a, b) => a - b)
  expect(found).toHaveLength(notes.length)
  found.forEach((hz, i) => {
    expect(Math.abs(hz - (expected[i] as number))).toBeLessThanOrEqual(binHz)
  })
  expect(shareNear(power, wav.sampleRate, expected, 4 * binHz)).toBeGreaterThan(0.99)
  expect(shareNear(power, wav.sampleRate, absent.map(midiToFreq), 2 * binHz)).toBeLessThan(0.001)
}

describe('the scale-stepped wheel on real SC (#170)', () => {
  it('a C major triad bent up one step sounds D, F and A: each voice to its own next degree', async () => {
    rack.setPerformance({
      scale: { root: 0, name: 'major' },
      stepWheel: true,
      chord: { shape: 'triad' },
    })
    expect(rack.noteOn(C4, 30, 'midi')).not.toBeNull()
    const held = await voicesUntil(
      (voices) => voices.filter((v) => v.state === 'held').length === 3,
    )
    expect(held.map((v) => v.note)).toEqual([C4, E4, G4])
    try {
      rack.bend(0.5)
      // A smooth 0.5 is one semitone: C#4 and G#4 would sound; C, E and G are gone.
      await expectPitches('wheel-steps-triad', [D4, F4, A4], [CS4, GS4, C4, E4, G4])
    } finally {
      rack.noteOff(C4, 'midi')
      await voicesUntil((voices) => voices.length === 0)
    }
  })

  it('two steps down: the triad lands on A, C and E, not the smooth −1.6 semitones', async () => {
    rack.setPerformance({
      scale: { root: 0, name: 'major' },
      stepWheel: true,
      chord: { shape: 'triad' },
    })
    expect(rack.noteOn(C4, 30, 'midi')).not.toBeNull()
    await voicesUntil((voices) => voices.filter((v) => v.state === 'held').length === 3)
    try {
      rack.bend(-0.8)
      await expectPitches('wheel-steps-down', [A3, C4, E4], [58.4, 62.4, 65.4, G4])
    } finally {
      rack.noteOff(C4, 'midi')
      await voicesUntil((voices) => voices.length === 0)
    }
  })

  it('with the switch off the wheel is smooth, as before: the triad bends one semitone', async () => {
    rack.setPerformance({
      scale: { root: 0, name: 'major' },
      stepWheel: false,
      chord: { shape: 'triad' },
    })
    expect(rack.noteOn(C4, 30, 'midi')).not.toBeNull()
    await voicesUntil((voices) => voices.filter((v) => v.state === 'held').length === 3)
    try {
      rack.bend(0.5)
      await expectPitches('wheel-smooth-triad', [CS4, F4, GS4], [C4, D4, E4, G4, A4])
    } finally {
      rack.noteOff(C4, 'midi')
      await voicesUntil((voices) => voices.length === 0)
    }
  })

  it('a key pressed while the wheel is up starts at its stepped pitch', async () => {
    rack.setPerformance({
      scale: { root: 0, name: 'major' },
      stepWheel: true,
      chord: { shape: 'none' },
    })
    rack.bend(0.5)
    expect(rack.noteOn(G4, 30, 'midi')).not.toBeNull()
    await voicesUntil((voices) => voices.filter((v) => v.state === 'held').length === 1)
    try {
      // G4 to A4 is a whole tone: the smooth wheel's G#4 would tell them apart.
      await expectPitches('wheel-steps-mid-bend', [A4], [G4, GS4])
    } finally {
      rack.noteOff(G4, 'midi')
      await voicesUntil((voices) => voices.length === 0)
    }
  })
})
