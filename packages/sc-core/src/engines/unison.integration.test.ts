import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decodeWav } from '../audio/wav.js'
import { OscUdpPort } from '../osc/udp.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { type EngineId, getEngine } from './catalog.js'
import { MAX_UNISON } from './defs/unison.js'
import { EngineRack, type RackVoice } from './rack.js'

/**
 * Unison (#140) on real SuperCollider (SC_INTEGRATION=1): the subtractive and
 * wavetable engines' one-def-per-count stacks. One session for the file.
 * Sound: one voice at velocity 64 at a time, but for the CPU measurement's
 * sixteen at velocity 20.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
let probeSocket: OscUdpPort
let probe: ScServer

const UNISON_ENGINES = ['subtractive', 'wavetable'] as const satisfies readonly EngineId[]
const A3 = 57

/** Steady and bright, so the level and the width are the stack's alone. */
const STEADY: Readonly<Record<(typeof UNISON_ENGINES)[number], Record<string, number>>> = {
  subtractive: {
    shape: 0,
    sub: 0,
    noise: 0,
    cutoff: 18_000,
    res: 0,
    envAmt: 0,
    keyTrack: 0,
    attack: 0.005,
    decay: 0.05,
    sustain: 1,
    release: 0.05,
    level: 0,
  },
  wavetable: {
    position: 0.6,
    cutoff: 18_000,
    res: 0,
    lfoDepth: 0,
    attack: 0.005,
    decay: 0.05,
    sustain: 1,
    release: 0.05,
    level: 0,
  },
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-unison-'))
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  await playable()
})

afterAll(async () => {
  rack.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

/** Resolves once both engines can play (the wavetable's tables are built). */
function playable(timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const blocked = () => UNISON_ENGINES.map((id) => rack.snapshot().unavailable[id]).find(Boolean)
    const check = () => {
      if (session.state !== 'ready' || blocked() !== undefined) return
      clearTimeout(timer)
      rack.off('state', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('state', check)
      reject(new Error(`unison engines never playable: ${blocked()}`))
    }, timeoutMs)
    rack.on('state', check)
    check()
  })
}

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

interface Heard {
  /** RMS of the two channels' mean (what stays in mono) and of their half difference. */
  readonly mid: number
  readonly side: number
  readonly peak: number
}

/** Hold A3 on `engine` with `params`, record two seconds, and measure mid and side. */
async function hear(
  engine: (typeof UNISON_ENGINES)[number],
  name: string,
  params: Record<string, number>,
): Promise<Heard> {
  rack.select(engine)
  rack.setParams({ ...STEADY[engine], ...params })
  const source = `hear:${name}`
  expect(rack.noteOn(A3, 64, source)).not.toBeNull()
  let path: string
  try {
    await probe.sync() // the /s_new reached scsynth before the recorder starts
    path = (await session.record({ seconds: 2, name })).path
  } finally {
    rack.noteOff(A3, source)
    await voicesUntil((voices) => voices.every((voice) => voice.source !== source))
  }
  const bytes = await readFile(path)
  const wav = decodeWav(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  expect(wav.channels).toBe(2)
  let mid = 0
  let side = 0
  let peak = 0
  for (let frame = 0; frame < wav.frames; frame++) {
    const left = wav.samples[frame * 2] as number
    const right = wav.samples[frame * 2 + 1] as number
    mid += ((left + right) / 2) ** 2
    side += ((left - right) / 2) ** 2
    peak = Math.max(peak, Math.abs(left), Math.abs(right))
  }
  return { mid: Math.sqrt(mid / wav.frames), side: Math.sqrt(side / wav.frames), peak }
}

const db = (ratio: number): number => 20 * Math.log10(ratio)

describe.each(UNISON_ENGINES)('unison on the %s engine (real SuperCollider)', (engine) => {
  it('installs a def for every count', () => {
    expect(session.synthDefFailures.map((failure) => failure.def)).toEqual([])
    expect(getEngine(engine).params.find((p) => p.id === 'unison')?.max).toBe(MAX_UNISON)
  })

  it('two copies with no spread are the same on both sides, as the engine always was', async () => {
    const heard = await hear(engine, `${engine}-u2`, { unison: 2, spread: 0, detune: 20 })
    expect(heard.mid).toBeGreaterThan(0.01)
    expect(heard.peak).toBeLessThan(0.999)
    expect(heard.side).toBeLessThan(heard.mid * 0.001)
  })

  it('every count sounds, at a level within 3 dB of two copies', async () => {
    const two = await hear(engine, `${engine}-level-2`, { unison: 2, spread: 0, detune: 30 })
    for (const unison of [1, 3, 5, 7]) {
      const heard = await hear(engine, `${engine}-level-${unison}`, {
        unison,
        spread: 0,
        detune: 30,
      })
      const power = Math.hypot(heard.mid, heard.side) / Math.hypot(two.mid, two.side)
      expect(Math.abs(db(power)), `unison ${unison}: ${db(power).toFixed(2)} dB`).toBeLessThan(3)
      expect(heard.peak, `unison ${unison} peak`).toBeLessThan(0.999)
    }
  })

  it('spread opens the stack across the stereo field without changing its level', async () => {
    const narrow = await hear(engine, `${engine}-narrow`, { unison: 7, spread: 0, detune: 30 })
    const wide = await hear(engine, `${engine}-wide`, { unison: 7, spread: 1, detune: 30 })
    expect(narrow.side).toBeLessThan(narrow.mid * 0.001)
    expect(wide.side).toBeGreaterThan(wide.mid * 0.3)
    const power = Math.hypot(wide.mid, wide.side) / Math.hypot(narrow.mid, narrow.side)
    expect(Math.abs(db(power)), `${db(power).toFixed(2)} dB`).toBeLessThan(3)
  })

  it('a single copy ignores spread: it stays in the middle', async () => {
    const heard = await hear(engine, `${engine}-u1`, { unison: 1, spread: 1, detune: 30 })
    expect(heard.side).toBeLessThan(heard.mid * 0.001)
  })

  it('sixteen voices of seven copies leave the server headroom', async () => {
    rack.select(engine)
    rack.setParams({ ...STEADY[engine], unison: MAX_UNISON, spread: 1, detune: 30 })
    const cap = getEngine(engine).voiceCap
    const source = 'cpu'
    const idle = (await session.status()).avgCpu
    for (let i = 0; i < cap; i++) rack.noteOn(36 + i * 3, 20, source)
    try {
      await voicesUntil((voices) => voices.filter((v) => v.state === 'held').length === cap)
      // scsynth's average is a slow one: let it settle on the load.
      await session.record({ seconds: 4, name: `${engine}-cpu` })
      const loaded = (await session.status()).avgCpu
      process.stderr.write(
        `[unison] ${engine}: ${cap} voices × ${MAX_UNISON} copies: ${loaded.toFixed(1)} % avg CPU (idle ${idle.toFixed(1)} %)\n`,
      )
      expect(loaded).toBeLessThan(50)
    } finally {
      for (let i = 0; i < cap; i++) rack.noteOff(36 + i * 3, source)
      await voicesUntil((voices) => voices.every((voice) => voice.source !== source), 10_000)
    }
  })
})
