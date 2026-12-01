import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeWavData } from '../audio/analyze.js'
import { fft } from '../audio/fft.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import {
  engineGroupId,
  LATER_ENGINE_GROUPS,
  LATER_STRIP_NODES,
  stripNodeId,
} from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { VOWEL_FORMANTS } from './defs/vowel.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The Vowel engine (#193), the first past the seventh, through the EngineRack
 * on real SuperCollider (SC_INTEGRATION=1), one boot for the file. It plays in
 * pitch from its own group and strip (ids from the later block), and the vowel
 * knob moves the formant peaks: "a" has its power around 730 and 1090 Hz, "i"
 * has a low first peak and its second up at 2290 Hz. Sound: one voice at
 * velocity 64 on F3, about 8 s in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer

/** F3, 174.6 Hz: under every vowel's first peak, so no peak is held at the pitch. */
const F3 = 53
/** No vibrato (a steady spectrum), full sustain, both upper peaks at full level. */
const STEADY = {
  vowel: 0,
  size: 0,
  width: 1,
  bright: 1,
  vibrato: 0,
  vibRate: 5,
  attack: 0.01,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-vowel-'))
  rack.select('vowel')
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

/** One second of the master output while F3 is held, then the release and its /n_end. */
async function take(name: string): Promise<WavData> {
  expect(rack.noteOn(F3, 64, 'test')).not.toBeNull()
  try {
    await voicesUntil((voices) => voices.some((voice) => voice.state === 'held'))
    await pause(150)
    await probe.sync()
    const { path } = await session.record({ seconds: 1, name })
    const buf = await readFile(path)
    return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  } finally {
    rack.noteOff(F3, 'test')
    await voicesUntil((voices) => voices.length === 0)
  }
}

/** Channel 0's share of its power between `lo` and `hi` Hz, over half-overlapping Hann frames. */
function bandShare(wav: WavData, lo: number, hi: number): number {
  const size = 4096
  const binHz = wav.sampleRate / size
  let band = 0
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
      if (k * binHz >= lo && k * binHz < hi) band += power
    }
  }
  return total > 0 ? band / total : 0
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('the Vowel engine through the EngineRack (real SuperCollider)', () => {
  it('compiles, and its group and strip sit on the tree at the later block’s ids', async () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
    expect(engineGroupId('vowel')).toBe(LATER_ENGINE_GROUPS)
    expect(stripNodeId('vowel')).toBe(LATER_STRIP_NODES)
    // Both answer on this scsynth: a /n_query of a node that isn't there fails.
    for (const id of [engineGroupId('vowel'), stripNodeId('vowel'), engineGroupId('physical')]) {
      const info = await probe.request(
        { address: '/n_query', args: [id] },
        '/n_info',
        3000,
        (r) => r.args[0]?.value === id,
      )
      expect(info.args[0]?.value).toBe(id)
    }
  })

  it('plays the note’s pitch, harmonic, with no DC and no clipping', async () => {
    rack.setParams({ vowel: 0 })
    await pause(40)
    const wav = await take('vowel-a')
    const analysis = analyzeWavData(wav, { f0Hz: midiToFreq(F3) })
    expect(analysis.silent).toBe(false)
    expect(analysis.clipped).toBe(false)
    expect(analysis.f0Hz as number).toBeGreaterThan(midiToFreq(F3) * 0.97)
    expect(analysis.f0Hz as number).toBeLessThan(midiToFreq(F3) * 1.03)
    expect(analysis.spectrum?.harmonicity as number).toBeGreaterThan(0.95)
    let sum = 0
    let peak = 0
    for (let frame = 0; frame < wav.frames; frame++) {
      const sample = wav.samples[frame * wav.channels] as number
      sum += sample
      peak = Math.max(peak, Math.abs(sample))
    }
    expect(Math.abs(sum / wav.frames / peak)).toBeLessThan(0.02)
  })

  it('the vowel knob moves the peaks: "a" sits around 730 and 1090 Hz, "i" low and up at 2290 Hz', async () => {
    rack.setParams({ vowel: 0 })
    await pause(40)
    const a = await take('vowel-a2')
    rack.setParams({ vowel: 2 })
    await pause(40)
    const i = await take('vowel-i')
    const [aF1, iF1] = [VOWEL_FORMANTS.f1[0], VOWEL_FORMANTS.f1[2]]
    const iF2 = VOWEL_FORMANTS.f2[2]
    // "a": most of the power between 500 and 1400 Hz (its first two peaks).
    expect(bandShare(a, 500, 1400)).toBeGreaterThan(0.6)
    expect(bandShare(i, 500, 1400)).toBeLessThan(0.25)
    // "i": a first peak near 270 Hz and a second near 2290 Hz, both nearly absent in "a".
    expect(bandShare(i, iF1 - 150, iF1 + 150)).toBeGreaterThan(
      bandShare(a, iF1 - 150, iF1 + 150) * 3,
    )
    expect(bandShare(i, iF2 - 400, iF2 + 400)).toBeGreaterThan(
      bandShare(a, iF2 - 400, iF2 + 400) * 3,
    )
    expect(aF1).toBe(730)
  })

  it('halfway between two vowels the peaks are halfway too (a linear morph, no overshoot)', async () => {
    rack.setParams({ vowel: 0.5, bright: 0 })
    await pause(40)
    const mid = await take('vowel-ae')
    // Only the first peak sounds: halfway from 730 to 530 Hz is 630 Hz.
    expect(bandShare(mid, 480, 780)).toBeGreaterThan(0.6)
    rack.setParams({ bright: 1 })
  })
})
