import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets } from '../audio/spectrum.js'
import { type PitchPoint, pitchTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import {
  EMPTY_STEP,
  ENGINE_IDS,
  type EngineId,
  emptyPattern,
  type Pattern,
  type Step,
  type Track,
  withStep,
} from '../engines/index.js'
import { DEFAULT_STRIP } from '../engines/mix/strip.js'
import { EngineRack, type RackVoice } from '../engines/rack.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupIds } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { PerformanceClock } from './clock.js'

/**
 * The sequencer on real SuperCollider (SC_INTEGRATION=1, BlackHole 16ch;
 * #127): a pattern played by the transport — through the Sequencer's
 * lookahead, the rack's whole-step entry and the #54 bundle scheduler —
 * recorded, and every onset read from the capture.
 *
 * - One track, 1/16 at 120 BPM, eight steps, four of them with a note and one
 *   of those nudged half a step late: each onset falls on its place on the
 *   grid (the nudged one 62.5 ms after its step) to within 1 ms, loop after
 *   loop, and sounds the note written there.
 * - Two tracks on two engines, six and eight steps long, panned apart: each
 *   loops on its own length, on the one grid.
 * - A Panic mid-pattern, the app's (the sequencer stopped first) and a plain
 *   CmdPeriod from eval'd code: the transport is stopped, no voice and no
 *   engine node is left, and nothing plays after.
 *
 * Each take writes its measured timing to stderr as a `[timing-proof]` line.
 *
 * Sound: short saw and FM plucks at velocity 40 and −20 dB, under 3 s per
 * take; the Panic takes hold a few quiet notes for a third of a second.
 */

let dir: string
let session: ScSession
const clock = new PerformanceClock()
const rack = new EngineRack({ clock })
let probeSocket: OscUdpPort
let probe: ScServer

const STEP_MS = 125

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
const FM_PLUCK = { attack: 0.002, sustain: 1, release: 0.01, level: -20 }

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-sequencer-'))
  rack.setParams(PLUCK)
  rack.setParams(FM_PLUCK, 'fm')
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
})

afterEach(async () => {
  rack.sequencer.stop()
  rack.sequencer.setPattern(emptyPattern())
  for (const engine of ENGINE_IDS) rack.setStrip(engine, DEFAULT_STRIP)
  await voicesUntil((voices) => voices.length === 0)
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

/** Every synth node left in any engine group, from `/g_queryTree`. */
async function engineSynths(): Promise<number[]> {
  const ids: number[] = []
  for (const group of engineGroupIds()) {
    const reply = await probe.request(
      { address: '/g_queryTree', args: [group, 0] },
      '/g_queryTree.reply',
      3000,
      (r) => r.args[1]?.value === group,
    )
    const values = numericArgs(reply)
    for (let i = 3; i + 1 < values.length; i += 2) {
      if (values[i + 1] === -1) ids.push(values[i] as number)
    }
  }
  return ids
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function wavAt(path: string): Promise<WavData> {
  const buf = await readFile(path)
  return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

/** One channel of a take, as a mono clip. */
function channel(take: WavData, index: number): WavData {
  const samples = new Float32Array(take.frames)
  for (let i = 0; i < take.frames; i++) samples[i] = take.samples[i * take.channels + index] ?? 0
  return { ...take, channels: 1, samples }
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

const ms = (values: readonly number[]) => values.map((v) => v.toFixed(3)).join(', ')

/** One line of measured timing per take: appended to the file USYN_TIMING_REPORT names, else stderr. */
function measured(line: string): void {
  const out = process.env.USYN_TIMING_REPORT
  if (out) appendFileSync(out, `[timing-proof] ${line}\n`)
  else console.error(`[timing-proof] ${line}`)
}

const note = (pitch: number, gate = 0.5): Step => ({
  ...EMPTY_STEP,
  notes: [{ note: pitch, velocity: 40, gate }],
})

function pattern(tracks: Partial<Record<EngineId, Track>>): Pattern {
  return { tracks: { ...emptyPattern().tracks, ...tracks } }
}

/** A 1/16 track of `length` steps with `steps` at their positions. */
function track(length: number, steps: Readonly<Record<number, Step>>): Track {
  let made: Track = { length, division: '1/16', steps: [] }
  for (const [index, step] of Object.entries(steps)) made = withStep(made, Number(index), step)
  return made
}

/** Play the pattern from the top once the recorder runs, record `seconds`, and stop. */
async function take(name: string, seconds: number): Promise<WavData> {
  const { path } = await session.record({
    seconds,
    name,
    onStarted: () => rack.sequencer.play(),
  })
  rack.sequencer.stop()
  return wavAt(path)
}

/** Each onset (s) against where it should fall (ms from the first), lined up on the first: the errors in ms. */
function errorsAgainst(onsets: readonly number[], expected: readonly number[]): number[] {
  const first = (onsets[0] as number) * 1000
  return onsets.map((t, k) => t * 1000 - first - (expected[k] as number))
}

describe('the sequencer on real SuperCollider (#127)', () => {
  it('one track, 1/16 at 120 BPM: every onset on its place on the grid within 1 ms, the nudged step half a step late, each the note written', async () => {
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    // Steps 0, 2, 3 (half a step late) and 6 of eight: 0, 250, 437.5 and 750 ms into each second.
    const written = [
      { at: 0, pitch: 60 },
      { at: 2 * STEP_MS, pitch: 64 },
      { at: 3.5 * STEP_MS, pitch: 67 },
      { at: 6 * STEP_MS, pitch: 72 },
    ]
    rack.sequencer.setPattern(
      pattern({
        subtractive: track(8, {
          0: note(60),
          2: note(64),
          3: { ...note(67), nudge: 0.5 },
          6: note(72),
        }),
      }),
    )
    const wav = await take('sequencer-grid', 2.6)
    const onsets = envelopeOnsets(wav)
    const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
    // Two loops and a bit: at least nine onsets.
    expect(onsets.length, seen).toBeGreaterThanOrEqual(9)
    const loop = 8 * STEP_MS
    const expected = onsets.map((_, k) => {
      const place = written[k % written.length] as (typeof written)[number]
      return Math.floor(k / written.length) * loop + place.at
    })
    const errors = errorsAgainst(onsets, expected)
    measured(
      `one track 1/16 with a nudge, 120 BPM: ${onsets.length} onsets; |error| max ${Math.max(...errors.map(Math.abs)).toFixed(3)} ms; errors ${ms(errors)}`,
    )
    for (const error of errors) expect(Math.abs(error), seen).toBeLessThan(1)

    const pitch = pitchTrack(wav)
    // The last onset may be cut by the end of the recording: read the ones before it.
    const heard = onsets.slice(0, -1).map((onset) => noteAt(pitch, onset))
    expect(heard, seen).toEqual(heard.map((_, k) => written[k % written.length]?.pitch))

    // Stopped: every step's voice ends, nothing is left on the server.
    await voicesUntil((voices) => voices.length === 0)
    expect(await engineSynths()).toEqual([])
  })

  it('two tracks on two engines, eight and six steps long: each loops on its own length, on one grid', async () => {
    expect(rack.snapshot().unavailable.fm).toBeUndefined()
    rack.setStrip('subtractive', { pan: -1 })
    rack.setStrip('fm', { pan: 1 })
    rack.sequencer.setPattern(
      pattern({
        // Left: every 1000 ms. Right: step 3 of six, so 375 ms in and every 750 ms.
        subtractive: track(8, { 0: note(60) }),
        fm: track(6, { 3: note(72) }),
      }),
    )
    const wav = await take('sequencer-two-tracks', 2.6)
    const left = envelopeOnsets(channel(wav, 0))
    const right = envelopeOnsets(channel(wav, 1))
    const seen = `left (ms) ${ms(left.map((t) => t * 1000))}; right (ms) ${ms(right.map((t) => t * 1000))}`
    expect(left.length, seen).toBeGreaterThanOrEqual(3)
    expect(right.length, seen).toBeGreaterThanOrEqual(3)
    const leftErrors = errorsAgainst(
      left,
      left.map((_, k) => k * 8 * STEP_MS),
    )
    const rightErrors = errorsAgainst(
      right,
      right.map((_, k) => k * 6 * STEP_MS),
    )
    // The two engines' plucks rise a little differently: their offset is read more loosely.
    const between = ((right[0] as number) - (left[0] as number)) * 1000 - 3 * STEP_MS
    measured(
      `two tracks (8 and 6 steps): left errors ${ms(leftErrors)}; right errors ${ms(rightErrors)}; right − left off by ${between.toFixed(3)} ms`,
    )
    for (const error of [...leftErrors, ...rightErrors]) {
      expect(Math.abs(error), seen).toBeLessThan(1)
    }
    expect(Math.abs(between), seen).toBeLessThan(3)
  })

  it.each([
    ['the app’s Panic: the sequencer stopped first, then the CmdPeriod', true],
    ['a plain CmdPeriod, as any eval can send it', false],
  ] as const)('%s mid-pattern leaves no stuck note', async (_name, stopFirst) => {
    // Chords held for four steps on two engines: voices sound and others are queued at any moment.
    const chord = (root: number): Step => ({
      ...EMPTY_STEP,
      notes: [root, root + 4, root + 7].map((pitch) => ({ note: pitch, velocity: 40, gate: 4 })),
    })
    rack.sequencer.setPattern(
      pattern({
        subtractive: track(2, { 0: chord(60), 1: chord(62) }),
        fm: track(3, { 0: chord(48), 2: chord(50) }),
      }),
    )
    rack.sequencer.play()
    await sleep(330)
    expect(rack.snapshot().voices.length).toBeGreaterThan(0)
    expect((await engineSynths()).length).toBeGreaterThan(0)

    if (stopFirst) rack.stopSequencer({ release: false })
    await session.stopAll()

    expect(rack.sequencer.playing).toBe(false)
    await voicesUntil((voices) => voices.length === 0)
    expect(await engineSynths()).toEqual([])
    // Nothing new starts, and no queued step survived the CmdPeriod.
    await sleep(400)
    expect(rack.snapshot().voices).toEqual([])
    expect(await engineSynths()).toEqual([])
  })
})
