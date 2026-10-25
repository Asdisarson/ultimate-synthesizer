import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets } from '../audio/spectrum.js'
import { decodeWav } from '../audio/wav.js'
import { EngineRack, type RackVoice } from '../engines/rack.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { LOOKAHEAD_MS, wallClockMs } from './scheduler.js'

/**
 * Scheduled notes on real SuperCollider (SC_INTEGRATION=1, #54): the arp's
 * path — each step's `/s_new` and its release go out LOOKAHEAD_MS ahead as
 * NTP-timetagged bundles, and scsynth plays them on their sample (OffsetOut).
 * Sound: short A3 plucks at velocity 40 and −20 dB (peak around −45 dBFS),
 * under two seconds in all.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()
/** A second scsynth client for `/g_queryTree`, so the session's socket sees only its own traffic. */
let probeSocket: OscUdpPort
let probe: ScServer

const GROUP = engineGroupId('subtractive')
const A3 = 57
const STEP_MS = 100
const STEPS = 8
/** A note's gate time: well inside its step, so each note is silent again before the next. */
const GATE_MS = 40

/** One plain saw, no noise or detune, a fixed filter: every pluck is the same waveform. */
const PLUCK = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  cutoff: 2000,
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
  dir = await mkdtemp(join(tmpdir(), 'usyn-sched-'))
  rack.setParams(PLUCK)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
})

afterAll(async () => {
  rack.dispose()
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

describe('scheduled notes on real SuperCollider (#54)', () => {
  it(`${STEPS} notes ${STEP_MS} ms apart, each sent ${LOOKAHEAD_MS} ms ahead, start ${STEP_MS} ms apart to within 1 ms`, async () => {
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    /** How far ahead of its time each step actually went out. */
    const leads: number[] = []
    const timers: NodeJS.Timeout[] = []
    const startSteps = () => {
      const first = wallClockMs() + 200
      for (let k = 0; k < STEPS; k++) {
        const at = first + k * STEP_MS
        // The arp's loop: a timer per step, firing LOOKAHEAD_MS before it.
        timers.push(
          setTimeout(
            () => {
              leads.push(at - wallClockMs())
              rack.scheduleNoteOn('subtractive', A3, 40, 'arp', at)
              // Released while still pending: scheduled at its own time, after the start.
              rack.scheduleNoteOff('subtractive', A3, 'arp', at + GATE_MS)
            },
            Math.max(0, at - LOOKAHEAD_MS - wallClockMs()),
          ),
        )
      }
    }
    try {
      const { path } = await session.record({
        seconds: (200 + STEPS * STEP_MS + 300) / 1000,
        name: 'scheduled-steps',
        onStarted: startSteps,
      })
      const buf = await readFile(path)
      const onsets = envelopeOnsets(
        decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)),
      )

      expect(leads).toHaveLength(STEPS)
      // Each bundle left well ahead of the ~25 ms late floor — the timing below is scsynth's, not the timers'.
      for (const lead of leads) expect(lead).toBeGreaterThan(25)
      const seen = `onsets (ms) ${onsets.map((t) => (t * 1000).toFixed(3)).join(', ')}`
      expect(onsets, seen).toHaveLength(STEPS)
      const spacings = onsets.slice(1).map((t, k) => (t - (onsets[k] as number)) * 1000)
      for (const spacing of spacings) expect(Math.abs(spacing - STEP_MS), seen).toBeLessThan(1)
      // Not bunched: a late bundle plays at once, so lateness would pull onsets together.
      expect(Math.min(...spacings)).toBeGreaterThan(STEP_MS - 1)
      expect(((onsets[STEPS - 1] as number) - (onsets[0] as number)) * 1000).toBeCloseTo(
        (STEPS - 1) * STEP_MS,
        0,
      )
    } finally {
      for (const timer of timers) clearTimeout(timer)
    }
    // Every voice, released before its /n_go, still ended: no stuck note.
    await voicesUntil((voices) => voices.length === 0)
    expect(await synthsIn(GROUP)).toEqual([])
  })

  it('CmdPeriod mid-flight: queued notes never play, and the rack forgets them at once', async () => {
    const first = wallClockMs() + 400
    for (let k = 0; k < 4; k++) {
      rack.scheduleNoteOn('subtractive', A3 + k, 40, 'arp', first + k * STEP_MS)
    }
    expect(rack.snapshot().voices.map((voice) => voice.state)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
    ])
    await session.stopAll()
    expect(rack.snapshot().voices).toEqual([])
    // Past every scheduled start: /clearSched dropped them all.
    await sleep(first + 4 * STEP_MS + 100 - wallClockMs())
    expect(await synthsIn(GROUP)).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
  })
})
