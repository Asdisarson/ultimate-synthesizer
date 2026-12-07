import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets, mixdown } from '../audio/spectrum.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import {
  EMPTY_STEP,
  emptyBank,
  emptyPattern,
  type Pattern,
  type Step,
  type Track,
  withStep,
} from '../engines/index.js'
import { EngineRack } from '../engines/rack.js'
import { ScSession } from '../session.js'
import { PerformanceClock } from './clock.js'

/**
 * The metronome and the count-in on real SuperCollider (SC_INTEGRATION=1,
 * BlackHole 16ch; #133). Two captures of the same take:
 *
 * - what the speakers get: a second recorder (`Recorder(Server.default)` from eval'd
 *   code) adds its synth at the root tail when it starts, after the click group;
 * - what a recording is: `ScSession.record`, whose recorder `/usyn/record` puts in the
 *   recorder's group, before the click group (server/layout.ts, CLICK_GROUP).
 *
 * One track, 1/8 at 120 BPM, a quiet pluck on each second half-beat (250 ms into each
 * second), the metronome at −30 dB. The speakers' capture has the click on every beat
 * and the pluck between (clicks 500 ms apart to within 1 ms, each pluck 250 ms after a
 * click); the recording has the plucks and no click: no onset on any beat, and silence
 * where each click sounded. Then a count-in: record armed, play from a stopped
 * transport, the metronome off: four clicks, and the first step one bar after the first.
 *
 * Each take writes its measured timing to stderr as a `[timing-proof]` line.
 */

let dir: string
let session: ScSession
const clock = new PerformanceClock()
const rack = new EngineRack({ clock })

const CLICK_DB = -30

/** One plain saw through a fixed low-pass, short: a pluck that is silent well before the next beat. */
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
  level: -18,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-metronome-'))
  rack.setParams(PLUCK)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
})

afterEach(() => {
  rack.recordArmed = false
  rack.sequencer.stop()
  rack.setMetronome({ on: false, level: -12 })
  rack.sequencer.setBank(emptyBank())
  rack.sequencer.setPattern(emptyPattern())
})

afterAll(async () => {
  rack.dispose()
  clock.dispose()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ms = (values: readonly number[]) => values.map((v) => v.toFixed(3)).join(', ')

async function wavAt(path: string): Promise<WavData> {
  const buf = await readFile(path)
  return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

/** One line of measured timing per take: appended to the file USYN_TIMING_REPORT names, else stderr. */
function measured(line: string): void {
  const out = process.env.USYN_TIMING_REPORT
  if (out) appendFileSync(out, `[timing-proof] ${line}\n`)
  else console.error(`[timing-proof] ${line}`)
}

const note = (pitch: number): Step => ({
  ...EMPTY_STEP,
  notes: [{ note: pitch, velocity: 100, gate: 0.5 }],
})

function pattern(division: Track['division'], length: number, at: number): Pattern {
  const track = withStep({ length, division, steps: [] }, at, note(60))
  return { tracks: { ...emptyPattern().tracks, subtractive: track } }
}

/** The largest absolute sample of `wav` in [fromMs, toMs) from its start. */
function peakIn(wav: WavData, fromMs: number, toMs: number): number {
  const mono = mixdown(wav)
  const from = Math.max(0, Math.round((fromMs / 1000) * wav.sampleRate))
  const to = Math.min(mono.length, Math.round((toMs / 1000) * wav.sampleRate))
  let peak = 0
  for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(mono[i] as number))
  return peak
}

interface Takes {
  /** The recording: `ScSession.record`'s. */
  readonly recorded: WavData
  /** What the speakers got: a second recorder, at the root tail. */
  readonly heard: WavData
}

/**
 * Record `seconds` both ways at once and start `start` once the session's recorder runs.
 * The speakers' recorder is started first, so its capture holds the whole take.
 */
async function bothTakes(name: string, seconds: number, start: () => void): Promise<Takes> {
  const heardPath = join(session.recordingsDir, `${name}-heard.wav`)
  const started = await session.eval(
    `~usynHeard = Recorder(Server.default); ~usynHeard.record("${heardPath}", 0, 2, nil, ${seconds + 6}); "started"`,
  )
  expect(started.ok, started.error).toBe(true)
  // Its buffer is prepared on the server before the recorder synth starts.
  for (let waited = 0; waited < 5000; waited += 50) {
    const running = await session.eval('~usynHeard.isRecording')
    if (running.result === 'true') break
    await sleep(50)
  }
  const { path } = await session.record({ seconds, name, onStarted: start })
  rack.sequencer.stop()
  await session.eval('~usynHeard.stopRecording; "stopped"')
  await sleep(800)
  return { recorded: await wavAt(path), heard: await wavAt(heardPath) }
}

/** Each onset (ms) after `first`, from the capture's first onset. */
const relative = (onsets: readonly number[], first = onsets[0] as number) =>
  onsets.map((t) => (t - first) * 1000)

describe('the metronome on real SuperCollider (#133)', () => {
  it('the click is on every beat at the output and is not in a recording made at the same time', async () => {
    rack.sequencer.setPattern(pattern('1/8', 4, 1))
    rack.setMetronome({ on: true, level: CLICK_DB })
    const { recorded, heard } = await bothTakes('metronome-beats', 3.2, () => rack.sequencer.play())

    // Heard: a click on every beat (0, 500, 1000, …) and a pluck 250 ms into each second.
    const onsets = envelopeOnsets(heard)
    const times = relative(onsets)
    const seen = `heard onsets (ms from the first) ${ms(times)}`
    const expected = [0, 250, 500, 1000, 1250, 1500, 2000, 2250, 2500]
    expect(onsets.length, seen).toBeGreaterThanOrEqual(expected.length)
    // The clicks (the first of each pair of beats and the one after) against a 500 ms grid from the first.
    const clicks = [0, 2, 3, 5, 6, 8].map((i) => times[i] as number)
    const clickGrid = [0, 500, 1000, 1500, 2000, 2500]
    const clickErrors = clicks.map((t, k) => t - (clickGrid[k] as number))
    // Each pluck sits 250 ms after its click (a pluck's attack crosses the threshold a little later than a click's).
    const plucks = [1, 4, 7].map((i) => (times[i] as number) - (times[i - 1] as number) - 250)
    measured(
      `metronome at the output (120 BPM, ${CLICK_DB} dB): ${onsets.length} onsets; click spacing errors vs a 500 ms grid ${ms(clickErrors)} (max ${Math.max(...clickErrors.map(Math.abs)).toFixed(3)} ms); pluck after its click, off by ${ms(plucks)} ms`,
    )
    for (const error of clickErrors) expect(Math.abs(error), seen).toBeLessThan(1)
    // The click is delayed by the master limiter's lookahead, so it sits on the note: the pluck's onset
    // is its own attack after the click (under 5 ms), the same for every pluck within a millisecond.
    for (const error of plucks) {
      expect(error, seen).toBeGreaterThanOrEqual(0)
      expect(error, seen).toBeLessThan(5)
      expect(Math.abs(error - (plucks[0] as number)), seen).toBeLessThan(1)
    }
    // Heard at the level asked for: −30 dB for the accent, 4 dB under it on the others.
    const first = (onsets[0] as number) * 1000
    expect(peakIn(heard, first - 5, first + 60), seen).toBeGreaterThan(
      0.5 * 10 ** ((CLICK_DB - 3) / 20),
    )
    expect(peakIn(heard, first - 5, first + 60), seen).toBeLessThan(
      0.5 * 10 ** ((CLICK_DB + 3) / 20),
    )

    // Recorded: the plucks and no click. No onset on a beat, and silence where each click sounded.
    const recordedOnsets = envelopeOnsets(recorded)
    const recordedTimes = recordedOnsets.map((t) => t * 1000)
    const seenRecorded = `recorded onsets (ms) ${ms(recordedTimes)}`
    expect(recordedOnsets.length, seenRecorded).toBeGreaterThanOrEqual(2)
    const loopStart = recordedTimes[0] as number
    for (const [k, at] of recordedTimes.entries()) {
      // Plucks only: 1000 ms apart.
      expect(Math.abs(at - loopStart - k * 1000), seenRecorded).toBeLessThan(2)
    }
    // The pluck is 250 ms into the loop, so a beat falls 250 ms before it and 250 ms after.
    const beats = [-250, 250, 750, 1250].map((offset) => loopStart + offset)
    const quiet = beats.map((beat) => peakIn(recorded, beat - 5, beat + 60))
    measured(
      `metronome in the recording: ${recordedOnsets.length} onsets, all plucks 1000 ms apart; peak in the 65 ms where a click sounds ${quiet.map((p) => p.toExponential(2)).join(', ')} (the click is ${(0.5 * 10 ** (CLICK_DB / 20)).toExponential(2)})`,
    )
    for (const peak of quiet) expect(peak, seenRecorded).toBeLessThan(10 ** (-60 / 20))
  })

  it('a count-in: four clicks (metronome off), then the first step one bar after the first click, the take without a click', async () => {
    // One note on the first step of a 1/4 track four steps long: beat 0 of each bar.
    rack.sequencer.setPattern(pattern('1/4', 4, 0))
    rack.setMetronome({ on: false, level: CLICK_DB })
    rack.recordArmed = true
    const { recorded, heard } = await bothTakes('metronome-count-in', 5.2, () => {
      rack.sequencer.play()
      expect(rack.countingIn).toBe(true)
    })
    expect(rack.countingIn).toBe(false)

    const onsets = envelopeOnsets(heard)
    const times = relative(onsets)
    const seen = `heard onsets (ms from the first) ${ms(times)}`
    // Four clicks at 0, 500, 1000, 1500; the first pluck at 2000 and one more at 4000 (a bar of four beats).
    const expected = [0, 500, 1000, 1500, 2000, 4000]
    expect(onsets.length, seen).toBeGreaterThanOrEqual(expected.length)
    const errors = expected.map((at, k) => (times[k] as number) - at)
    measured(
      `count-in (record armed, metronome off): clicks at ${ms(times.slice(0, 4))} ms, first step at ${(times[4] as number).toFixed(3)} ms, next bar ${(times[5] as number).toFixed(3)} ms; errors vs 0/500/1000/1500/2000/4000: ${ms(errors)}`,
    )
    // The pluck's attack crosses the threshold a little later than a click's: the step is read loosely.
    // (the step's own attack, under 5 ms, the same for both steps).
    for (const [k, error] of errors.entries()) {
      if (k < 4) expect(Math.abs(error), seen).toBeLessThan(1)
      else {
        expect(error, seen).toBeGreaterThanOrEqual(0)
        expect(error, seen).toBeLessThan(5)
        expect(Math.abs(error - (errors[4] as number)), seen).toBeLessThan(1)
      }
    }

    // Recorded: no click at all, so the first thing in the take is the first step, a bar after the transport started.
    const recordedOnsets = envelopeOnsets(recorded).map((t) => t * 1000)
    const seenRecorded = `recorded onsets (ms) ${ms(recordedOnsets)}`
    expect(recordedOnsets.length, seenRecorded).toBeGreaterThanOrEqual(1)
    const step = recordedOnsets[0] as number
    expect(peakIn(recorded, Math.max(0, step - 1800), step - 100), seenRecorded).toBeLessThan(
      10 ** (-60 / 20),
    )
    for (const [k, at] of recordedOnsets.entries()) {
      expect(Math.abs(at - step - k * 2000), seenRecorded).toBeLessThan(2)
    }
  })
})
