import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  frameRms,
  frameSpectrum,
  peakFrequency,
  SCOPE_FRAMES,
  type ScopeFrame,
} from '../audio/scope-dsp.js'
import { EngineRack } from '../engines/rack.js'
import { ScSession, type SynthHandle } from '../session.js'
import { SCOPE_POLL_MS, ScopeTap } from './scope-tap.js'

/**
 * The live display's tap on real SuperCollider (SC_INTEGRATION=1, #38): the
 * ring a `usyn-scope-tap` node writes after the master, polled with
 * `/b_getn` through the rack's generation. Sound: the built-in test tone at
 * amp 0.2 through a master at −40 dB, a few seconds in all.
 *
 * Set USYN_SCOPE_BENCH_OUT=<file> to also write the measured costs there.
 */

const MASTER_DB = -40
const TONE_HZ = 440
const TONE_AMP = 0.2
/** Pan2 at centre puts 0.707·sig on each side; the tap's mono mix is their mean. */
const TAP_AMP = TONE_AMP * Math.SQRT1_2 * 10 ** (MASTER_DB / 20)

let dir: string
let session: ScSession
let rack: EngineRack
let tap: ScopeTap
const frames: { at: number; frame: ScopeFrame }[] = []
const posts: string[] = []
const bench: Record<string, unknown> = {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The first frame after `since` that `predicate` accepts, within `ms`. */
async function frameWhere(
  predicate: (frame: ScopeFrame) => boolean,
  since: number,
  ms = 3000,
): Promise<ScopeFrame> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const hit = frames.find((f) => f.at > since && predicate(f.frame))
    if (hit) return hit.frame
    await sleep(10)
  }
  throw new Error(`no matching scope frame within ${ms}ms (${frames.length} frames so far)`)
}

async function medianCpu(samples = 6): Promise<number> {
  const values: number[] = []
  for (let i = 0; i < samples; i++) {
    await sleep(500)
    values.push((await session.status()).avgCpu)
  }
  values.sort((a, b) => a - b)
  return values[Math.floor(values.length / 2)] as number
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-scope-'))
  tap = new ScopeTap()
  // The rack hands the tap each generation (and its bufnums); no other installer runs.
  rack = new EngineRack({ installers: [tap.installer] })
  tap.on('frame', (frame) => frames.push({ at: Date.now(), frame }))
  session = await ScSession.create(
    { runDir: join(dir, 'run'), audioDir: join(dir, 'audio') },
    (booting) => booting.on('post', (line) => posts.push(line)),
  )
  session.setMasterVolume(MASTER_DB)
  rack.attach(session)
})

afterAll(async () => {
  tap?.dispose()
  rack?.dispose()
  await session?.dispose()
  if (process.env.USYN_SCOPE_BENCH_OUT) {
    await writeFile(process.env.USYN_SCOPE_BENCH_OUT, `${JSON.stringify(bench, null, 2)}\n`)
  }
  await rm(dir, { recursive: true, force: true })
})

describe('scope tap on real SC', () => {
  let tone: SynthHandle | null = null

  it('polls nothing and places no node until watched', async () => {
    const before = (await session.status()).numSynths
    await sleep(300)
    expect(frames).toHaveLength(0)
    bench.cpuIdle = await medianCpu()
    tap.watch(true)
    const first = await frameWhere(() => true, 0)
    expect(first.samples).toHaveLength(SCOPE_FRAMES)
    expect(first.sampleRate).toBeGreaterThanOrEqual(44_100)
    expect((await session.status()).numSynths).toBe(before + 1)
    // Nothing plays yet: the tap reads exact silence.
    expect(frameRms(first.samples)).toBe(0)
    bench.cpuTapOnSilent = await medianCpu()
  })

  it('frames come at ≤ 30 Hz, one request at a time', async () => {
    const start = Date.now()
    await sleep(2000)
    const got = frames.filter((f) => f.at > start).length
    bench.framesPerSecond = got / 2
    expect(got / 2).toBeLessThanOrEqual(1000 / SCOPE_POLL_MS + 1)
    expect(got / 2).toBeGreaterThan(15)
  })

  it('a held tone shows at its frequency, at its post-master level, without a seam', async () => {
    const since = Date.now()
    tone = session.playTestTone(TONE_HZ, TONE_AMP)
    // Past the attack: a frame whose oldest sample is already sounding at full level.
    const frame = await frameWhere(
      (f) => frameRms(f.samples.subarray(0, 256)) > TAP_AMP * 0.6,
      since,
    )
    const peak = peakFrequency(frameSpectrum(frame.samples, frame.sampleRate))
    expect(Math.abs((peak?.hz ?? 0) - TONE_HZ)).toBeLessThan(3)
    expect(frameRms(frame.samples) / (TAP_AMP / Math.SQRT2)).toBeGreaterThan(0.9)
    expect(frameRms(frame.samples) / (TAP_AMP / Math.SQRT2)).toBeLessThan(1.1)
    // Continuous across the ring's wrap: no step bigger than the sine's steepest.
    const steepest = (2 * Math.PI * TONE_HZ * TAP_AMP) / frame.sampleRate
    let worst = 0
    for (let i = 1; i < frame.samples.length; i++) {
      worst = Math.max(
        worst,
        Math.abs((frame.samples[i] as number) - (frame.samples[i - 1] as number)),
      )
    }
    expect(worst).toBeLessThan(steepest * 1.2)
    bench.cpuTapOnTone = await medianCpu()
  })

  it('goes quiet once the tone is released', async () => {
    tone?.release()
    tone = null
    const since = Date.now() + 600
    await sleep(600)
    const frame = await frameWhere(() => true, since)
    expect(frameRms(frame.samples)).toBeLessThan(1e-6)
  })

  it('CmdPeriod frees the tap; the rebuilt tree gets it back', async () => {
    await session.stopAll()
    const since = Date.now()
    tone = session.playTestTone(TONE_HZ * 2, TONE_AMP)
    const frame = await frameWhere((f) => frameRms(f.samples) > TAP_AMP * 0.3, since)
    const peak = peakFrequency(frameSpectrum(frame.samples, frame.sampleRate))
    expect(Math.abs((peak?.hz ?? 0) - TONE_HZ * 2)).toBeLessThan(4)
    tone.free()
    tone = null
  })

  it('unwatched: the node goes, and so do the frames', async () => {
    const before = (await session.status()).numSynths
    tap.watch(false)
    await sleep(200)
    const count = frames.length
    await sleep(500)
    expect(frames.length).toBe(count)
    expect((await session.status()).numSynths).toBe(before - 1)
    bench.cpuTapOff = await medianCpu()
  })

  it('re-watching clears the ring first (/b_zero → /done): the first frame comes at once and holds nothing from before (#38)', async () => {
    tap.watch(true)
    tone = session.playTestTone(TONE_HZ, TONE_AMP)
    await frameWhere((f) => frameRms(f.samples) > TAP_AMP * 0.6, Date.now())
    tap.watch(false) // the ring is full of the tone now
    tone.free()
    tone = null
    await sleep(150)
    const since = Date.now()
    tap.watch(true)
    const first = await frameWhere(() => true, since, 1000)
    expect(frameRms(first.samples)).toBe(0)
    tap.watch(false)
    await sleep(100)
  })

  it('an engine source reads that engine’s voices before its inserts, its strip and the master', async () => {
    const A4 = 69
    rack.select('subtractive')
    // One steady oscillator: the default detune beats at about 2 Hz, slower than a level window.
    rack.setParams({ sub: 0, detune: 0, envAmt: 0, attack: 0.005, sustain: 1, release: 0.05 })
    /** The median RMS of the frames of the next 400 ms, and one of them. */
    const level = async () => {
      const since = Date.now()
      await sleep(400)
      const got = frames.filter((f) => f.at > since).map((f) => f.frame)
      const sorted = got.map((f) => frameRms(f.samples)).sort((x, y) => x - y)
      return { rms: sorted[Math.floor(sorted.length / 2)] ?? 0, frame: got.at(-1) }
    }
    tap.setSource('subtractive')
    tap.watch(true)
    rack.noteOn(A4, 100, 'scope-test')
    // Past the attack and the ring's first fill.
    await sleep(400)
    const raw = await level()
    // The engine's own level: far above what the master at −40 dB lets through.
    expect(raw.rms).toBeGreaterThan(0.01)
    const spectrum = raw.frame ? frameSpectrum(raw.frame.samples, raw.frame.sampleRate) : null
    expect(Math.abs((spectrum ? (peakFrequency(spectrum)?.hz ?? 0) : 0) - 440)).toBeLessThan(4)

    // A dark, quiet drive in its chain and its strip muted: the tap reads the same wave.
    rack.setInsert('subtractive', 0, {
      type: 'drive',
      params: { driveDb: 36, toneHz: 500, outDb: -24 },
    })
    rack.setStrip('subtractive', { mute: true })
    await sleep(300)
    const behind = await level()
    expect(behind.rms / raw.rms).toBeGreaterThan(0.9)
    expect(behind.rms / raw.rms).toBeLessThan(1.1)

    // Another engine's bus is silent, and so is the output with the strip muted.
    let since = Date.now()
    tap.setSource('fm')
    const other = await frameWhere(() => true, since, 1500)
    expect(frameRms(other.samples)).toBe(0)
    await sleep(200)
    since = Date.now()
    tap.setSource('output')
    await sleep(300)
    const out = await frameWhere(() => true, Date.now(), 1500)
    expect(frameRms(out.samples)).toBeLessThan(1e-6)

    rack.noteOff(A4, 'scope-test')
    rack.setStrip('subtractive', { mute: false })
    rack.clearInsert('subtractive', 0)
    tap.watch(false)
    await sleep(200)
  })

  it('stereo frames carry the two sides: a note panned hard left is on the left alone, and centred it is the same on both', async () => {
    const A4 = 69
    rack.select('subtractive')
    rack.setParams({
      sub: 0,
      detune: 0,
      spread: 0,
      envAmt: 0,
      attack: 0.005,
      sustain: 1,
      release: 0.05,
    })
    // Whatever an earlier test left: an open strip with no insert.
    rack.setStrip('subtractive', { mute: false })
    rack.clearInsert('subtractive', 0)
    tap.setSource('output')
    tap.setStereo(true)
    tap.watch(true)
    rack.setStrip('subtractive', { pan: -1 })
    rack.noteOn(A4, 100, 'scope-stereo')
    await sleep(500)
    const sides = async () => {
      const since = Date.now()
      const frame = await frameWhere((f) => f.left !== undefined, since, 2000)
      return {
        frame,
        left: frameRms(frame.left as Float32Array),
        right: frameRms(frame.right as Float32Array),
      }
    }
    const hardLeft = await sides()
    expect(hardLeft.frame.samples).toHaveLength(SCOPE_FRAMES / 2)
    expect(hardLeft.frame.left).toHaveLength(SCOPE_FRAMES / 2)
    expect(hardLeft.left).toBeGreaterThan(1e-5)
    expect(hardLeft.right).toBeLessThan(hardLeft.left / 100)

    rack.setStrip('subtractive', { pan: 0 })
    await sleep(300)
    const centred = await sides()
    expect(centred.right / centred.left).toBeGreaterThan(0.9)
    expect(centred.right / centred.left).toBeLessThan(1.1)

    rack.noteOff(A4, 'scope-stereo')
    tap.setStereo(false)
    await sleep(200)
    const mono = await frameWhere(() => true, Date.now(), 1500)
    expect(mono.left).toBeUndefined()
    expect(mono.samples).toHaveLength(SCOPE_FRAMES)
    tap.watch(false)
    await sleep(200)
  })

  it('posted no server failure', () => {
    expect(posts.filter((line) => /FAILURE|ERROR/.test(line))).toEqual([])
  })
})
