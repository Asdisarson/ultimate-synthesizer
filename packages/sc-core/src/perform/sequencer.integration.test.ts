import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets, mixdown } from '../audio/spectrum.js'
import { type PitchPoint, pitchTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import {
  EMPTY_STEP,
  ENGINE_IDS,
  type EngineId,
  emptyBank,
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
 * - A param lock (#128): a step that locks the cutoff low sounds dark, the
 *   next step with the knob's cutoff sounds bright, and a live note held
 *   across both keeps its spectrum.
 *
 * - The bank (#129): a pattern queued while another plays lands on the bar
 *   line of the one it leaves (its onset on the grid within 1 ms, the new
 *   pattern's pitch), and a chain that does not loop stops where it ends.
 *
 * - Live record (#130): four keys pressed off the grid while the transport plays and record
 *   is armed, then the transport loops on with record off: the recorded step plays each
 *   note again one loop later, on the same onsets as the presses (to within 1 ms of the
 *   presses' own spacing), and a note recorded just before its step does not sound twice.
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
  rack.recordArmed = false
  rack.recorder.releaseAll()
  rack.recorder.keep()
  rack.sequencer.stop()
  rack.sequencer.setBank(emptyBank())
  rack.sequencer.queue(0)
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

/** The power of `hz` in `mono[start, end)` (s), Hann-windowed (Goertzel): one bin, read where it falls. */
function tonePower(
  mono: Float32Array,
  rate: number,
  start: number,
  end: number,
  hz: number,
): number {
  const from = Math.max(0, Math.round(start * rate))
  const to = Math.min(mono.length, Math.round(end * rate))
  const length = to - from
  const w = (2 * Math.PI * hz) / rate
  let re = 0
  let im = 0
  for (let i = 0; i < length; i++) {
    const x = (mono[from + i] as number) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length))
    re += x * Math.cos(w * i)
    im -= x * Math.sin(w * i)
  }
  return (re * re + im * im) / (length * length)
}

const db = (power: number) => 10 * Math.log10(power)

describe('the bank on real SuperCollider (#129)', () => {
  /** A bar is 2000 ms; `length` 1/16 steps loop on their own, with a note on step 0. */
  const bar = (pitch: number, length = 8): Pattern => ({
    bars: 1,
    ...pattern({ subtractive: track(length, { 0: note(pitch) }) }),
  })

  it('a pattern queued mid-bar lands on the bar line, and its tracks start over there, not where the old loop was', async () => {
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    // The old track loops every 750 ms: left alone it sounds at 0, 750, 1500, 2250. The new
    // one loops every 1000 ms: its onset at 2000 can only be the switch, at step 0.
    rack.sequencer.setPatternAt(0, bar(60, 6))
    rack.sequencer.setPatternAt(1, bar(72))
    const { path } = await session.record({
      seconds: 4.2,
      name: 'sequencer-queued-switch',
      onStarted: () => {
        rack.sequencer.play()
        // 600 ms in, mid-bar: it waits for the bar line at 2000 ms.
        setTimeout(() => rack.sequencer.queue(1), 600)
      },
    })
    rack.sequencer.stop()
    const wav = await wavAt(path)
    const onsets = envelopeOnsets(wav)
    const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
    const expected = [0, 750, 1500, 2000, 3000]
    expect(onsets.length, seen).toBeGreaterThanOrEqual(expected.length)
    const heard = onsets.slice(0, expected.length)
    const errors = errorsAgainst(heard, expected)
    measured(
      `queued switch at the bar line (queued 600 ms in, lands at 2000 ms; old loop 750 ms, new 1000 ms): ${onsets.length} onsets; |error| max ${Math.max(...errors.map(Math.abs)).toFixed(3)} ms; errors ${ms(errors)}`,
    )
    for (const error of errors) expect(Math.abs(error), seen).toBeLessThan(1)
    const pitch = pitchTrack(wav)
    expect(
      heard.map((onset) => noteAt(pitch, onset)),
      seen,
    ).toEqual([60, 60, 60, 72, 72])
    await voicesUntil((voices) => voices.length === 0)
    expect(await engineSynths()).toEqual([])
  })

  it('a chain that does not loop plays its patterns in order and stops at its end', async () => {
    rack.sequencer.setPatternAt(0, bar(60))
    rack.sequencer.setPatternAt(1, bar(72))
    rack.sequencer.setChain({
      links: [
        { pattern: 0, repeats: 1 },
        { pattern: 1, repeats: 1 },
      ],
      loop: false,
    })
    const { path } = await session.record({
      seconds: 5.2,
      name: 'sequencer-chain-end',
      onStarted: () => rack.sequencer.play(),
    })
    const stopped = !rack.sequencer.playing
    const wav = await wavAt(path)
    const onsets = envelopeOnsets(wav)
    const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
    // Two bars: 0 and 1000 on the first pattern, 2000 and 3000 on the second; none at 4000.
    expect(onsets.length, seen).toBe(4)
    const errors = errorsAgainst(
      onsets,
      onsets.map((_, k) => k * 1000),
    )
    measured(
      `chain end (two one-bar patterns, no loop): ${onsets.length} onsets; |error| max ${Math.max(...errors.map(Math.abs)).toFixed(3)} ms; transport stopped ${stopped}`,
    )
    for (const error of errors) expect(Math.abs(error), seen).toBeLessThan(1)
    expect(stopped).toBe(true)
    const pitch = pitchTrack(wav)
    expect(
      onsets.map((onset) => noteAt(pitch, onset)),
      seen,
    ).toEqual([60, 60, 72, 72])
    await voicesUntil((voices) => voices.length === 0)
    expect(await engineSynths()).toEqual([])
  })
})

describe('live record on real SuperCollider (#130)', () => {
  it('four keys pressed off the grid while recording play back one loop later on the presses’ own onsets, none of them twice', async () => {
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    expect(rack.activeEngine).toBe('subtractive')
    // Offsets from the pattern's start, in ms: 12 after step 2, 22 before step 4 (the step is
    // taken within the lookahead, written under the player), 13 after step 8 and 10 after step 11.
    const plan = [
      { pitch: 60, offset: 262 },
      { pitch: 64, offset: 478 },
      { pitch: 67, offset: 1013 },
      { pitch: 72, offset: 1380 },
    ]
    const presses: { pitch: number; at: number }[] = []
    let script: Promise<void> = Promise.resolve()
    // Warm the key path (cold, the first press takes a ms or two between the time read here and
    // the rack's own): one quiet note with record off, ended before the take.
    rack.noteOn(60, 40, 'kbd')
    await sleep(60)
    rack.noteOff(60, 'kbd')
    await voicesUntil((voices) => voices.length === 0)
    rack.recorder.keep()
    rack.sequencer.setPattern(pattern({ subtractive: track(16, {}) }))
    const { path } = await session.record({
      // A bar of count-in (2 s at 120 BPM), then the loop recorded in and the loop played back.
      seconds: 6.0,
      name: 'sequencer-live-record',
      onStarted: () => {
        rack.recordArmed = true
        rack.sequencer.play()
        // Record is armed, so play() gives a one-bar count-in first (#133): keys pressed in it are
        // not recorded. The pattern's real start is where the count-in ends.
        const countIn = rack.sequencer.countIn
        expect(countIn).not.toBeNull()
        const origin = clock.timeAt((countIn as { endBeat: number }).endBeat)
        script = (async () => {
          for (const { pitch, offset } of plan) {
            await sleep(origin + offset - clock.now())
            presses.push({ pitch, at: clock.now() })
            rack.noteOn(pitch, 40, 'kbd')
            await sleep(60)
            rack.noteOff(pitch, 'kbd')
          }
          // Record off before the loop comes round: the second pass is playback alone.
          await sleep(origin + 1700 - clock.now())
          rack.recordArmed = false
        })()
      },
    })
    await script
    rack.sequencer.stop()
    const wav = await wavAt(path)
    const onsets = envelopeOnsets(wav)
    const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
    // Four live notes, then the same four from the pattern: eight, and no step sounded a note twice.
    expect(onsets.length, seen).toBe(8)
    const live = onsets.slice(0, 4)
    const played = onsets.slice(4)
    const pressSpacing = presses.map((press) => press.at - (presses[0] as { at: number }).at)
    const playedErrors = errorsAgainst(played, pressSpacing)
    const liveErrors = errorsAgainst(live, pressSpacing)
    const loopErrors = played.map((t, k) => (t - (live[k] as number)) * 1000 - 2000)
    const spacing = `presses at ${ms(pressSpacing)} ms`
    measured(
      `live record (four off-grid presses, one loop later): ${onsets.length} onsets; ${spacing}; playback vs the presses' spacing |error| max ${Math.max(...playedErrors.map(Math.abs)).toFixed(3)} ms (${ms(playedErrors)}); live vs the presses' spacing max ${Math.max(...liveErrors.map(Math.abs)).toFixed(3)} ms; playback vs live one loop earlier ${ms(loopErrors)}`,
    )
    for (const error of playedErrors) expect(Math.abs(error), seen).toBeLessThan(1)
    // The live keys are not timetagged: they reach scsynth a block or two late and unevenly (the
    // numbers above), so they are only held to the presses' spacing within about ten ms (4–8.4 ms seen).
    for (const error of liveErrors) expect(Math.abs(error), seen).toBeLessThan(10)
    const pitch = pitchTrack(wav)
    expect(
      onsets.map((onset) => noteAt(pitch, onset)),
      seen,
    ).toEqual([...plan, ...plan].map((press) => press.pitch))
    await voicesUntil((voices) => voices.length === 0)
    expect(await engineSynths()).toEqual([])
  })
})

describe('param locks on real SuperCollider (#128)', () => {
  it('a step that locks the cutoff sounds dark; the next step and a live note held across both keep the knob', async () => {
    expect(rack.snapshot().unavailable.subtractive).toBeUndefined()
    // Bright by the knob: every saw harmonic up to 6 kHz.
    rack.setParams({ cutoff: 6000 })
    // Steps 0 (locked to 200 Hz) and 8 of sixteen: 1000 ms apart, each held three steps.
    const step = (locks?: Step['locks']): Step => ({
      ...EMPTY_STEP,
      notes: [{ note: 48, velocity: 40, gate: 3 }],
      ...(locks && { locks }),
    })
    rack.sequencer.setPattern(
      pattern({
        subtractive: track(16, { 0: step([{ param: 'cutoff', value: 200 }]), 8: step() }),
      }),
    )
    // The held note: 90 (1480 Hz), no harmonic of 48's (130.8 Hz) near its own two.
    rack.noteOn(90, 40, 'kbd')
    try {
      await voicesUntil((voices) => voices.some((v) => v.state === 'held'))
      const wav = await take('sequencer-param-lock', 1.8)
      const mono = mixdown(wav)
      const rate = wav.sampleRate
      const root = 130.81
      // The first step's onset: its fundamental rising, read in 20 ms frames (the held note has nothing there).
      const frames: number[] = []
      for (let t = 0; t + 0.02 <= 0.6; t += 0.005)
        frames.push(tonePower(mono, rate, t, t + 0.02, root))
      const loudest = Math.max(...frames)
      const onset = frames.findIndex((power) => power > loudest * 0.1) * 0.005
      const window = (from: number, to: number) => [onset + from, onset + to] as const
      const locked = window(0.05, 0.3)
      const alone = window(0.5, 0.9)
      const plain = window(1.05, 1.3)
      const at = ([from, to]: readonly [number, number], hz: number) =>
        db(tonePower(mono, rate, from, to, hz))
      // The step's 10th harmonic (1308 Hz): far over a 200 Hz cutoff, under a 6 kHz one.
      const lockedHarmonic = at(locked, 10 * root)
      const plainHarmonic = at(plain, 10 * root)
      // The held note's fundamental and 2nd harmonic, alone and under the locked step.
      const heldAlone = [at(alone, 1480), at(alone, 2960)]
      const heldLocked = [at(locked, 1480), at(locked, 2960)]
      const seen = `onset ${onset.toFixed(3)} s; 1308 Hz locked ${lockedHarmonic.toFixed(1)} dB, plain ${plainHarmonic.toFixed(1)} dB; held 1480/2960 Hz alone ${heldAlone.map((v) => v.toFixed(1))} dB, under the lock ${heldLocked.map((v) => v.toFixed(1))} dB`
      measured(`param lock: ${seen}`)
      expect(onset, seen).toBeGreaterThan(0)
      expect(plainHarmonic - lockedHarmonic, seen).toBeGreaterThan(20)
      heldAlone.forEach((power, k) => {
        expect(Math.abs((heldLocked[k] as number) - power), seen).toBeLessThan(1.5)
      })
    } finally {
      rack.noteOff(90, 'kbd')
      rack.setParams({ cutoff: PLUCK.cutoff })
    }
  })
})
