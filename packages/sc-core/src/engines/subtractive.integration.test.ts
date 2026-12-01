import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { WavAnalysis } from '../audio/analyze.js'
import { fft } from '../audio/fft.js'
import { decodeWav } from '../audio/wav.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { isPidAlive, ScSession } from '../session.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * The subtractive engine played through the EngineRack on real SuperCollider
 * (SC_INTEGRATION=1). One boot for the file; the rack is built — and its knobs
 * set — before SC is up, then attached. Sound: one voice at velocity 64
 * (amp ≈ 0.15) at a time, plus a −40 dB, velocity-20 cluster for the cap test.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client: answers /g_queryTree and /sync without touching the session. */
let probeSocket: OscUdpPort
let probe: ScServer

const GROUP = engineGroupId('subtractive')
const A3 = 57

/** A plain, steady patch: one saw pair, no sub/noise/detune, a fixed filter, full sustain. */
const STEADY = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  cutoff: 2000,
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
  dir = await mkdtemp(join(tmpdir(), 'usyn-rack-'))
  // Knobs work while SC is off: the patch is set before there is any session.
  rack.setParams(STEADY)
  session = await ScSession.create({
    runDir: join(dir, 'run'),
    audioDir: join(dir, 'audio'),
  })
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

/** Resolves with the rack's voices once `done` holds — re-checked on every `voices` event. */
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

/** The synth node ids inside `group`, from `/g_queryTree`. */
async function synthsIn(group: number): Promise<number[]> {
  const reply = await probe.request(
    { address: '/g_queryTree', args: [group, 0] },
    '/g_queryTree.reply',
    3000,
    (r) => r.args[1]?.value === group,
  )
  // [flag, group, n, (childId, childCount)…] — synths report a child count of −1.
  const values = numericArgs(reply)
  const ids: number[] = []
  for (let i = 3; i + 1 < values.length; i += 2) {
    if (values[i + 1] === -1) ids.push(values[i] as number)
  }
  return ids
}

/** Resolves once scsynth's `/n_end` for `nodeId` reaches the session; rejects after `ms`. */
function nodeEnded(nodeId: number, ms = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.off('nodeEnd', onEnd)
      reject(new Error(`no /n_end for node ${nodeId} within ${ms} ms`))
    }, ms)
    const onEnd = (id: number) => {
      if (id !== nodeId) return
      clearTimeout(timer)
      session.off('nodeEnd', onEnd)
      resolve()
    }
    session.on('nodeEnd', onEnd)
  })
}

/** Hold A3 at velocity 64 (amp ≈ 0.15) on `source` while `body` runs, then release it and wait for its /n_end. */
async function holding<T>(source: string, body: () => Promise<T>): Promise<T> {
  expect(rack.noteOn(A3, 64, source)).not.toBeNull()
  try {
    return await body()
  } finally {
    rack.noteOff(A3, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  }
}

/** One second of the master output. */
async function take(name: string): Promise<WavAnalysis> {
  // scsynth handles commands in arrival order, so a probe round trip proves the
  // rack's /n_set is in place before the recorder (via sclang) starts.
  await probe.sync()
  const { analysis } = await session.record({ seconds: 1, name })
  return analysis
}

const within = (actual: number | null | undefined, expected: number, tolerance: number) => {
  expect(actual).not.toBeNull()
  expect(actual).toBeDefined()
  expect(Math.abs((actual as number) - expected) / expected).toBeLessThanOrEqual(tolerance)
}

describe('the subtractive engine through the EngineRack (real SuperCollider)', () => {
  it('attaches to the booted session with the knobs set while SC was off', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
    const { params, unavailable } = rack.snapshot()
    expect(params.subtractive).toMatchObject(STEADY)
    expect(unavailable.subtractive).toBeUndefined()
  })

  it('20 notes → at most 16 synths: the 4 oldest are stolen and end in their 20 ms forced release', async () => {
    // A 3 s release: a steal that fell back to the envelope's own release
    // (a gate latch that clamped the negative gate) would take 3 s to end.
    rack.setParams({ level: -40, release: 3 })
    try {
      const nodeIds: number[] = []
      for (let i = 0; i < 20; i++) {
        const nodeId = rack.noteOn(48 + i, 20, 'cap')
        expect(nodeId).not.toBeNull()
        nodeIds.push(nodeId as number)
      }
      await Promise.all(nodeIds.slice(0, 4).map((nodeId) => nodeEnded(nodeId, 1000)))
      // The stolen voices' 20 ms forced release ends in /n_end; then 16 are left, all held.
      const voices = await voicesUntil(
        (current) => current.length === 16 && current.every((voice) => voice.state === 'held'),
      )
      expect(voices.map((voice) => voice.note)).toEqual(
        Array.from({ length: 16 }, (_, i) => 52 + i),
      )
      const synths = await synthsIn(GROUP)
      expect(synths.length).toBeLessThanOrEqual(16)
      expect([...synths].sort()).toEqual(voices.map((voice) => voice.nodeId).sort())
    } finally {
      rack.setParams({ level: 0, release: STEADY.release })
    }
  })

  it('stopAll empties the voices through /n_end, and the next note sounds', async () => {
    expect(rack.snapshot().voices.length).toBeGreaterThan(0) // the cap test's 16 are still held
    await session.stopAll()
    await voicesUntil((voices) => voices.length === 0)
    expect(await synthsIn(GROUP)).toEqual([])

    let nodeId: number | null = null
    const { analysis } = await session.record({
      seconds: 1,
      name: 'rack-after-stopall',
      onStarted: () => {
        nodeId = rack.noteOn(A3, 64, 'after-stop')
      },
    })
    rack.noteOff(A3, 'after-stop')
    await voicesUntil((voices) => voices.length === 0)
    expect(nodeId).not.toBeNull()
    expect(analysis.silent).toBe(false)
    expect(analysis.rmsDb).toBeGreaterThan(-40)
    expect(analysis.clipped).toBe(false)
  })

  it('master at −30 dB lowers the engine’s RMS by ≥ 20 dB: the voices run before the master', async () => {
    const [loud, quiet] = await holding('master', async () => {
      const unity = await take('rack-master-0db')
      session.setMasterVolume(-30)
      try {
        return [unity, await take('rack-master-30db')]
      } finally {
        session.setMasterVolume(0)
      }
    })
    expect(loud.silent).toBe(false)
    expect(quiet.silent).toBe(false)
    expect(loud.rmsDb - quiet.rmsDb).toBeGreaterThanOrEqual(20)
  })

  it('+2 st of bend moves A3 from 220 Hz to 246.9 Hz (±3%)', async () => {
    const [flat, bent] = await holding('bend', async () => {
      const unbent = await take('rack-bend-0')
      rack.bend(1) // normalized: × bendRange 2 st, on the engine group
      try {
        return [unbent, await take('rack-bend-2st')]
      } finally {
        rack.bend(0)
      }
    })
    within(flat.f0Hz, midiToFreq(A3), 0.03)
    within(bent.f0Hz, midiToFreq(A3 + 2), 0.03)
    expect(midiToFreq(A3 + 2)).toBeCloseTo(246.94, 1)
  })

  it('cutoff 300 vs 6000 Hz: the spectral centroid rises ≥ 2×', async () => {
    rack.setParams({ cutoff: 300 })
    const [dark, bright] = await holding('cutoff', async () => {
      const low = await take('rack-cutoff-300')
      rack.setParams({ cutoff: 6000 }) // retunes the sounding voice through its group
      return [low, await take('rack-cutoff-6000')]
    })
    rack.setParams({ cutoff: STEADY.cutoff })
    const darkCentroid = dark.spectrum?.centroidHz as number
    const brightCentroid = bright.spectrum?.centroidHz as number
    expect(darkCentroid).toBeGreaterThan(0)
    expect(brightCentroid / darkCentroid).toBeGreaterThanOrEqual(2)
  })

  it('execute playNotes with capture records the phrase and hears its pitch', async () => {
    const { played, state } = await rack.execute({
      op: 'playNotes',
      notes: [{ note: A3, velocity: 64, start: 0, duration: 1 }],
      capture: true,
    })
    expect(played?.engine).toBe('subtractive')
    const analysis = played?.recording?.analysis
    expect(analysis?.silent).toBe(false)
    expect(analysis?.clipped).toBe(false)
    within(analysis?.f0Hz, midiToFreq(A3), 0.03)
    // The phrase's own source released its note; the voice ends on its own.
    expect(state.voices.every((voice) => voice.state !== 'held')).toBe(true)
    await voicesUntil((voices) => voices.length === 0)
  })

  // A release that reaches scsynth before the synth's first block (same OSC
  // perform as its /s_new) must still end the voice: no gate-0 synth that never
  // opens its envelope, never frees, and stays tracked as 'released' for good.
  it('a noteOff in the same tick as its noteOn still ends the voice: /n_end within 2 s, no voice left', async () => {
    const nodeId = rack.noteOn(A3, 64, 'tap')
    rack.noteOff(A3, 'tap')
    expect(nodeId).not.toBeNull()
    await nodeEnded(nodeId as number)
    expect(rack.snapshot().voices).toEqual([])
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('playNotes with a 1 ms note ends its voice too: /n_end within 2 s, no voice left', async () => {
    const sNew = vi.spyOn(session, 'sNew')
    try {
      // The phrase's 0 s note-on is sent before execute's first await.
      const execution = rack.execute({
        op: 'playNotes',
        notes: [{ note: A3, velocity: 64, start: 0, duration: 0.001 }],
      })
      const spawned = sNew.mock.calls.map((call) => call[1])
      expect(spawned).toHaveLength(1)
      const ended = nodeEnded(spawned[0] as number)
      await execution
      await ended
    } finally {
      sNew.mockRestore()
    }
    expect(rack.snapshot().voices).toEqual([])
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('17 same-tick taps on a 16-voice engine: every voice ends, the stolen one included — no zombie fills the cap', async () => {
    rack.setParams({ level: -40 })
    try {
      const ended: Promise<void>[] = []
      for (let i = 0; i < 17; i++) {
        const nodeId = rack.noteOn(48 + i, 20, 'taps')
        rack.noteOff(48 + i, 'taps')
        expect(nodeId).not.toBeNull()
        ended.push(nodeEnded(nodeId as number))
      }
      await Promise.all(ended)
    } finally {
      rack.setParams({ level: 0 })
    }
    expect(rack.snapshot().voices).toEqual([])
    expect(await synthsIn(GROUP)).toEqual([])
    // A normal note after the taps still spawns, and ends on its release.
    const nodeId = rack.noteOn(A3, 64, 'after-taps')
    expect(nodeId).not.toBeNull()
    await probe.sync()
    rack.noteOff(A3, 'after-taps')
    await nodeEnded(nodeId as number)
    expect(rack.snapshot().voices).toEqual([])
  })

  it('detaching with a note held releases it on the live scsynth: no stuck synth', async () => {
    const nodeId = rack.noteOn(A3, 64, 'detach')
    expect(nodeId).not.toBeNull()
    await probe.sync()
    expect(await synthsIn(GROUP)).toEqual([nodeId])
    // Detached, the rack no longer hears this session's /n_end — listen to the session itself.
    const ended = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.off('nodeEnd', onEnd)
        reject(new Error(`node ${nodeId} still sounding after detach`))
      }, 3000)
      const onEnd = (id: number) => {
        if (id !== nodeId) return
        clearTimeout(timer)
        session.off('nodeEnd', onEnd)
        resolve()
      }
      session.on('nodeEnd', onEnd)
    })
    rack.detach()
    await ended
    expect(await synthsIn(GROUP)).toEqual([])
    rack.attach(session) // back on the same session: it plays again
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
  })

  it('hard sync (#197): the note stays the note, the tone is brighter, and the envelope sweeps it', async () => {
    const open = { ...STEADY, cutoff: 18000, res: 0 }
    // The plain saw, then the same note with the slave two and a half times faster: same f0, more on top.
    rack.setParams({ ...open, sync: 0 })
    const plain = await holding('sync-off', () => take('sync-off'))
    // 2.5, not a whole number: there a synced saw is just a saw that much higher.
    rack.setParams({ ...open, sync: 1, syncRatio: 2.5, syncEnv: 0 })
    const synced = await holding('sync-on', () => take('sync-on'))
    within(plain.f0Hz, 220, 0.03)
    within(synced.f0Hz, 220, 0.03)
    expect(synced.spectrum?.centroidHz as number).toBeGreaterThan(
      (plain.spectrum?.centroidHz as number) * 1.3,
    )

    // The sweep: the ADSR falls from 1 to 0.25 over half a second, and the slave with it
    // (two octaves at Sync Env 1), so the tone is brighter at the start than later on.
    rack.setParams({ ...open, sync: 1, syncRatio: 2, syncEnv: 1, decay: 0.5, sustain: 0.25 })
    await probe.sync()
    const recording = session.record({ seconds: 1.2, name: 'sync-sweep' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const sweep = await holding('sync-sweep', async () => {
      const { path } = await recording
      const buf = await readFile(path)
      return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    })
    const centroid = (fromSec: number) => {
      const size = 4096
      const start = Math.round(fromSec * sweep.sampleRate)
      const re = new Float64Array(size)
      const im = new Float64Array(size)
      for (let n = 0; n < size; n++) {
        const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / size)
        re[n] = (sweep.samples[(start + n) * sweep.channels] as number) * hann
      }
      fft(re, im)
      let weighted = 0
      let total = 0
      for (let k = 1; k < size / 2; k++) {
        const power = (re[k] as number) ** 2 + (im[k] as number) ** 2
        weighted += power * k
        total += power
      }
      return ((weighted / total) * sweep.sampleRate) / size
    }
    // The note starts 0.2 to 0.35 s into the take (the recorder's own start is not exact):
    // find it, then compare just after it with half a second later.
    let onset = 0
    while (Math.abs(sweep.samples[onset * sweep.channels] as number) < 0.005) onset += 1
    const at = onset / sweep.sampleRate
    expect(centroid(at + 0.02)).toBeGreaterThan(centroid(at + 0.6) * 1.5)
    rack.setParams(STEADY)
  })

  it('disposes cleanly, leaving no SC processes behind', async () => {
    const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    rack.dispose()
    await session.dispose()
    expect(rack.snapshot().voices).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (pids.sclang) expect(isPidAlive(pids.sclang)).toBe(false)
    if (pids.scsynth) expect(isPidAlive(pids.scsynth)).toBe(false)
  })
})
