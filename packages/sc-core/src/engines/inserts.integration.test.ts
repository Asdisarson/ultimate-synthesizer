import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { levelTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { INSERT_SLOTS, STRIPS_GROUP, stripNodeId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { INSERT_TYPES, type InsertPatch, insertDefName, SHAPER_CURVES } from './mix/inserts.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * The inserts (#90) on real SuperCollider (SC_INTEGRATION=1, BlackHole 16ch):
 * every insert compiles, each changes the sound as it should, and a reorder
 * and bypass under a held note leave no gap, no failure and no stray node.
 * Every type's dry/wet mix blends from dry to wet, and delta listen plays
 * only what an insert adds or takes away (#174).
 * Sound: one subtractive voice at velocity 40 (amp ≈ 0.09); the drive take
 * runs it through 36 dB of saturation at 0 dB out, under the master limiter.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: reads the node tree without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer
const A3 = 57
const ENGINE = 'subtractive'

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-inserts-'))
  rack.setParams({ envAmt: 0, attack: 0.005, sustain: 1, release: 0.05, level: 0, cutoff: 2000 })
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await probe.notify()
})

afterEach(async () => {
  const ended = rack
    .inserts()
    [ENGINE].map((slot, i) => (slot ? i : -1))
    .filter((i) => i >= 0)
  for (const slot of ended) rack.clearInsert(ENGINE, slot)
  await insertNodesSettled([])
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

/** The synth node ids in STRIPS_GROUP with their def names, in order, from `/g_queryTree`. */
async function stripsTree(): Promise<{ node: number; def: string }[]> {
  return probe.synthsIn(STRIPS_GROUP)
}

/** Resolves once the subtractive strip's insert nodes are exactly `defs`, in order (polled by reply). */
async function insertNodesSettled(defs: readonly string[], timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  let seen: string[] = []
  while (performance.now() < deadline) {
    await probe.sync()
    const tree = await stripsTree()
    const strip = tree.findIndex((entry) => entry.node === stripNodeId(ENGINE))
    // Other engines' strips (and their inserts) come before; ours are the run right before its strip.
    const ours: string[] = []
    for (let i = strip - 1; i >= 0 && tree[i]?.def.startsWith('usyn-insert-'); i--) {
      ours.unshift(tree[i]?.def ?? '')
    }
    seen = ours
    if (JSON.stringify(seen) === JSON.stringify(defs)) return
    // Waiting on scsynth's own /n_end of a fading insert: ask again after its
    // next reply (the timer is this poll's cadence, in case the /n_end already came).
    await new Promise<void>((resolve) => {
      const done = () => {
        session.off('nodeEnd', done)
        resolve()
      }
      session.on('nodeEnd', done)
      setTimeout(done, 100).unref()
    })
  }
  throw new Error(`insert nodes ${JSON.stringify(seen)}, wanted ${JSON.stringify(defs)}`)
}

async function wavOf(path: string): Promise<WavData> {
  const bytes = await readFile(path)
  return decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
}

/** RMS in dB of L − R: a centred voice has none; a stereo effect makes some. */
function sideDb(data: WavData): number {
  let sum = 0
  for (let i = 0; i < data.frames; i++) {
    const side = (data.samples[i * data.channels] ?? 0) - (data.samples[i * data.channels + 1] ?? 0)
    sum += side * side
  }
  const rms = Math.sqrt(sum / Math.max(1, data.frames))
  return rms <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(rms)
}

/** One second of the mix with A3 held from the moment it starts. */
async function heldTake(name: string) {
  await probe.sync()
  const source = `inserts-${name}`
  const { path, analysis } = await session.record({
    seconds: 1,
    name,
    onStarted: () => {
      rack.noteOn(A3, 40, source)
    },
  })
  rack.noteOff(A3, source)
  await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  return { analysis, wav: await wavOf(path) }
}

/** A dry take, then one through `patch` in slot 0. */
async function throughInsert(patch: InsertPatch & { type: (typeof INSERT_TYPES)[number] }) {
  const dry = await heldTake(`${patch.type}-dry`)
  rack.setInsert(ENGINE, 0, patch)
  await insertNodesSettled([insertDefName(patch.type)])
  const wet = await heldTake(`${patch.type}-wet`)
  return { dry, wet }
}

const centroid = (take: Awaited<ReturnType<typeof heldTake>>) =>
  take.analysis.spectrum?.centroidHz ?? Number.NaN

describe('inserts on real SuperCollider (#90)', () => {
  it('every insert SynthDef compiles and installs at boot', () => {
    const insertDefs = new Set(INSERT_TYPES.map(insertDefName))
    expect(session.synthDefFailures.filter((failure) => insertDefs.has(failure.def))).toEqual([])
  })

  it('drive: 36 dB of saturation squares the near-sine voice off — its crest factor collapses', async () => {
    rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet } = await throughInsert({
        type: 'drive',
        params: { driveDb: 36, toneHz: 18000, outDb: 0 },
      })
      const crest = (take: typeof dry) => take.analysis.peakDb - take.analysis.rmsDb
      expect(wet.analysis.silent).toBe(false)
      expect(crest(dry)).toBeGreaterThan(2.5)
      expect(crest(wet)).toBeLessThan(crest(dry) - 1.5)
    } finally {
      rack.setParams({ cutoff: 2000 })
    }
  })

  it('eq: a −15 dB high shelf from 1 kHz moves the spectrum down', async () => {
    const { dry, wet } = await throughInsert({ type: 'eq', params: { highDb: -15, highHz: 1000 } })
    expect(centroid(wet)).toBeLessThan(centroid(dry) * 0.75)
  })

  it('compressor: a low threshold at ratio 10 takes level off', async () => {
    const { dry, wet } = await throughInsert({
      type: 'compressor',
      params: { thresholdDb: -40, ratio: 10, attackMs: 1 },
    })
    expect(dry.analysis.rmsDb - wet.analysis.rmsDb).toBeGreaterThan(6)
  })

  it('chorus: the modulated delay spreads the centred voice across the stereo field', async () => {
    const { dry, wet } = await throughInsert({
      type: 'chorus',
      params: { rateHz: 2, depthMs: 5, delayMs: 10, mix: 1 },
    })
    expect(sideDb(dry.wav)).toBeLessThan(-70)
    expect(sideDb(wet.wav)).toBeGreaterThan(-40)
  })

  it('bitcrusher: 6 bits at 4 kHz fold noise and images up the spectrum', async () => {
    // At 3 bits the step (0.25) passes the voice's whole swing (≈ 0.09): silence.
    const { dry, wet } = await throughInsert({
      type: 'bitcrusher',
      params: { bits: 6, rateHz: 4000, mix: 1 },
    })
    expect(wet.analysis.silent).toBe(false)
    expect(centroid(wet)).toBeGreaterThan(centroid(dry) * 1.2)
  })

  it('phaser: its stereo sweep makes the centred voice differ left and right', async () => {
    const { dry, wet } = await throughInsert({
      type: 'phaser',
      params: { rateHz: 1, depth: 1, feedback: 0.7, mix: 0.5 },
    })
    expect(sideDb(dry.wav)).toBeLessThan(-70)
    expect(sideDb(wet.wav)).toBeGreaterThan(-50)
  })

  it('autofilter: a 300 Hz resonant low-pass moves the spectrum down', async () => {
    const { dry, wet } = await throughInsert({
      type: 'autofilter',
      params: { cutoffHz: 300, depthOct: 0, resonance: 0, mix: 1 },
    })
    expect(centroid(wet)).toBeLessThan(centroid(dry) * 0.6)
  })

  it('tape: a 1 kHz warmth darkens it', async () => {
    const { dry, wet } = await throughInsert({
      type: 'tape',
      params: { driveDb: 0, warmthHz: 1000, wow: 0, outDb: 0 },
    })
    expect(centroid(wet)).toBeLessThan(centroid(dry) * 0.75)
  })

  it('gate: closed above the voice’s level it silences it; open below, it lets it through', async () => {
    const { dry, wet } = await throughInsert({ type: 'gate', params: { thresholdDb: -6 } })
    expect(dry.analysis.silent).toBe(false)
    expect(wet.analysis.silent).toBe(true)
    rack.setInsert(ENGINE, 0, { params: { thresholdDb: -70 } })
    expect((await heldTake('gate-open')).analysis.silent).toBe(false)
  })

  it('shaper: each of the five curves adds its own harmonics to a near-sine voice, with no DC left (#140)', async () => {
    rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet } = await throughInsert({
        type: 'shaper',
        params: { driveDb: 40, curve: 0, bias: 0, toneHz: 18000, outDb: -12 },
      })
      const takes = [wet]
      for (let curve = 1; curve < SHAPER_CURVES.length; curve++) {
        rack.setInsert(ENGINE, 0, { params: { curve } })
        takes.push(await heldTake(`shaper-${SHAPER_CURVES[curve]}`))
      }
      const prints = takes.map(
        (take, curve) =>
          `${SHAPER_CURVES[curve]} ${centroid(take).toFixed(0)} Hz ${take.analysis.rmsDb.toFixed(1)} dB`,
      )
      const heard = `dry ${centroid(dry).toFixed(0)} Hz | ${prints.join(' | ')}`
      for (const [curve, take] of takes.entries()) {
        const name = `${SHAPER_CURVES[curve]} (${heard})`
        expect(take.analysis.silent, name).toBe(false)
        expect(take.analysis.clipped, name).toBe(false)
        expect(centroid(take), name).toBeGreaterThan(centroid(dry) * 1.05)
      }
      // No two curves leave the same spectrum and level.
      expect(new Set(prints.map((print) => print.split(' ').slice(1).join(' '))).size, heard).toBe(
        SHAPER_CURVES.length,
      )

      // The rectifier with a bias is all DC before LeakDC: none of it reaches the mix.
      rack.setInsert(ENGINE, 0, { params: { curve: 1, bias: 0.5 } })
      const biased = await heldTake('shaper-biased')
      let sum = 0
      for (const sample of biased.wav.samples) sum += sample
      expect(Math.abs(sum / biased.wav.samples.length)).toBeLessThan(0.01)
      expect(biased.analysis.silent).toBe(false)
    } finally {
      rack.setParams({ cutoff: 2000 })
    }
  })

  it('reorder and bypass under a held note: no gap, no failure, no stray node', async () => {
    const failures: string[] = []
    const onPost = (line: string) => {
      if (/FAILURE|not found/i.test(line)) failures.push(line)
    }
    session.on('post', onPost)
    try {
      rack.setInsert(ENGINE, 0, { type: 'drive', params: { driveDb: 6, outDb: 0 } })
      rack.setInsert(ENGINE, 1, { type: 'eq', params: { lowDb: 3 } })
      rack.setInsert(ENGINE, 2, { type: 'chorus' })
      await insertNodesSettled(['usyn-insert-drive', 'usyn-insert-eq', 'usyn-insert-chorus'])
      await probe.sync()
      const source = 'inserts-held'
      const step = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      const { path } = await session.record({
        seconds: 2,
        name: 'inserts-reorder-bypass',
        onStarted: () => {
          rack.noteOn(A3, 40, source)
          // Moves spread over the take, while the note holds.
          void (async () => {
            await step(300)
            rack.moveInsert(ENGINE, 2, 0)
            await step(300)
            rack.setInsert(ENGINE, 1, { bypass: true })
            await step(300)
            rack.moveInsert(ENGINE, 0, 3)
            await step(300)
            rack.setInsert(ENGINE, 0, { bypass: false })
            rack.setInsert(ENGINE, 1, { type: 'tape' })
            await step(300)
            rack.clearInsert(ENGINE, 3)
          })()
        },
      })
      rack.noteOff(A3, source)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source))

      // [drive, eq, chorus] → chorus first → drive (slot 1) bypassed → chorus to
      // the end → drive back on, eq replaced by tape → the chorus (slot 3) cleared.
      expect(rack.inserts()[ENGINE].map((slot) => slot?.type ?? null)).toEqual([
        'drive',
        'tape',
        null,
        null,
      ])
      expect(rack.inserts()[ENGINE][0]?.bypass).toBe(false)
      await insertNodesSettled(['usyn-insert-drive', 'usyn-insert-tape'])
      // No gap: every 50 ms of the held note sounds (skipping the onset and the release).
      const levels = levelTrack(await wavOf(path), 0.05).slice(1, -2)
      expect(Math.min(...levels.map((point) => point.db))).toBeGreaterThan(-60)
      expect(failures).toEqual([])
      expect(INSERT_SLOTS).toBe(4)
    } finally {
      session.off('post', onPost)
    }
  })

  it('survives a CmdPeriod: the rebuilt tree gets the chain back, in order', async () => {
    rack.setInsert(ENGINE, 0, { type: 'gate', params: { thresholdDb: -6 } })
    rack.setInsert(ENGINE, 1, { type: 'eq' })
    await insertNodesSettled(['usyn-insert-gate', 'usyn-insert-eq'])
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    await insertNodesSettled(['usyn-insert-gate', 'usyn-insert-eq'])
    expect((await heldTake('gate-after-cmdperiod')).analysis.silent).toBe(true)
    expect(numericArgs).toBeDefined()
  })
})

type Take = Awaited<ReturnType<typeof heldTake>>
const crest = (take: Take) => take.analysis.peakDb - take.analysis.rmsDb

/**
 * Each type at settings that make it plain (the takes above), and how its
 * fully wet take differs from the dry one. The drive and the shaper play the
 * near-sine voice (cutoff 300 Hz): their harmonics are what they add.
 */
const BLENDS: readonly {
  type: (typeof INSERT_TYPES)[number]
  params: Record<string, number>
  dark?: boolean
  wet: (dry: Take, wet: Take) => boolean
}[] = [
  {
    type: 'drive',
    params: { driveDb: 36, toneHz: 18000, outDb: 0 },
    dark: true,
    wet: (dry, wet) => crest(wet) < crest(dry) - 1.5,
  },
  {
    type: 'eq',
    params: { highDb: -15, highHz: 1000 },
    wet: (dry, wet) => centroid(wet) < centroid(dry) * 0.75,
  },
  {
    type: 'compressor',
    params: { thresholdDb: -40, ratio: 10, attackMs: 1 },
    wet: (dry, wet) => dry.analysis.rmsDb - wet.analysis.rmsDb > 6,
  },
  {
    type: 'chorus',
    params: { rateHz: 2, depthMs: 5, delayMs: 10 },
    wet: (_dry, wet) => sideDb(wet.wav) > -40,
  },
  {
    type: 'bitcrusher',
    params: { bits: 6, rateHz: 4000 },
    wet: (dry, wet) => centroid(wet) > centroid(dry) * 1.2,
  },
  {
    type: 'phaser',
    params: { rateHz: 1, depth: 1, feedback: 0.7 },
    wet: (_dry, wet) => sideDb(wet.wav) > -50,
  },
  {
    type: 'autofilter',
    params: { cutoffHz: 300, depthOct: 0, resonance: 0 },
    wet: (dry, wet) => centroid(wet) < centroid(dry) * 0.6,
  },
  {
    type: 'tape',
    params: { driveDb: 0, warmthHz: 1000, wow: 0, outDb: 0 },
    wet: (dry, wet) => centroid(wet) < centroid(dry) * 0.75,
  },
  { type: 'gate', params: { thresholdDb: -6 }, wet: (_dry, wet) => wet.analysis.silent },
  {
    type: 'shaper',
    params: { driveDb: 40, curve: 0, bias: 0, toneHz: 18000, outDb: -12 },
    dark: true,
    wet: (dry, wet) => centroid(wet) > centroid(dry) * 1.05,
  },
]

/** A take's level, brightness and width, for the failure message. */
const heard = (take: Take) =>
  `${take.analysis.rmsDb.toFixed(1)} dB, ${centroid(take).toFixed(0)} Hz, side ${sideDb(take.wav).toFixed(1)} dB, crest ${crest(take).toFixed(1)} dB`

describe('dry/wet and delta listen on real SuperCollider (#174)', () => {
  it.each(BLENDS)('$type: at mix 0 it is the dry sound, at mix 1 its effect', async (blend) => {
    if (blend.dark) rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet: dryMix } = await throughInsert({
        type: blend.type,
        params: { ...blend.params, mix: 0 },
      })
      rack.setInsert(ENGINE, 0, { params: { mix: 1 } })
      const wet = await heldTake(`${blend.type}-mix1`)
      const what = `dry ${heard(dry)} | mix 0 ${heard(dryMix)} | mix 1 ${heard(wet)}`
      // Mix 0: the dry signal itself — the same level, brightness and centre.
      expect(dryMix.analysis.silent, what).toBe(false)
      expect(Math.abs(dryMix.analysis.rmsDb - dry.analysis.rmsDb), what).toBeLessThan(1)
      expect(centroid(dryMix) / centroid(dry), what).toBeGreaterThan(0.9)
      expect(centroid(dryMix) / centroid(dry), what).toBeLessThan(1.1)
      expect(Math.abs(crest(dryMix) - crest(dry)), what).toBeLessThan(0.75)
      expect(sideDb(dryMix.wav), what).toBeLessThan(-70)
      expect(blend.wet(dry, dryMix), what).toBe(false)
      // Mix 1: the effect, as its own take above shows it.
      expect(blend.wet(dry, wet), what).toBe(true)
    } finally {
      if (blend.dark) rack.setParams({ cutoff: 2000 })
    }
  })

  it('a closed gate at mix 0.5 is the dry at half its level (−6 dB)', async () => {
    const { dry, wet } = await throughInsert({
      type: 'gate',
      params: { thresholdDb: -6, mix: 0.5 },
    })
    expect(wet.analysis.rmsDb - dry.analysis.rmsDb, `${heard(dry)} | ${heard(wet)}`).toBeCloseTo(
      -6.02,
      0,
    )
  })

  it('delta plays what the insert takes away, past the mix: a closed gate’s delta is the whole dry sound', async () => {
    // At mix 0 the gate is inaudible; its delta ignores the mix and plays wet − dry = −dry.
    const { dry } = await throughInsert({ type: 'gate', params: { thresholdDb: -6, mix: 0 } })
    expect(rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } }).delta).toEqual({
      engine: ENGINE,
      slot: 0,
    })
    const delta = await heldTake('gate-delta')
    expect(delta.analysis.silent).toBe(false)
    expect(
      Math.abs(delta.analysis.rmsDb - dry.analysis.rmsDb),
      `${heard(dry)} | ${heard(delta)}`,
    ).toBeLessThan(1)
  })

  it('a flat EQ adds nothing: its delta is all but silent', async () => {
    const { dry } = await throughInsert({ type: 'eq', params: {} })
    rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
    const delta = await heldTake('eq-flat-delta')
    expect(dry.analysis.silent).toBe(false)
    expect(delta.analysis.rmsDb, heard(delta)).toBeLessThan(-60)
  })

  it('the delta of a bypassed insert is silence; unbypassing ends delta, and a plain bypass is the dry', async () => {
    const { dry } = await throughInsert({
      type: 'drive',
      params: { driveDb: 36, toneHz: 18000, outDb: 0 },
    })
    rack.setInsert(ENGINE, 0, { bypass: true })
    rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
    const bypassedDelta = await heldTake('drive-bypassed-delta')
    expect(bypassedDelta.analysis.silent, heard(bypassedDelta)).toBe(true)

    // Unbypassing ends delta (as any bypass change does): the drive itself is heard again.
    rack.setInsert(ENGINE, 0, { bypass: false })
    expect(rack.mixState().delta).toBeNull()
    rack.setInsert(ENGINE, 0, { bypass: true })
    const back = await heldTake('drive-bypassed-after-delta')
    expect(
      Math.abs(back.analysis.rmsDb - dry.analysis.rmsDb),
      `${heard(dry)} | ${heard(back)}`,
    ).toBeLessThan(1)
  })

  it('delta ignores the mix on an insert that adds content: a drive’s delta is the same at mix 0.3 and 1', async () => {
    // The near-sine voice (as the drive take above): what the drive adds is its harmonics.
    rack.setParams({ cutoff: 300 })
    try {
      const { dry, wet } = await throughInsert({
        type: 'drive',
        params: { driveDb: 36, toneHz: 18000, outDb: 0, mix: 1 },
      })
      rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
      const full = await heldTake('drive-delta-mix1')
      rack.mix({ action: 'set', delta: null })
      rack.setInsert(ENGINE, 0, { params: { mix: 0.3 } })
      rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
      const partial = await heldTake('drive-delta-mix03')
      const what = `dry ${heard(dry)} | wet ${heard(wet)} | delta@1 ${heard(full)} | delta@0.3 ${heard(partial)}`
      expect(full.analysis.silent, what).toBe(false)
      expect(Math.abs(partial.analysis.rmsDb - full.analysis.rmsDb), what).toBeLessThan(1)
      // Wet minus dry is the driven signal less a quiet sine: far louder than the dry and
      // squared off (a lower crest), never the dry itself.
      expect(full.analysis.rmsDb - dry.analysis.rmsDb, what).toBeGreaterThan(10)
      expect(crest(dry) - crest(full), what).toBeGreaterThan(2)
    } finally {
      rack.setParams({ cutoff: 2000 })
    }
  })

  it('an insert put in with no mix sounds at its default: a drive at 1, a chorus at 0.5', async () => {
    const drive = { driveDb: 36, toneHz: 18000, outDb: 0 }
    await throughInsert({ type: 'drive', params: drive })
    const unset = await heldTake('drive-mix-unset')
    rack.setInsert(ENGINE, 0, { params: { mix: 1 } })
    const one = await heldTake('drive-mix-one')
    expect(
      Math.abs(unset.analysis.rmsDb - one.analysis.rmsDb),
      `${heard(unset)} | ${heard(one)}`,
    ).toBeLessThan(0.5)
    expect(Math.abs(crest(unset) - crest(one)), `${heard(unset)} | ${heard(one)}`).toBeLessThan(0.5)
    rack.clearInsert(ENGINE, 0)
    await insertNodesSettled([])
    const chorus = { rateHz: 2, depthMs: 5 }
    rack.setInsert(ENGINE, 0, { type: 'chorus', params: chorus })
    await insertNodesSettled(['usyn-insert-chorus'])
    const chorusUnset = await heldTake('chorus-mix-unset')
    rack.setInsert(ENGINE, 0, { params: { mix: 0.5 } })
    const half = await heldTake('chorus-mix-half')
    const what = `${heard(chorusUnset)} | ${heard(half)}`
    expect(Math.abs(chorusUnset.analysis.rmsDb - half.analysis.rmsDb), what).toBeLessThan(1)
    expect(Math.abs(sideDb(chorusUnset.wav) - sideDb(half.wav)), what).toBeLessThan(3)
  })

  it('bypassing, replacing or clearing the insert listened to under a held note ends delta to the dry: never a dropout', async () => {
    const dry = await heldTake('delta-ends-dry-ref')
    rack.setInsert(ENGINE, 0, { type: 'drive', params: { driveDb: 36, toneHz: 18000, outDb: 0 } })
    await insertNodesSettled(['usyn-insert-drive'])
    await probe.sync()
    const source = 'inserts-delta-ends'
    const step = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const ends: string[] = []
    const listen = () => rack.mix({ action: 'set', delta: { engine: ENGINE, slot: 0 } })
    const { path } = await session.record({
      seconds: 2.4,
      name: 'inserts-delta-ends',
      onStarted: () => {
        rack.noteOn(A3, 40, source)
        listen()
        // Each end lands while delta is on, the note holding through all of them.
        void (async () => {
          await step(400)
          rack.setInsert(ENGINE, 0, { bypass: true })
          ends.push(JSON.stringify(rack.mixState().delta))
          await step(300)
          rack.setInsert(ENGINE, 0, { bypass: false })
          listen()
          await step(300)
          // A gate at mix 0 is the dry; its delta, −dry, is never quiet.
          rack.setInsert(ENGINE, 0, { type: 'gate', params: { thresholdDb: -6, mix: 0 } })
          ends.push(JSON.stringify(rack.mixState().delta))
          await step(300)
          listen()
          await step(300)
          rack.clearInsert(ENGINE, 0)
          ends.push(JSON.stringify(rack.mixState().delta))
        })()
      },
    })
    rack.noteOff(A3, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
    expect(ends).toEqual(['null', 'null', 'null'])
    const levels = levelTrack(await wavOf(path), 0.05).slice(1, -2)
    // No 50 ms of the held note goes quiet: an end fades to the dry, never to silence.
    const quietest = Math.min(...levels.map((point) => point.db))
    expect(quietest, `${quietest.toFixed(1)} | ${heard(dry)}`).toBeGreaterThan(
      dry.analysis.rmsDb - 12,
    )
    // After the clear's fade the chain is empty: the dry, at its level.
    const last = levels.slice(-4).map((point) => point.db)
    const lastDb = 10 * Math.log10(last.reduce((sum, db) => sum + 10 ** (db / 10), 0) / last.length)
    expect(
      Math.abs(lastDb - dry.analysis.rmsDb),
      `${lastDb.toFixed(1)} | ${heard(dry)}`,
    ).toBeLessThan(3)
  })
})
