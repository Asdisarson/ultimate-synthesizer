import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { channelRmsDb } from '../audio/analyze.js'
import { decodeWav } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { stripNodeId } from '../server/layout.js'
import { type MeterFrame, ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { ENGINE_IDS } from './catalog.js'
import { RETURN_METER_IDS } from './mix/returns.js'
import { DEFAULT_STRIP } from './mix/strip.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The channel strips (#88) on real SuperCollider (SC_INTEGRATION=1,
 * BlackHole 16ch): level, pan, mute and solo change what the mix carries, and
 * survive a CmdPeriod. Sound: one subtractive voice at velocity 40
 * (amp ≈ 0.09) at a time, through its strip at 0 dB or below.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: reads a strip node's controls without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer
const A3 = 57

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-strip-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterEach(() => {
  for (const engine of ENGINE_IDS) rack.setStrip(engine, DEFAULT_STRIP)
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

/** A strip node's control, from `/s_get`. */
async function controlOf(nodeId: number, name: string): Promise<number> {
  const reply = await probe.request(
    { address: '/s_get', args: [nodeId, name] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  return reply.args[2]?.value as number
}

/**
 * One second of the mix with A3 held on the subtractive engine from the moment
 * it starts: the whole-take analysis and each channel's RMS in dB.
 */
async function heldTake(name: string) {
  // Every control change reaches scsynth first. The strip's 20 ms lag is 2 % of
  // the take: well inside every tolerance below.
  await probe.sync()
  const source = `strip-${name}`
  const { path, analysis } = await session.record({
    seconds: 1,
    name,
    onStarted: () => {
      rack.noteOn(A3, 40, source)
    },
  })
  rack.noteOff(A3, source)
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  const bytes = await readFile(path)
  const [left = -Infinity, right = -Infinity] = channelRmsDb(
    decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
  )
  return { analysis, left, right }
}

describe('channel strips shape the mix (#88, real SuperCollider)', () => {
  it('level: −12 dB on the strip takes 12 dB off the take', async () => {
    const unity = await heldTake('strip-unity')
    expect(unity.analysis.silent).toBe(false)
    rack.setStrip('subtractive', { levelDb: -12 })
    const down = await heldTake('strip-minus-12')
    expect(unity.analysis.rmsDb - down.analysis.rmsDb).toBeGreaterThan(10.5)
    expect(unity.analysis.rmsDb - down.analysis.rmsDb).toBeLessThan(13.5)
  })

  it('pan: hard left silences the right channel and keeps the left at unity, and the reverse', async () => {
    const centre = await heldTake('strip-centre')
    rack.setStrip('subtractive', { pan: -1 })
    const left = await heldTake('strip-left')
    expect(left.left).toBeGreaterThan(centre.left - 1)
    expect(left.right).toBeLessThan(left.left - 40)
    rack.setStrip('subtractive', { pan: 1 })
    const right = await heldTake('strip-right')
    expect(right.right).toBeGreaterThan(centre.right - 1)
    expect(right.left).toBeLessThan(right.right - 40)
  })

  it('mute silences the engine, and unmuting brings it back', async () => {
    rack.setStrip('subtractive', { mute: true })
    expect((await heldTake('strip-muted')).analysis.silent).toBe(true)
    rack.setStrip('subtractive', { mute: false })
    expect((await heldTake('strip-unmuted')).analysis.silent).toBe(false)
  })

  it('solo on another engine silences this one; soloing this one too brings it back', async () => {
    rack.setStrip('fm', { solo: true })
    expect((await heldTake('strip-other-solo')).analysis.silent).toBe(true)
    rack.setStrip('subtractive', { solo: true })
    expect((await heldTake('strip-own-solo')).analysis.silent).toBe(false)
  })

  it("meters (#96): a held note on one engine moves that strip's meter in the master's frame, stereo, and no other's", async () => {
    const frames: MeterFrame[] = []
    const onMeter = (frame: MeterFrame) => frames.push(frame)
    session.on('meter', onMeter)
    const source = 'strip-meter'
    try {
      await probe.sync()
      frames.length = 0
      rack.noteOn(A3, 40, source)
      await new Promise((resolve) => setTimeout(resolve, 400))
      rack.noteOff(A3, source)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
    } finally {
      session.off('meter', onMeter)
    }
    const withStrips = frames.filter((frame) => frame.strips !== undefined)
    expect(withStrips.length).toBeGreaterThan(3)
    // Every strip and the three returns report under their own ids: a frame holds them all, stereo each.
    const last = withStrips[withStrips.length - 1]?.strips ?? []
    expect(last).toHaveLength(RETURN_METER_IDS.drive + 1)
    for (const meter of last) expect(meter.peaks).toHaveLength(2)
    const loudest = (index: number) =>
      Math.max(
        0,
        ...withStrips.map((frame) => Math.max(0, ...(frame.strips?.[index]?.peaks ?? []))),
      )
    const subtractive = ENGINE_IDS.indexOf('subtractive')
    const fm = ENGINE_IDS.indexOf('fm')
    expect(loudest(subtractive)).toBeGreaterThan(0.01)
    expect(loudest(fm)).toBe(0)
    expect(loudest(RETURN_METER_IDS.reverb)).toBe(0)
    // Stereo: both channels of the held strip report.
    const stereo = withStrips.find((frame) => (frame.strips?.[subtractive]?.peaks[0] ?? 0) > 0.01)
    expect(stereo?.strips?.[subtractive]?.peaks).toHaveLength(2)
    expect(stereo?.strips?.[subtractive]?.rms).toHaveLength(2)
  })

  it('survives a CmdPeriod: the rebuilt strip nodes get the state back', async () => {
    rack.setStrip('subtractive', { mute: true })
    rack.setStrip('fm', { levelDb: -12, pan: 0.5 })
    // stopAll resolves once the rebuilt tree's /usyn/master is in; the rack sent
    // every strip, synchronously, on that same 'master' event.
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    await probe.sync()
    expect(await controlOf(stripNodeId('subtractive'), 'on')).toBe(0)
    expect(await controlOf(stripNodeId('fm'), 'levelDb')).toBe(-12)
    expect(await controlOf(stripNodeId('fm'), 'pan')).toBe(0.5)
    expect((await heldTake('strip-muted-after-cmdperiod')).analysis.silent).toBe(true)
    rack.setStrip('subtractive', { mute: false })
    expect((await heldTake('strip-after-cmdperiod')).analysis.silent).toBe(false)
  })
})
