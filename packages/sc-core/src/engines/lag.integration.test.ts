import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fft } from '../audio/fft.js'
import { decodeWav } from '../audio/wav.js'
import { ScSession } from '../session.js'
import { LAG_PARAM } from './catalog.js'
import { EngineRack } from './rack.js'

/**
 * An engine's Lag on real SuperCollider (SC_INTEGRATION=1): a knob moved under
 * a held note arrives over the Lag's time, and a new voice starts on its
 * values. Sound: one subtractive voice at velocity 64 (amp ≈ 0.15) at a time.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()

const A2 = 45
const DARK = 300
const BRIGHT = 6000

/** A steady saw through a fixed filter, so the centroid follows the cutoff alone. */
const STEADY = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  cutoff: DARK,
  res: 0.1,
  envAmt: 0,
  keyTrack: 0,
  attack: 0.005,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-lag-'))
  rack.setParams(STEADY)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
})

afterAll(async () => {
  rack.dispose()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Take {
  readonly sampleRate: number
  /** The spectral centroid in Hz of each 4096-sample window, 1024 samples apart. */
  readonly centroids: readonly number[]
}

const WINDOW = 4096
const HOP = 1024

/** Two seconds of the output, with `during` run 0.6 s in. */
async function take(name: string, during: () => void): Promise<Take> {
  const recording = session.record({ seconds: 2, name })
  await wait(600)
  during()
  const { path } = await recording
  const file = await readFile(path)
  const wav = decodeWav(new Uint8Array(file.buffer, file.byteOffset, file.byteLength))
  const frames = Math.floor(wav.samples.length / wav.channels)
  const centroids: number[] = []
  for (let start = 0; start + WINDOW <= frames; start += HOP) {
    const re = new Float64Array(WINDOW)
    const im = new Float64Array(WINDOW)
    for (let n = 0; n < WINDOW; n++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / WINDOW)
      re[n] = (wav.samples[(start + n) * wav.channels] as number) * hann
    }
    fft(re, im)
    let weighted = 0
    let total = 0
    for (let k = 1; k < WINDOW / 2; k++) {
      const power = (re[k] as number) ** 2 + (im[k] as number) ** 2
      weighted += power * k
      total += power
    }
    centroids.push(total > 0 ? ((weighted / total) * wav.sampleRate) / WINDOW : 0)
  }
  return { sampleRate: wav.sampleRate, centroids }
}

/**
 * Seconds the centroid takes from a quarter of the way between its ends to all
 * but the last twentieth: the centroid closes most of the distance early in the
 * cutoff's travel, so the tail is where a glide shows.
 */
function riseSeconds({ centroids, sampleRate }: Take): number {
  const low = centroids[0] as number
  const high = centroids[centroids.length - 1] as number
  const crossing = (share: number) => centroids.findIndex((c) => c >= low + (high - low) * share)
  return ((crossing(0.95) - crossing(0.25)) * HOP) / sampleRate
}

/** Hold A2 with the cutoff dark, open it 0.6 s into a take, and put the patch back. */
async function openUnderHeldNote(name: string, lag: number): Promise<Take> {
  rack.setParams({ cutoff: DARK, [LAG_PARAM]: lag })
  expect(rack.noteOn(A2, 64, name)).not.toBeNull()
  await wait(300)
  try {
    return await take(name, () => rack.setParams({ cutoff: BRIGHT }))
  } finally {
    rack.noteOff(A2, name)
    await wait(200)
  }
}

describe.skipIf(!process.env.SC_INTEGRATION)('an engine’s Lag (real SC)', () => {
  it('a knob moved under a held note arrives over the Lag: at once at 1 ms, a glide at 2 s', async () => {
    const quick = await openUnderHeldNote('lag-quick', 0.001)
    const slow = await openUnderHeldNote('lag-slow', 2)
    for (const result of [quick, slow]) {
      const first = result.centroids[0] as number
      const last = result.centroids[result.centroids.length - 1] as number
      expect(last / first).toBeGreaterThanOrEqual(2) // both get there in the end
    }
    // One analysis window is 85 ms: an unlagged step crosses inside about one.
    expect(riseSeconds(quick)).toBeLessThanOrEqual(0.12)
    expect(riseSeconds(slow)).toBeGreaterThanOrEqual(0.25)
  })

  it('a new voice starts on its values, however long the Lag: no sweep from the default', async () => {
    rack.setParams({ cutoff: BRIGHT, [LAG_PARAM]: 2 })
    const result = await take('lag-new-voice', () => {
      expect(rack.noteOn(A2, 64, 'lag-new-voice')).not.toBeNull()
    })
    rack.noteOff(A2, 'lag-new-voice')
    await wait(200)
    // The note starts about 0.6 s in: from 0.3 s after that, the tone holds still.
    const from = Math.round((0.9 * result.sampleRate) / HOP)
    const held = result.centroids.slice(from)
    const low = Math.min(...held)
    const high = Math.max(...held)
    expect(low).toBeGreaterThan(0)
    expect(high / low).toBeLessThan(1.15)
    rack.setParams({ ...STEADY, [LAG_PARAM]: 0.03 })
  })

  it('a new voice on a modulated knob starts on the modulated value, not on a sweep from the knob', async () => {
    // The knob is dark and a macro at full holds the cutoff far above it: the
    // voice's /n_map rides in its /s_new's bundle, so the Lag starts on the bus.
    rack.setParams({ cutoff: DARK, [LAG_PARAM]: 2 })
    const dark = await take('lag-dark-voice', () => {
      expect(rack.noteOn(A2, 64, 'lag-dark-voice')).not.toBeNull()
    })
    rack.noteOff(A2, 'lag-dark-voice')
    await wait(200)
    const darkest = Math.max(...dark.centroids.slice(Math.round((0.9 * dark.sampleRate) / HOP)))
    const assignment = rack.assign({
      source: { kind: 'macro', index: 0 },
      target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
      depth: 1,
    })
    rack.setMacro(0, 1)
    await wait(200)
    try {
      const result = await take('lag-mapped-voice', () => {
        expect(rack.noteOn(A2, 64, 'lag-mapped-voice')).not.toBeNull()
      })
      const from = Math.round((0.9 * result.sampleRate) / HOP)
      const held = result.centroids.slice(from)
      const low = Math.min(...held)
      const high = Math.max(...held)
      // Far above the knob's own tone from the first window on, and holding still.
      expect(low, `dark ${darkest}`).toBeGreaterThan(darkest * 2)
      expect(high / low).toBeLessThan(1.15)
    } finally {
      rack.noteOff(A2, 'lag-mapped-voice')
      rack.setMacro(0, 0)
      rack.unassign(assignment.id)
      rack.setParams({ ...STEADY, [LAG_PARAM]: 0.03 })
      await wait(200)
    }
  })
})
