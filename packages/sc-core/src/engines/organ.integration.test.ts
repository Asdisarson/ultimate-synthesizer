import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fft } from '../audio/fft.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { STRIPS_GROUP, stripNodeId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { ORGAN_DRAWBARS, ORGAN_FOOTAGES } from './defs/organ.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The Organ engine and the rotary insert (#195) on real SuperCollider
 * (SC_INTEGRATION=1), one boot for the file. Each drawbar alone sounds its
 * footage's partial; the click is a burst at note-on and nowhere else; the
 * rotary's swing runs at the slow and the fast rate and glides between them;
 * a factory preset loads with the rotary in its first slot. Sound: one voice
 * at velocity 64, about 15 s in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer

const A3 = 57
const A4 = 69
const BARS_OFF = Object.fromEntries(ORGAN_DRAWBARS.map((id) => [id, 0]))
const PLAIN = {
  ...BARS_OFF,
  click: 0,
  vibrato: 0,
  attack: 0.003,
  decay: 0.05,
  sustain: 1,
  release: 0.04,
  level: 0,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-organ-'))
  rack.select('organ')
  rack.setParams(PLAIN)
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

/** The loudest frequency of channel 0 over one 16384-point Hann frame from `fromSec`. */
function peakHz(wav: WavData, fromSec = 0.1): number {
  const size = 16384
  const start = Math.round(fromSec * wav.sampleRate)
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  for (let i = 0; i < size; i++) {
    re[i] = left(wav, start + i) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))
  }
  fft(re, im)
  let best = 1
  let bestPower = 0
  for (let k = 1; k < size / 2; k++) {
    const power = (re[k] as number) ** 2 + (im[k] as number) ** 2
    if (power > bestPower) {
      bestPower = power
      best = k
    }
  }
  return (best * wav.sampleRate) / size
}

/** Channel 0's power at 1.5 kHz and up in each 256-sample hop (512-point Hann frames). */
function highBandTrack(wav: WavData): { t: number; high: number; total: number }[] {
  const size = 512
  const firstBin = Math.ceil(1500 / (wav.sampleRate / size))
  const track: { t: number; high: number; total: number }[] = []
  for (let start = 0; start + size <= wav.frames; start += size / 2) {
    const re = new Float64Array(size)
    const im = new Float64Array(size)
    for (let i = 0; i < size; i++) {
      re[i] = left(wav, start + i) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))
    }
    fft(re, im)
    let high = 0
    let total = 0
    for (let k = 1; k <= size / 2; k++) {
      const power = (re[k] as number) ** 2 + (im[k] as number) ** 2
      total += power
      if (k >= firstBin) high += power
    }
    track.push({ t: start / wav.sampleRate, high, total })
  }
  return track
}

/**
 * The times (s) channel 0's level swings up through its middle: one per turn
 * of the rotary's horn. The level is the RMS of 4 ms windows, 1 ms apart.
 */
function swingTimes(wav: WavData): number[] {
  const hop = Math.round(wav.sampleRate / 1000)
  const win = hop * 4
  const level: number[] = []
  for (let start = 0; start + win <= wav.frames; start += hop) {
    let sum = 0
    for (let i = 0; i < win; i++) sum += left(wav, start + i) ** 2
    level.push(Math.sqrt(sum / win))
  }
  const sorted = [...level].sort((a, b) => a - b)
  const lo = sorted[Math.floor(sorted.length * 0.1)] as number
  const hi = sorted[Math.floor(sorted.length * 0.9)] as number
  const mid = (lo + hi) / 2
  const band = (hi - lo) * 0.15
  const times: number[] = []
  let below = (level[0] as number) < mid
  level.forEach((value, i) => {
    if (below && value > mid + band) {
      times.push(i / 1000)
      below = false
    } else if (!below && value < mid - band) below = true
  })
  return times
}

const gaps = (times: number[]) => times.slice(1).map((t, i) => t - (times[i] as number))

describe('the Organ engine and the rotary insert (real SuperCollider)', () => {
  it('compiles', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
  })

  it.each(ORGAN_DRAWBARS.map((id, i) => [id, ORGAN_FOOTAGES[i] as number] as const))(
    'drawbar %s alone sounds the note times %f',
    async (id, ratio) => {
      rack.setParams({ ...PLAIN, [id]: 1 })
      await pause(40)
      rack.noteOn(A3, 64, 'test')
      try {
        await voicesUntil(held)
        await pause(80)
        await probe.sync()
        const wav = await wavOf((await session.record({ seconds: 0.6, name: `organ-${id}` })).path)
        const want = midiToFreq(A3) * ratio
        // One bin of the 16384-point frame is 2.9 Hz at 48 kHz.
        expect(Math.abs(peakHz(wav) - want)).toBeLessThan(Math.max(4, want * 0.01))
      } finally {
        rack.noteOff(A3, 'test')
        await voicesUntil(none)
      }
    },
  )

  it('the click is a burst at note-on only: none later in the held note, none at the release, none with Click at 0', async () => {
    const take = async (click: number, name: string) => {
      rack.setParams({ ...PLAIN, draw3: 1, click })
      await pause(40)
      await probe.sync()
      const recording = session.record({ seconds: 1, name })
      await pause(250)
      rack.noteOn(A3, 64, 'test')
      await voicesUntil(held)
      await pause(350)
      rack.noteOff(A3, 'test')
      await voicesUntil(none)
      const track = highBandTrack(await wavOf((await recording).path))
      const loudest = Math.max(...track.map((frame) => frame.total))
      const onset = track.findIndex((frame) => frame.total > loudest * 0.01)
      const end = track.findLastIndex((frame) => frame.total > loudest * 0.01)
      const max = (from: number, to: number) =>
        Math.max(0, ...track.slice(Math.max(0, from), Math.max(0, to)).map((frame) => frame.high))
      // 5.3 ms a hop: the first 30 ms, the held middle, and 60 ms around the release.
      return {
        burst: max(onset - 1, onset + 6),
        middle: max(onset + 12, end - 12),
        tail: max(end - 10, end + 6),
      }
    }
    const on = await take(1, 'organ-click')
    const off = await take(0, 'organ-noclick')
    expect(on.burst).toBeGreaterThan(off.burst * 20)
    expect(on.burst).toBeGreaterThan(on.middle * 20)
    expect(on.burst).toBeGreaterThan(on.tail * 20)
  })

  it('the rotary: the swing runs at the slow rate, glides when the speed changes, and settles at the fast rate', async () => {
    // The 1' bar on A4 is 3.5 kHz: all of it in the horn. No Doppler in the level, only the swing.
    rack.setParams({ ...PLAIN, draw9: 1 })
    rack.setInsert('organ', 0, {
      type: 'rotary',
      params: { speed: 0, slowHz: 2, fastHz: 10, depth: 1, mix: 1 },
    })
    await pause(40)
    rack.noteOn(A4, 64, 'test')
    try {
      await voicesUntil(held)
      await pause(200)
      await probe.sync()
      const slow = gaps(
        swingTimes(await wavOf((await session.record({ seconds: 2, name: 'rotary-slow' })).path)),
      )
      expect(slow.length).toBeGreaterThanOrEqual(2)
      for (const gap of slow) expect(gap).toBeGreaterThan(0.42)
      for (const gap of slow) expect(gap).toBeLessThan(0.58)

      const recording = session.record({ seconds: 2.2, name: 'rotary-glide' })
      await pause(300)
      rack.setInsert('organ', 0, { params: { speed: 1 } })
      const glide = gaps(swingTimes(await wavOf((await recording).path)))
      // A jump would give turns of 0.5 s and then of 0.1 s only: the rotor passes through the rates between.
      expect(glide.filter((gap) => gap > 0.14 && gap < 0.4).length).toBeGreaterThanOrEqual(2)
      // And never speeds up and slows again: each turn is no longer than the one before (5 ms of grace).
      for (const [i, gap] of glide.slice(1).entries()) {
        expect(gap).toBeLessThan((glide[i] as number) + 0.005)
      }

      await pause(2500)
      await probe.sync()
      const fast = gaps(
        swingTimes(await wavOf((await session.record({ seconds: 1, name: 'rotary-fast' })).path)),
      )
      expect(fast.length).toBeGreaterThanOrEqual(6)
      for (const gap of fast) expect(gap).toBeGreaterThan(0.085)
      for (const gap of fast) expect(gap).toBeLessThan(0.115)
    } finally {
      rack.noteOff(A4, 'test')
      await voicesUntil(none)
      rack.clearInsert('organ', 0)
    }
  })

  it('a factory preset loads with the rotary in its first slot, on the tree before the Organ’s strip', async () => {
    for (const name of ['Jazz Trio', 'Full Gospel', 'Soft Flutes']) {
      await rack.execute({ op: 'presets', action: 'load', engine: 'organ', name })
      expect(rack.inserts().organ[0]?.type, name).toBe('rotary')
      expect(rack.inserts().organ.slice(1), name).toEqual([null, null, null])
    }
    expect(rack.inserts().organ[0]?.params.depth).toBe(0.4)
    await probe.sync()
    await pause(150)
    const tree = await probe.synthsIn(STRIPS_GROUP)
    const strip = tree.findIndex((entry) => entry.node === stripNodeId('organ'))
    expect(tree[strip - 1]?.def).toBe('usyn-insert-rotary')
  })
})
