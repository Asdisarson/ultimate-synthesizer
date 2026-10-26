import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { envelopeOnsets } from '../audio/spectrum.js'
import { type PitchPoint, pitchTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { DEFAULT_ARP_SETTINGS, type Division, stepBeat } from '../engines/index.js'
import { EngineRack, midiToFreq, type RackVoice } from '../engines/rack.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { engineGroupId, engineGroupIds } from '../server/layout.js'
import { ScServer } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { PerformanceClock } from './clock.js'
import { LOOKAHEAD_MS, wallClockMs } from './scheduler.js'

/**
 * The arp on real SuperCollider (SC_INTEGRATION=1, #56): a held C-E-G triad,
 * `up`, 1/16 at 120 BPM, 2 octaves — through the rack's live-note path, the
 * Arpeggiator's lookahead and the #54 bundle scheduler — recorded for 2 s.
 * Every onset must fall 125 ms after the one before, to within 1 ms
 * (scsynth's OffsetOut timing, not Node's timers), and each must sound the
 * note the arp's order says, read from its pitch.
 *
 * The timing proof (#61) adds, on the same scsynth: swing 66 % (every off-step
 * 40 ms late), triplet and dotted divisions, a tempo change mid-run (slower
 * and faster: the grid keeps its phase and every grid step plays once — 46.6,
 * arp.ts), mono and legato steps gliding as a pitch track, and CmdPeriod
 * while a step is pending and while one sounds. Each take writes its measured
 * timing to stderr as a `[timing-proof]` line.
 *
 * Sound: short saw plucks through a low-pass at velocity 40 and −20 dB; the
 * glide takes hold a softer saw through a 500 Hz low-pass at −20 dB. Under
 * 3 s per take.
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

afterEach(async () => {
  rack.setArpSettings({ ...DEFAULT_ARP_SETTINGS })
  rack.releaseSource('kbd')
  rack.setVoiceModeSettings({ voiceMode: 'poly', glide: 0 })
  rack.setParams(PLUCK)
  clock.set({ bpm: 120 })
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

/** Every synth node left in any engine group. */
async function engineSynths(): Promise<number[]> {
  const all: number[] = []
  for (const group of engineGroupIds()) all.push(...(await synthsIn(group)))
  return all
}

const ms = (values: readonly number[]) => values.map((v) => v.toFixed(3)).join(', ')

/**
 * One line of measured timing per take, for the ticket's resolution comment:
 * appended to the file USYN_TIMING_REPORT names, else written to stderr.
 */
function measured(line: string): void {
  const out = process.env.USYN_TIMING_REPORT
  if (out) appendFileSync(out, `[timing-proof] ${line}\n`)
  else console.error(`[timing-proof] ${line}`)
}

function report(take: string, spacings: readonly number[], errors: readonly number[]): void {
  const abs = errors.map(Math.abs)
  measured(
    `${take}: ${errors.length} onsets; spacing ${Math.min(...spacings).toFixed(3)}-${Math.max(...spacings).toFixed(3)} ms; ` +
      `|error| max ${Math.max(...abs).toFixed(3)} ms, mean ${(abs.reduce((a, b) => a + b, 0) / abs.length).toFixed(3)} ms`,
  )
}

/** When the arp's grid steps `from`..`to` fall on the clock's current tempo line (wall-clock ms). */
function gridTimes(division: Division, swing: number, from: number, to: number): number[] {
  const times: number[] = []
  for (let i = from; i <= to; i++) times.push(clock.timeAt(stepBeat(i, division, swing)))
  return times
}

/**
 * Hold `notes` as `kbd` once the recorder runs, record `seconds`, and let go.
 * `whilePlaying` runs right after the keys go down (the arp has anchored its
 * grid there). Returns the recording and its envelope onsets.
 */
async function arpTake(
  name: string,
  seconds: number,
  notes: readonly number[],
  whilePlaying: () => void = () => {},
): Promise<{ wav: WavData; onsets: number[] }> {
  const { path } = await session.record({
    seconds,
    name,
    onStarted: () => {
      for (const note of notes) rack.noteOn(note, 40, 'kbd')
      whilePlaying()
    },
  })
  for (const note of notes) rack.noteOff(note, 'kbd')
  const wav = await wavAt(path)
  return { wav, onsets: envelopeOnsets(wav) }
}

/**
 * Each onset against the step times it should fall on (wall-clock ms), with the
 * recording's own time base lined up on the first onset: the errors in ms.
 */
function errorsAgainst(onsets: readonly number[], expected: readonly number[]): number[] {
  const first = (onsets[0] as number) * 1000 - (expected[0] as number)
  return onsets.map((t, k) => t * 1000 - first - (expected[k] as number))
}

const spacingsOf = (onsets: readonly number[]) =>
  onsets.slice(1).map((t, k) => (t - (onsets[k] as number)) * 1000)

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
    report(
      '1/16 straight at 120 BPM',
      spacings,
      spacings.map((spacing) => spacing - STEP_MS),
    )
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
    expect(await engineSynths()).toEqual([])
    expect(rack.snapshot().voices).toEqual([])
  })
})

/** Poll the rack (not its throttled event) until an arp voice is in `state`. */
function arpVoiceIn(state: RackVoice['state'], timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const timer = setInterval(() => {
      const voices = rack.snapshot().voices.filter((voice) => voice.source === 'arp')
      const pendingOnly = state === 'pending'
      const found = pendingOnly
        ? voices.some((voice) => voice.state === 'pending')
        : voices.some((voice) => voice.state === state) &&
          !voices.some((voice) => voice.state === 'pending')
      if (found) {
        clearInterval(timer)
        resolve()
      } else if (performance.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`no ${state} arp voice: ${JSON.stringify(voices)}`))
      }
    }, 1)
  })
}

/** Semitones of `hz` above MIDI note `note`. */
const semis = (hz: number | null, note: number) =>
  hz === null ? Number.NaN : 12 * Math.log2(hz / midiToFreq(note))

/** The pitch frame centred nearest `t` (s). */
function pitchNear(pitch: readonly PitchPoint[], t: number): number | null {
  let best: PitchPoint | undefined
  for (const point of pitch) {
    if (!best || Math.abs(point.t - t) < Math.abs(best.t - t)) best = point
  }
  return best?.hz ?? null
}

/** A softer saw through 500 Hz with a quick attack: its fundamental is its peak, frame to frame. */
const GLIDE_TONE = { ...PLUCK, cutoff: 500, attack: 0.005, decay: 0.05, sustain: 1 }

describe('the timing proof on real SuperCollider (#61)', () => {
  it('swing 66 %: every off-step of a 1/16 at 120 BPM falls 40 ms late, within 1 ms', async () => {
    const swing = 0.66
    rack.setArpSettings({ on: true, division: '1/16', gate: 0.3, swing })
    let expected: number[] = []
    const { onsets } = await arpTake('arp-swing-66', 1.6, TRIAD, () => {
      expected = gridTimes('1/16', swing, 0, 15)
    })
    const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
    expect(onsets.length, seen).toBeGreaterThanOrEqual(10)
    // The pair is 250 ms; the off-step sits at 66 % of it: 165 ms, then 85 ms.
    const spacings = spacingsOf(onsets)
    spacings.forEach((spacing, k) => {
      expect(Math.abs(spacing - (k % 2 === 0 ? 165 : 85)), seen).toBeLessThan(1)
    })
    const errors = errorsAgainst(onsets, expected)
    report('1/16 swing 66 % at 120 BPM', spacings, errors)
    for (const error of errors) expect(Math.abs(error), seen).toBeLessThan(1)
    // Each off-step against the straight grid: 40 ms late.
    for (let k = 1; k < onsets.length; k += 2) {
      const late = ((onsets[k] as number) - (onsets[0] as number)) * 1000 - k * STEP_MS
      expect(Math.abs(late - 40), seen).toBeLessThan(1)
    }
  })

  it.each([
    ['1/16t', 250 / 3],
    ['1/16d', 187.5],
  ] as const)('%s at 120 BPM: onsets %f ms apart, within 1 ms', async (division, stepMs) => {
    rack.setArpSettings({ on: true, division, gate: 0.3 })
    const { onsets } = await arpTake(`arp-${division.replace('/', '-')}`, 1.3, TRIAD)
    const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
    expect(onsets.length, seen).toBeGreaterThanOrEqual(Math.floor(1100 / stepMs))
    const spacings = spacingsOf(onsets)
    const errors = onsets.map((t, k) => (t - (onsets[0] as number)) * 1000 - k * stepMs)
    report(`${division} at 120 BPM`, spacings, errors)
    for (const error of errors) expect(Math.abs(error), seen).toBeLessThan(1)
  })

  it.each([
    ['slower', 60],
    ['faster', 200],
  ] as const)(
    'a tempo change mid-run (%s, 120 → %i BPM) keeps the grid phase: each grid step plays once, on time',
    async (_, bpm) => {
      rack.setArpSettings({ on: true, division: '1/16', gate: 0.3 })
      // The change lands 10 ms before step 3: steps 0-3 are scheduled on the old
      // tempo line, step 4 (125 ms on) is not, so it is the first on the new one.
      const CHANGE_STEP = 3
      let expected: number[] = []
      let timer: NodeJS.Timeout | undefined
      let changedAt = 0
      const { wav, onsets } = await arpTake(
        `arp-tempo-${bpm}`,
        bpm < 120 ? 2.6 : 1.6,
        TRIAD,
        () => {
          const before = gridTimes('1/16', 0.5, 0, CHANGE_STEP)
          const at = (before[CHANGE_STEP] as number) - 10
          timer = setTimeout(() => {
            changedAt = wallClockMs()
            // Step 3 is scheduled (its time is inside the lookahead) and step 4 is not.
            expect(changedAt + LOOKAHEAD_MS).toBeGreaterThanOrEqual(before[CHANGE_STEP] as number)
            expect(changedAt + LOOKAHEAD_MS).toBeLessThan((before[CHANGE_STEP] as number) + STEP_MS)
            clock.set({ bpm })
            expected = [...before, ...gridTimes('1/16', 0.5, CHANGE_STEP + 1, CHANGE_STEP + 40)]
          }, at - wallClockMs())
        },
      )
      clearTimeout(timer)
      expect(changedAt).toBeGreaterThan(0)
      const seen = `onsets (ms) ${ms(onsets.map((t) => t * 1000))}`
      expect(onsets.length, seen).toBeGreaterThanOrEqual(10)
      const errors = errorsAgainst(onsets, expected)
      report(`1/16 at 120 → ${bpm} BPM mid-run`, spacingsOf(onsets), errors)
      // One onset per grid step, each where the step falls: a doubled step would
      // add an onset, a dropped one remove one, and every later error would grow.
      for (const error of errors) expect(Math.abs(error), seen).toBeLessThan(1)
      // And each onset sounds the next note of the arp's order: a grid step
      // played twice — even one too close to its first to show as an onset of
      // its own — would use up a note and shift every one after it.
      const pitch = pitchTrack(wav)
      const heard = onsets.slice(0, -1).map((onset) => noteAt(pitch, onset))
      expect(heard, seen).toEqual(heard.map((_, k) => TRIAD[k % TRIAD.length]))
    },
  )

  it('legato 1/8 with a 0.15 s glide: one voice, each step slides to its note as a pitch track', async () => {
    rack.setParams(GLIDE_TONE)
    rack.setVoiceModeSettings({ voiceMode: 'legato', glide: 0.15 })
    rack.setArpSettings({ on: true, division: '1/8' })
    const { wav, onsets } = await arpTake('arp-legato-glide', 1.6, [60, 64])
    // A continuous line: one onset only.
    expect(onsets.length, `onsets ${ms(onsets.map((t) => t * 1000))}`).toBe(1)
    const pitch = pitchTrack(wav)
    const start = onsets[0] as number
    const line = [60, 64, 60, 64, 60, 64]
    const glides: string[] = []
    for (let k = 1; k < line.length - 1; k++) {
      const from = line[k - 1] as number
      const to = line[k] as number
      const at = start + k * 0.25
      const before = semis(pitchNear(pitch, at - 0.03), from)
      const mid = semis(pitchNear(pitch, at + 0.075), from) * Math.sign(to - from)
      const after = semis(pitchNear(pitch, at + 0.21), to)
      glides.push(`${k}: ${before.toFixed(2)} / ${mid.toFixed(2)} / ${after.toFixed(2)}`)
      const seen = glides.join('; ')
      expect(Math.abs(before), seen).toBeLessThan(0.2)
      // Halfway through a linear 4-semitone slide: about 2 semitones on.
      expect(mid, seen).toBeGreaterThan(1)
      expect(mid, seen).toBeLessThan(3)
      expect(Math.abs(after), seen).toBeLessThan(0.2)
    }
    measured(`legato glide (st before / mid / after): ${glides.join('; ')}`)
  })

  it('mono 1/8 with a 0.08 s glide: a new onset per step, starting at the last pitch and sliding to its own', async () => {
    rack.setParams(GLIDE_TONE)
    rack.setVoiceModeSettings({ voiceMode: 'mono', glide: 0.08 })
    rack.setArpSettings({ on: true, division: '1/8', gate: 0.6 })
    const { wav, onsets } = await arpTake('arp-mono-glide', 1.6, [60, 64])
    const seen = `onsets ${ms(onsets.map((t) => t * 1000))}`
    expect(onsets.length, seen).toBeGreaterThanOrEqual(5)
    const spacings = spacingsOf(onsets)
    report(
      'mono 1/8 at 120 BPM',
      spacings,
      onsets.map((t, k) => (t - (onsets[0] as number)) * 1000 - k * 250),
    )
    for (const spacing of spacings) expect(Math.abs(spacing - 250), seen).toBeLessThan(1)
    const pitch = pitchTrack(wav)
    const glides: string[] = []
    for (let k = 1; k < onsets.length - 1; k++) {
      const from = k % 2 === 1 ? 60 : 64
      const to = k % 2 === 1 ? 64 : 60
      const at = onsets[k] as number
      const early = semis(pitchNear(pitch, at + 0.025), from) * Math.sign(to - from)
      const settled = semis(pitchNear(pitch, at + 0.12), to)
      glides.push(`${k}: ${early.toFixed(2)} / ${settled.toFixed(2)}`)
      const detail = glides.join('; ')
      // Starts near the last note, on its way: not yet at the new one.
      expect(early, detail).toBeGreaterThan(0.2)
      expect(early, detail).toBeLessThan(3)
      expect(Math.abs(settled), detail).toBeLessThan(0.2)
    }
    measured(`mono glide (st early / settled): ${glides.join('; ')}`)
  })

  it.each([
    ['pending', 'a step is scheduled but not started'],
    ['held', 'a step sounds'],
  ] as const)(
    'CmdPeriod while %s (%s): no voice and no engine node left, nothing plays after',
    async (state) => {
      rack.setArpSettings({ on: true, division: '1/16', gate: 0.5 })
      for (const note of TRIAD) rack.noteOn(note, 40, 'kbd')
      await sleep(200)
      await arpVoiceIn(state)
      await session.stopAll()
      await voicesUntil((voices) => voices.length === 0)
      expect(await engineSynths()).toEqual([])
      // The keys are still down, but the arp stopped: nothing new starts.
      await sleep(300)
      expect(rack.snapshot().voices).toEqual([])
      expect(await engineSynths()).toEqual([])
      for (const note of TRIAD) rack.noteOff(note, 'kbd')
    },
  )
})
