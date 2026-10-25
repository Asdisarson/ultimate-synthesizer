import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets } from '../audio/spectrum.js'
import { type PitchPoint, pitchTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { EngineRack, type RackVoice } from '../engines/rack.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { PerformanceClock } from './clock.js'

/**
 * The arp on real SuperCollider (SC_INTEGRATION=1, #56): a held C-E-G triad,
 * `up`, 1/16 at 120 BPM, 2 octaves — through the rack's live-note path, the
 * Arpeggiator's lookahead and the #54 bundle scheduler — recorded for 2 s.
 * Every onset must fall 125 ms after the one before, to within 1 ms
 * (scsynth's OffsetOut timing, not Node's timers), and each must sound the
 * note the arp's order says, read from its pitch. Sound: short saw plucks
 * through a low-pass at velocity 40 and −20 dB.
 */

let dir: string
let session: ScSession
const clock = new PerformanceClock()
const rack = new EngineRack({ clock })
let probeSocket: OscUdpPort
let probe: ScServer

const GROUP = engineGroupId('subtractive')
const STEP_MS = 125
const TRIAD = [60, 64, 67]
/** `up` over two octaves, as the arp's cycle (engines/perform/arp.ts). */
const CYCLE = [60, 64, 67, 72, 76, 79]

/** One plain saw through a fixed low-pass: the fundamental is each pluck's strongest partial. */
const PLUCK = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  cutoff: 1500,
  res: 0.1,
  envAmt: 0,
  keyTrack: 0,
  attack: 0.002,
  decay: 0.02,
  sustain: 1,
  release: 0.01,
  level: -20,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-arp-'))
  rack.setParams(PLUCK)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
})

afterAll(async () => {
  rack.dispose()
  clock.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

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
  const values = numericArgs(reply)
  const ids: number[] = []
  for (let i = 3; i + 1 < values.length; i += 2) {
    if (values[i + 1] === -1) ids.push(values[i] as number)
  }
  return ids
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function wavAt(path: string): Promise<WavData> {
  const buf = await readFile(path)
  return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

/** The MIDI note sounding 15-45 ms after `onset` (s): the median of the pitch frames there. */
function noteAt(pitch: readonly PitchPoint[], onset: number): number | null {
  const hz = pitch
    .filter((p) => p.hz !== null && p.t >= onset + 0.015 && p.t <= onset + 0.045)
    .map((p) => p.hz as number)
    .sort((a, b) => a - b)
  const median = hz[Math.floor(hz.length / 2)]
  return median === undefined ? null : Math.round(69 + 12 * Math.log2(median / 440))
}

describe('the arp on real SuperCollider (#56)', () => {
  it('a held C-E-G, up, 1/16 at 120 BPM, 2 octaves: onsets 125 ms apart within 1 ms, in arp order', async () => {
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    rack.setArpSettings({ on: true, mode: 'up', octaves: 2, division: '1/16', gate: 0.5 })
    let pressedAt = 0
    const { path } = await session.record({
      seconds: 2,
      name: 'arp-up-2-octaves',
      onStarted: () => {
        pressedAt = performance.now()
        for (const note of TRIAD) rack.noteOn(note, 40, 'kbd')
      },
    })
    for (const note of TRIAD) rack.noteOff(note, 'kbd')
    const wav = await wavAt(path)
    const onsets = envelopeOnsets(wav)
    const seen = `onsets (ms) ${onsets.map((t) => (t * 1000).toFixed(3)).join(', ')}`

    // Two seconds from the first press: 15 or 16 steps fit (the recorder starts a little earlier).
    expect(onsets.length, seen).toBeGreaterThanOrEqual(14)
    expect(pressedAt).toBeGreaterThan(0)
    const spacings = onsets.slice(1).map((t, k) => (t - (onsets[k] as number)) * 1000)
    for (const spacing of spacings) expect(Math.abs(spacing - STEP_MS), seen).toBeLessThan(1)

    const pitch = pitchTrack(wav)
    // The last onset may be cut by the end of the recording: read the ones before it.
    const heard = onsets.slice(0, -1).map((onset) => noteAt(pitch, onset))
    const expected = heard.map((_, k) => CYCLE[k % CYCLE.length])
    expect(heard, seen).toEqual(expected)

    // Keys up: the arp stops at its next step, every step ends by its gate.
    await voicesUntil((voices) => voices.length === 0)
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('Panic (CmdPeriod) stops a latched arp at once: nothing more plays, nothing is left', async () => {
    rack.setArpSettings({ on: true, latch: true, division: '1/32', gate: 1 })
    for (const note of TRIAD) rack.noteOn(note, 40, 'kbd')
    for (const note of TRIAD) rack.noteOff(note, 'kbd')
    await sleep(300)
    expect(rack.snapshot().voices.length).toBeGreaterThan(0)
    // A plain CmdPeriod, as any eval can send it: sclang's /usyn/cmdperiod stops the arp.
    await session.stopAll()
    await sleep(400)
    expect(await synthsIn(GROUP)).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
    rack.setArpSettings({ on: false, latch: false, division: '1/16', gate: 0.5 })
  })
})
