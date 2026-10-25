import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData } from '../audio/analyze.js'
import { fft } from '../audio/fft.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { ScSession } from '../session.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * Chord mode and scale lock on real SuperCollider (SC_INTEGRATION=1, #52): one
 * key, D4, pressed live in C major with the triad shape must sound exactly D,
 * F and A — read off the recording's spectrum, not the voice list. The FM
 * engine with no modulation is a sine, so each chord note is one partial and
 * the spectrum's three peaks are the three notes. Sound: three sine voices at
 * velocity 30 (amp ≈ 0.07 each) at −12 dB, about 1 s.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()

const D4 = 62
const F4 = 65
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
  dir = await mkdtemp(join(tmpdir(), 'usyn-chord-'))
  rack.select('fm')
  rack.setParams(SINE)
  rack.setScaleChordSettings({ scale: { root: 0, name: 'major' }, chord: { shape: 'triad' } })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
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

describe('chord mode on real SC (#52)', () => {
  it('one finger on D in C major with the triad shape sounds D, F and A — and nothing else', async () => {
    expect(rack.noteOn(D4, 30, 'midi')).not.toBeNull()
    const held = await voicesUntil(
      (voices) => voices.filter((v) => v.state === 'held').length === 3,
    )
    expect(held.map((v) => v.note)).toEqual([D4, F4, A4])
    try {
      const { path } = await session.record({ seconds: 1, name: 'chord-d-triad' })
      const buf = await readFile(path)
      const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
      const analysis = analyzeWavData(wav)
      expect(analysis.silent).toBe(false)
      expect(analysis.clipped).toBe(false)

      const power = pooledPower(wav)
      const binHz = wav.sampleRate / FFT_SIZE
      const expected = [D4, F4, A4].map(midiToFreq)
      const found = peaks(power, wav.sampleRate, 3).sort((a, b) => a - b)
      expect(found).toHaveLength(3)
      found.forEach((hz, i) => {
        expect(Math.abs(hz - (expected[i] as number))).toBeLessThanOrEqual(binHz)
      })
      // Partial-free: the three fundamentals hold nearly all the power — no
      // F# (a chromatic major triad's third), no E, no harmonics.
      expect(shareNear(power, wav.sampleRate, expected, 4 * binHz)).toBeGreaterThan(0.99)
      expect(
        shareNear(power, wav.sampleRate, [midiToFreq(66), midiToFreq(64)], 2 * binHz),
      ).toBeLessThan(0.001)
    } finally {
      rack.noteOff(D4, 'midi')
      await voicesUntil((voices) => voices.length === 0)
    }
  })
})
