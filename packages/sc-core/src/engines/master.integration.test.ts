import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { decodeWav } from '../audio/wav.js'
import type { MeterFrame } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { ENGINE_IDS } from './catalog.js'
import { LIMITER_CEILING, limiterWork } from './mix/limiter.js'
import { DEFAULT_MASTER_SECTION } from './mix/master.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The master section (#89) on real SuperCollider (SC_INTEGRATION=1,
 * BlackHole 16ch): the EQ and the compressor change the captured spectrum and
 * level, nothing passes the limiter's 0.99 ceiling, the meter reads what is
 * recorded, and the settings survive a CmdPeriod. Sound: one bright
 * subtractive voice at velocity 40 (amp ≈ 0.09); the ceiling take drives it
 * to the limiter (every gain at its top) — on BlackHole only, never speakers.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
const A3 = 57

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-master-'))
  rack.setParams({
    envAmt: 0,
    attack: 0.005,
    sustain: 1,
    release: 0.05,
    level: 0,
    cutoff: 12000,
  })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
})

afterEach(() => {
  session.setMasterSection(DEFAULT_MASTER_SECTION)
  session.setMasterVolume(0)
})

afterAll(async () => {
  rack.dispose()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

function voicesUntil(done: (voices: readonly RackVoice[]) => boolean, timeoutMs = 5000) {
  return new Promise<readonly RackVoice[]>((resolve, reject) => {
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
 * One second of the mix with A3 held from the moment it starts, and the
 * loudest peak the master meter reported meanwhile.
 */
async function heldTake(name: string) {
  const source = `master-${name}`
  let meterPeak = 0
  const onMeter = (frame: { peaks: number[] }) => {
    meterPeak = Math.max(meterPeak, ...frame.peaks)
  }
  session.on('meter', onMeter)
  try {
    const { analysis } = await session.record({
      seconds: 1,
      name,
      onStarted: () => {
        rack.noteOn(A3, 40, source)
      },
    })
    rack.noteOff(A3, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
    return { analysis, meterPeak }
  } finally {
    session.off('meter', onMeter)
  }
}

describe('the master section shapes everything heard and recorded (#89, real SuperCollider)', () => {
  it('starts transparent: the defaults leave the take as it was', async () => {
    expect(session.masterSection).toEqual(DEFAULT_MASTER_SECTION)
    const take = await heldTake('master-flat')
    expect(take.analysis.silent).toBe(false)
    expect(take.analysis.peak).toBeLessThan(0.5)
  })

  it('EQ: a −15 dB high shelf from 1 kHz moves the spectrum down', async () => {
    const flat = await heldTake('master-eq-flat')
    session.setMasterSection({ highDb: -15, highHz: 1000 })
    const dark = await heldTake('master-eq-dark')
    const before = flat.analysis.spectrum?.centroidHz ?? 0
    const after = dark.analysis.spectrum?.centroidHz ?? Number.POSITIVE_INFINITY
    expect(after).toBeLessThan(before * 0.75)
  })

  it('EQ: each band is wired to its own filter — a low shelf boost pulls the spectrum down, a mid peak high up pushes it up', async () => {
    const flat = await heldTake('master-eq-flat-bands')
    const centroid = flat.analysis.spectrum?.centroidHz ?? 0
    session.setMasterSection({ lowDb: 15, lowHz: 500 })
    const low = await heldTake('master-eq-low')
    expect(low.analysis.spectrum?.centroidHz ?? Number.POSITIVE_INFINITY).toBeLessThan(
      centroid * 0.85,
    )
    session.setMasterSection({ lowDb: 0, midDb: 15, midHz: 6000 })
    const mid = await heldTake('master-eq-mid')
    expect(mid.analysis.spectrum?.centroidHz ?? 0).toBeGreaterThan(centroid * 1.15)
  })

  it('compressor: a low threshold at ratio 10 takes level off', async () => {
    const open = await heldTake('master-comp-open')
    session.setMasterSection({ compThresholdDb: -40, compRatio: 10, compAttackMs: 1 })
    const squeezed = await heldTake('master-comp-squeezed')
    expect(open.analysis.rmsDb - squeezed.analysis.rmsDb).toBeGreaterThan(6)
  })

  it('nothing passes the ceiling, with every gain at its top; the meter reads the recording', async () => {
    session.setMasterVolume(6)
    session.setMasterSection({ lowDb: 15, midDb: 15, highDb: 15, compMakeupDb: 24 })
    const loud = await heldTake('master-ceiling')
    expect(loud.analysis.peak).toBeGreaterThan(0.9)
    expect(loud.analysis.peak).toBeLessThanOrEqual(0.99 + 1e-3)
    // The meter reads after the whole section: its loudest peak is the recording's.
    expect(loud.meterPeak, 'no /usyn/meter frame arrived during the take').toBeGreaterThan(0)
    expect(Math.abs(20 * Math.log10(loud.meterPeak / loud.analysis.peak))).toBeLessThan(0.5)
  })

  it('the limiter light and the clip finder (#183): a quiet mix lights nothing; one engine driven into the limiter lights it and marks that strip; still one meter event per frame', async () => {
    const framesOf = async (name: string) => {
      const frames: MeterFrame[] = []
      const onMeter = (frame: MeterFrame) => frames.push(frame)
      session.on('meter', onMeter)
      try {
        await heldTake(name)
      } finally {
        session.off('meter', onMeter)
      }
      return frames
    }
    const engines = ENGINE_IDS.length
    const preMax = (frames: readonly MeterFrame[]) =>
      Math.max(0, ...frames.flatMap((frame) => frame.prePeaks ?? []))

    // The meters' peaks fall over a moment (SendPeakRMS's peak lag): let the
    // take before this one drain from the tap before reading a quiet mix.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.off('meter', onDrained)
        reject(new Error('the tap before the limiter never fell under the ceiling'))
      }, 10_000)
      const onDrained = (frame: MeterFrame) => {
        if (!frame.prePeaks || Math.max(0, ...frame.prePeaks) >= 0.5) return
        clearTimeout(timer)
        session.off('meter', onDrained)
        resolve()
      }
      session.on('meter', onDrained)
    })
    const quiet = await framesOf('limiter-quiet')
    // Every frame carries the tap before the limiter, stereo.
    expect(quiet.length).toBeGreaterThan(10)
    expect(quiet.every((frame) => frame.prePeaks?.length === 2)).toBe(true)
    expect(preMax(quiet)).toBeLessThan(LIMITER_CEILING)
    expect(quiet.some((frame) => limiterWork(frame, engines).limiting)).toBe(false)

    session.setMasterVolume(6)
    session.setMasterSection({ lowDb: 15, midDb: 15, highDb: 15, compMakeupDb: 24 })
    const loud = await framesOf('limiter-loud')
    const working = loud.filter((frame) => limiterWork(frame, engines).limiting)
    const heard = `pre ${preMax(loud).toFixed(2)}, post ${Math.max(0, ...loud.flatMap((f) => f.peaks)).toFixed(2)}, ${working.length} of ${loud.length} frames limiting`
    expect(preMax(loud), heard).toBeGreaterThan(LIMITER_CEILING)
    expect(working.length, heard).toBeGreaterThan(5)
    // After the limiter nothing passes the ceiling, while before it the peaks do.
    expect(Math.max(0, ...loud.flatMap((frame) => frame.peaks)), heard).toBeLessThanOrEqual(
      LIMITER_CEILING + 1e-3,
    )
    // The one engine playing is the strip marked, and no other.
    const subtractive = ENGINE_IDS.indexOf('subtractive')
    for (const frame of working) {
      expect(limiterWork(frame, engines).loudest, heard).toEqual([subtractive])
    }
    // One meter event per frame: the tap adds none. 20 Hz over the take's
    // 1 s plus its start and release; twice that would be a second event each.
    expect(loud.length, heard).toBeLessThan(40)
    expect(quiet.length).toBeLessThan(40)
  })

  it('loudness (#184): a 1 kHz reference tone reads its level on both figures, and a 20 dB step moves them 20 dB', async () => {
    // BS.1770's reference: a 1 kHz sine, the same in both channels, reads its
    // peak level in dBFS (the K-weighting lifts 1 kHz by the 0.691 dB the formula takes off).
    // The test tone is panned centre, equal power: each channel is amp × √½.
    const read = async (amp: number) => {
      const tone = session.playTestTone(1000, amp)
      try {
        // Until the 3 s figure has stopped moving: two readings half a second apart within 0.02 dB.
        const frame = await new Promise<MeterFrame>((resolve, reject) => {
          let seen: { at: number; shortTerm: number } | null = null
          const timer = setTimeout(() => {
            session.off('meter', onMeter)
            reject(new Error('the short-term loudness never settled'))
          }, 15_000)
          const onMeter = (meter: MeterFrame) => {
            const shortTerm = meter.loudness?.shortTerm
            if (shortTerm === undefined || shortTerm < -60) return
            const now = performance.now()
            if (seen && now - seen.at < 500) return
            if (seen && Math.abs(shortTerm - seen.shortTerm) < 0.02) {
              clearTimeout(timer)
              session.off('meter', onMeter)
              resolve(meter)
              return
            }
            seen = { at: now, shortTerm }
          }
          session.on('meter', onMeter)
        })
        if (!frame.loudness) throw new Error('no loudness in the meter frames')
        return { ...frame.loudness, expected: 20 * Math.log10(amp * Math.SQRT1_2) }
      } finally {
        tone.free()
      }
    }
    const loud = await read(0.5)
    const soft = await read(0.05)
    const what = `at 0.5: momentary ${loud.momentary.toFixed(2)}, short-term ${loud.shortTerm.toFixed(2)}, expected ${loud.expected.toFixed(2)} | at 0.05: momentary ${soft.momentary.toFixed(2)}, short-term ${soft.shortTerm.toFixed(2)}, expected ${soft.expected.toFixed(2)}`
    process.stderr.write(`[loudness] ${what}\n`)
    // dB for dB.
    expect(Math.abs(loud.momentary - soft.momentary - 20), what).toBeLessThan(0.2)
    expect(Math.abs(loud.shortTerm - soft.shortTerm - 20), what).toBeLessThan(0.2)
    // Against the reference: the ticket's bar is 0.5 dB, which is what lets the
    // readout say LUFS; with the standard's own filters it lands within 0.1.
    for (const take of [loud, soft]) {
      expect(Math.abs(take.momentary - take.expected), what).toBeLessThan(0.1)
      expect(Math.abs(take.shortTerm - take.expected), what).toBeLessThan(0.1)
    }
  })

  it('width and the mono check (#188): width 0 and mono each give equal channels; a recording started with mono on is stereo, and mono is off after it', async () => {
    // A stereo source: a phaser on the voice's strip, its sides half a cycle apart.
    rack.setInsert('subtractive', 0, { type: 'phaser', params: { rateHz: 10, depth: 1 } })
    const sideOf = async (name: string) => {
      const { path } = await session.record({
        seconds: 1,
        name,
        onStarted: () => rack.noteOn(A3, 40, name),
      })
      rack.noteOff(A3, name)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== name))
      const bytes = await readFile(path)
      const wav = decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      let sum = 0
      for (let i = 0; i < wav.frames; i++) {
        const side = (wav.samples[i * wav.channels] ?? 0) - (wav.samples[i * wav.channels + 1] ?? 0)
        sum += side * side
      }
      const rms = Math.sqrt(sum / Math.max(1, wav.frames))
      return rms <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(rms)
    }
    try {
      const stereo = await sideOf('width-1')
      session.setMasterSection({ width: 0 })
      const narrow = await sideOf('width-0')
      session.setMasterSection({ width: 2 })
      const wide = await sideOf('width-2')
      session.setMasterSection({ width: 1 })

      // The mono check, switched while nothing records: heard on the meter (L and R equal).
      const reasons: string[] = []
      const onMono = (on: boolean, reason: string) => reasons.push(`${on ? 'on' : 'off'}:${reason}`)
      session.on('masterMono', onMono)
      session.setMasterMono(true)
      expect(session.masterMono).toBe(true)
      const frames: MeterFrame[] = []
      const onMeter = (frame: MeterFrame) => frames.push(frame)
      session.on('meter', onMeter)
      rack.noteOn(A3, 40, 'mono-meter')
      await new Promise((resolve) => setTimeout(resolve, 600))
      session.off('meter', onMeter)
      rack.noteOff(A3, 'mono-meter')
      await voicesUntil((voices) => voices.every((voice) => voice.source !== 'mono-meter'))
      const last = frames[frames.length - 1]
      const [left, right] = last?.rms ?? []

      // A recording started with mono on: mono goes off first, and the take is stereo.
      const recorded = await sideOf('mono-recorded')
      session.off('masterMono', onMono)
      const what = `side: width 1 ${stereo.toFixed(1)} dB, width 0 ${narrow.toFixed(1)} dB, width 2 ${wide.toFixed(1)} dB, recorded with mono on ${recorded.toFixed(1)} dB | mono meter L ${left} R ${right} | ${reasons.join(', ')}`
      expect(stereo, what).toBeGreaterThan(-60)
      expect(narrow, what).toBeLessThan(-70)
      expect(wide - stereo, what).toBeGreaterThan(4.5)
      expect(wide - stereo, what).toBeLessThan(7.5)
      expect(left ?? 0, what).toBeGreaterThan(0.001)
      expect(Math.abs((left ?? 0) - (right ?? 1)) / (left ?? 1), what).toBeLessThan(0.01)
      expect(Math.abs(recorded - stereo), what).toBeLessThan(2)
      expect(session.masterMono, what).toBe(false)
      expect(reasons, what).toEqual(['on:user', 'off:recording'])
    } finally {
      session.setMasterMono(false)
      rack.clearInsert('subtractive', 0)
    }
  })

  it('survives a CmdPeriod: the rebuilt master node gets the settings back', async () => {
    const open = await heldTake('master-before-cmdperiod')
    session.setMasterSection({ compThresholdDb: -40, compRatio: 10, compAttackMs: 1 })
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    expect(session.masterSection.compRatio).toBe(10)
    const after = await heldTake('master-after-cmdperiod')
    expect(open.analysis.rmsDb - after.analysis.rmsDb).toBeGreaterThan(6)
  })
})
