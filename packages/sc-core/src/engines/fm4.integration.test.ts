import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fft } from '../audio/fft.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { FM4_ALGORITHMS, FM4_DEFS, fm4Cycle } from './defs/fm4.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The four-operator FM engine (#196) on real SuperCollider (SC_INTEGRATION=1),
 * one boot for the file. Each algorithm's recording has the harmonics its own
 * routing gives and no other's (against `fm4Cycle`, the routing worked out in
 * TypeScript); a change of algorithm leaves a held note as it was, with no
 * click, and takes the next note; full feedback stays a tone. Sound: one voice
 * at velocity 64, about 12 s in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer

const A3 = 57
const A1 = 33
const GROUP = engineGroupId('fm4')
/** Whole-number ratios (every partial on a harmonic of the note) and modest indexes. */
const RATIOS = [1, 2, 3, 5]
const LEVELS = [1, 0.15, 0.2, 0.12]
const HARMONICS = 24
/**
 * Every operator's own envelope a third of a second into its 30 s decay (the
 * middle of the take): Env.perc's curve of −4 has let go of about 5 % by then,
 * and a modulator's index with it.
 */
const ENVELOPE_AT_TAKE = 1 - (1 - Math.exp((-4 * 0.4) / 30)) / (1 - Math.exp(-4))
const STEADY = {
  algorithm: 0,
  feedback: 0,
  ...Object.fromEntries(RATIOS.map((ratio, i) => [`ratio${i + 1}`, ratio])),
  ...Object.fromEntries(LEVELS.map((level, i) => [`level${i + 1}`, level])),
  ...Object.fromEntries([1, 2, 3, 4].map((n) => [`attack${n}`, 0.001])),
  ...Object.fromEntries([1, 2, 3, 4].map((n) => [`decay${n}`, 30])),
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-fm4-'))
  rack.select('fm4')
  rack.setParams(STEADY)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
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

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!done(rack.snapshot().voices)) return
      clearTimeout(timer)
      rack.off('voices', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('voices', check)
      reject(new Error(`voices never settled: ${JSON.stringify(rack.snapshot().voices)}`))
    }, 5000)
    rack.on('voices', check)
    check()
  })
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const held = (voices: readonly RackVoice[]) => voices.some((voice) => voice.state === 'held')
const none = (voices: readonly RackVoice[]) => voices.length === 0

async function wavOf(path: string): Promise<WavData> {
  const buf = await readFile(path)
  return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

const left = (wav: WavData, frame: number) => wav.samples[frame * wav.channels] as number

const unit = (values: number[]) => {
  const norm = Math.hypot(...values) || 1
  return values.map((value) => value / norm)
}

/** The level of harmonics 1..24 of `f0` in channel 0, as a unit vector. */
function recordedHarmonics(wav: WavData, f0: number): number[] {
  const size = 16384
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  for (let i = 0; i < size; i++) {
    re[i] = left(wav, i) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))
  }
  fft(re, im)
  const binHz = wav.sampleRate / size
  return unit(
    Array.from({ length: HARMONICS }, (_, h) => {
      const centre = Math.round(((h + 1) * f0) / binHz)
      let best = 0
      for (let k = centre - 2; k <= centre + 2; k++) {
        best = Math.max(best, Math.hypot(re[k] as number, im[k] as number))
      }
      return best
    }),
  )
}

/** The same vector for an algorithm's routing, from one period worked out in TypeScript. */
function expectedHarmonics(index: number): number[] {
  const size = 512
  const cycle = fm4Cycle(
    FM4_ALGORITHMS[index] as (typeof FM4_ALGORITHMS)[number],
    RATIOS,
    LEVELS.map((level) => level * ENVELOPE_AT_TAKE),
    size,
  )
  const re = Float64Array.from(cycle)
  const im = new Float64Array(size)
  fft(re, im)
  return unit(
    Array.from({ length: HARMONICS }, (_, h) =>
      Math.hypot(re[h + 1] as number, im[h + 1] as number),
    ),
  )
}

const distance = (a: number[], b: number[]) =>
  Math.hypot(...a.map((value, i) => value - (b[i] as number)))

/** Channel 0's share of its power at 20 kHz and up. */
function topBandShare(wav: WavData): number {
  const size = 4096
  const firstBin = Math.ceil(20000 / (wav.sampleRate / size))
  let high = 0
  let total = 0
  for (let start = 0; start + size <= wav.frames; start += size / 2) {
    const re = new Float64Array(size)
    const im = new Float64Array(size)
    for (let i = 0; i < size; i++) {
      re[i] = left(wav, start + i) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))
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

describe('the four-operator FM engine (real SuperCollider)', () => {
  it('installs all eight algorithms', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
  })

  it.each(FM4_DEFS.map((def, i) => [i + 1, def, i] as const))(
    'algorithm %i (%s): the recording’s harmonics are its own routing’s, and no other’s',
    async (_n, def, index) => {
      rack.setParams({ ...STEADY, algorithm: index })
      await pause(40)
      rack.noteOn(A3, 64, 'test')
      try {
        await voicesUntil(held)
        expect((await probe.synthsIn(GROUP)).map((synth) => synth.def)).toEqual([def])
        await pause(60)
        await probe.sync()
        const wav = await wavOf(
          (await session.record({ seconds: 0.5, name: `fm4-a${index + 1}` })).path,
        )
        const heard = recordedHarmonics(wav, midiToFreq(A3))
        const distances = FM4_ALGORITHMS.map((_, other) =>
          distance(heard, expectedHarmonics(other)),
        )
        const own = distances[index] as number
        const others = distances.filter((_, other) => other !== index)
        // Its own routing, closely (measured 0.008 to 0.057); every other at least twice as far
        // (the nearest other measured 0.156).
        expect(own).toBeLessThan(0.08)
        expect(Math.min(...others)).toBeGreaterThan(own * 2)
      } finally {
        rack.noteOff(A3, 'test')
        await voicesUntil(none)
      }
    },
  )

  it('a change of algorithm leaves the held note on its own routing, with no click, and takes the next note', async () => {
    rack.setParams({ ...STEADY, algorithm: 0 })
    await pause(40)
    rack.noteOn(A3, 64, 'test')
    await voicesUntil(held)
    await pause(100)
    await probe.sync()
    const recording = session.record({ seconds: 0.8, name: 'fm4-switch' })
    await pause(350)
    rack.setParams({ algorithm: 7 })
    const wav = await wavOf((await recording).path)
    expect((await probe.synthsIn(GROUP)).map((synth) => synth.def)).toEqual([FM4_DEFS[0]])
    // No click: the largest step between two samples is the same before and after the change.
    const step = (from: number, to: number) => {
      let max = 0
      for (
        let i = Math.round(from * wav.sampleRate) + 1;
        i < Math.round(to * wav.sampleRate);
        i++
      ) {
        max = Math.max(max, Math.abs(left(wav, i) - left(wav, i - 1)))
      }
      return max
    }
    expect(step(0.25, 0.75)).toBeLessThan(step(0.02, 0.2) * 1.2)
    // And the same tone at the end as at the start.
    const early = recordedHarmonics(wav, midiToFreq(A3))
    expect(distance(early, expectedHarmonics(0))).toBeLessThan(0.15)

    rack.noteOn(A3 + 7, 64, 'test')
    await voicesUntil((voices) => voices.filter((voice) => voice.state === 'held').length === 2)
    expect((await probe.synthsIn(GROUP)).map((synth) => synth.def)).toEqual([
      FM4_DEFS[0],
      FM4_DEFS[7],
    ])
    rack.noteOff(A3, 'test')
    rack.noteOff(A3 + 7, 'test')
    await voicesUntil(none)
  })

  it('full feedback, the wheel up, on the slowest operator: still a tone, nothing at 20 kHz, no clipping', async () => {
    rack.setParams({
      ...STEADY,
      algorithm: 0,
      feedback: 1,
      ratio4: 0.25,
      level4: 1,
      level3: 1,
      level2: 1,
    })
    rack.mod(1)
    await pause(40)
    rack.noteOn(A1, 64, 'test')
    try {
      await voicesUntil(held)
      await pause(100)
      await probe.sync()
      const wav = await wavOf((await session.record({ seconds: 1, name: 'fm4-feedback' })).path)
      let peak = 0
      for (let i = 0; i < wav.frames; i++) {
        const sample = left(wav, i)
        expect(Number.isFinite(sample)).toBe(true)
        peak = Math.max(peak, Math.abs(sample))
      }
      expect(peak).toBeGreaterThan(0.01)
      expect(peak).toBeLessThan(0.99)
      expect(topBandShare(wav)).toBeLessThan(0.01)
    } finally {
      rack.noteOff(A1, 'test')
      await voicesUntil(none)
      rack.mod(0)
      rack.setParams(STEADY)
    }
  })
})
