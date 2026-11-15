import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ScSession } from '../session.js'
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
