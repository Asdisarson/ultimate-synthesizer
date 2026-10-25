import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { type LevelPoint, levelTrack, type PitchPoint, pitchTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { LOOKAHEAD_MS, wallClockMs } from '../perform/scheduler.js'
import { ScSession } from '../session.js'
import { EngineRack, midiToFreq, type RackVoice } from './rack.js'

/**
 * Voice modes and glide on real SuperCollider (SC_INTEGRATION=1, #53): the
 * notes go out as the arp's will, each scheduled LOOKAHEAD_MS ahead, so the
 * legato retune and the gliding spawn travel in timetagged bundles. A legato
 * C4→E4 with a 0.5 s glide must slide over about half a second with no new
 * onset; a mono C4→E4 must restart the voice (a level dip and re-rise); a poly
 * voice with glide on must start at the last note's pitch and slide to its own.
 * Sound: one subtractive voice at a time, velocity 30 (amp ≈ 0.07) and
 * −12 dB, under 2 s per take.
 */

let dir: string
let session: ScSession
const rack = new EngineRack()

const C4 = 60
const E4 = 64
/** When the first note starts, after the recorder is running. */
const LEAD_MS = 250
/** C4's time before E4 is pressed. */
const SWITCH_MS = 500

/**
 * One saw through a fixed 500 Hz low-pass: the fundamental is the strongest
 * partial at C4–E4, so the peak frequency is the pitch. A 0.2 s attack makes a
 * restarted voice visible as a level dip; full sustain keeps the level flat.
 */
const SMOOTH = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  cutoff: 500,
  res: 0.1,
  envAmt: 0,
  keyTrack: 0,
  attack: 0.2,
  decay: 0.05,
  sustain: 1,
  release: 0.05,
  level: -12,
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-voice-modes-'))
  rack.setParams(SMOOTH)
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  rack.attach(session)
})

afterEach(async () => {
  rack.releaseSource('arp')
  await voicesUntil((voices) => voices.length === 0)
  rack.setVoiceModeSettings({ voiceMode: 'poly', glide: 0 })
})

afterAll(async () => {
  rack.dispose()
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

type Step = { readonly ms: number; readonly run: (atMs: number) => void }

/**
 * Record `seconds` while `steps` play: each step runs LOOKAHEAD_MS before its
 * time (ms after the recorder started), handed that time as wall-clock ms.
 */
async function take(name: string, seconds: number, steps: readonly Step[]): Promise<WavData> {
  const timers: NodeJS.Timeout[] = []
  try {
    const { path } = await session.record({
      seconds,
      name,
      onStarted: () => {
        const zero = wallClockMs()
        for (const step of steps) {
          const at = zero + step.ms
          timers.push(
            setTimeout(() => step.run(at), Math.max(0, at - LOOKAHEAD_MS - wallClockMs())),
          )
        }
      },
    })
    const buf = await readFile(path)
    return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  } finally {
    for (const timer of timers) clearTimeout(timer)
  }
}

const on = (ms: number, note: number): Step => ({
  ms,
  run: (at) => {
    rack.scheduleNoteOn('subtractive', note, 30, 'arp', at)
  },
})
const off = (ms: number, note: number): Step => ({
  ms,
  run: (at) => rack.scheduleNoteOff('subtractive', note, 'arp', at),
})

/** Semitones of `hz` relative to MIDI note `note`. */
const semis = (hz: number | null, note: number) =>
  hz === null ? Number.NaN : 12 * Math.log2(hz / midiToFreq(note))

/** The first frame at or after `from` s for which `test` holds. */
function firstAfter<T extends { t: number }>(
  track: readonly T[],
  from: number,
  test: (p: T) => boolean,
) {
  return track.find((point) => point.t >= from && test(point))
}

/** The pitch track's glide from C4 up to E4: when it leaves C4 and when it is on E4 (±0.1 st). */
function glideSpan(track: readonly PitchPoint[], from: number) {
  const leaves = firstAfter(track, from, (p) => semis(p.hz, C4) > 0.1)
  const arrives = leaves && firstAfter(track, leaves.t, (p) => Math.abs(semis(p.hz, E4)) <= 0.1)
  return { leaves, arrives }
}

const levelAt = (track: readonly LevelPoint[], from: number, to: number) =>
  track.filter((point) => point.t >= from && point.t < to).map((point) => point.db)

const describeTrack = (track: readonly PitchPoint[], from: number, to: number) =>
  track
    .filter((p) => p.t >= from && p.t <= to)
    .map((p) => `${p.t.toFixed(3)}:${semis(p.hz, C4).toFixed(2)}`)
    .join(' ')

describe('voice modes and glide on real SuperCollider (#53)', () => {
  it('legato C4→E4 with a 0.5 s glide: one voice slides over ~0.5 s, linear in semitones, with no new onset', async () => {
    expect(session.synthDefFailures).toEqual([])
    rack.setVoiceModeSettings({ voiceMode: 'legato', glide: 0.5 })
    const wav = await take('legato-glide', 1.8, [on(LEAD_MS, C4), on(LEAD_MS + SWITCH_MS, E4)])
    // One voice the whole time: E4 retuned the voice C4 started.
    expect(rack.snapshot().voices.map((voice) => [voice.note, voice.state])).toEqual([[E4, 'held']])

    const pitch = pitchTrack(wav)
    const seen = describeTrack(pitch, 0.6, 1.4)
    // Settled on C4 before the switch (the recorder starts a few ms before onStarted).
    const before = firstAfter(pitch, 0.55, () => true)
    expect(Math.abs(semis(before?.hz ?? null, C4)), seen).toBeLessThan(0.1)

    const { leaves, arrives } = glideSpan(pitch, 0.6)
    expect(leaves, seen).toBeDefined()
    expect(arrives, seen).toBeDefined()
    const span = (arrives?.t as number) - (leaves?.t as number)
    // Linear over 0.5 s: 3.8 of its 4 semitones take ≈ 0.475 s (an instant jump: one frame).
    expect(span, seen).toBeGreaterThan(0.35)
    expect(span, seen).toBeLessThan(0.6)
    // Halfway through, halfway there: linear in semitones (a one-pole lag would be ~3.7 st up).
    const mid = firstAfter(pitch, (leaves?.t as number) + 0.25, () => true)
    expect(semis(mid?.hz ?? null, C4), seen).toBeGreaterThan(1.3)
    expect(semis(mid?.hz ?? null, C4), seen).toBeLessThan(2.7)

    // No new onset: the level stays within 3 dB of C4's sustain through the glide.
    const level = levelTrack(wav)
    const steady = Math.min(...levelAt(level, 0.6, 0.7))
    const during = levelAt(level, 0.7, 1.4)
    expect(
      Math.min(...during) - steady,
      during.map((db) => db.toFixed(1)).join(' '),
    ).toBeGreaterThan(-3)
  })

  it('mono C4→E4: the voice restarts — the level dips and climbs its attack again — at E4 with no glide', async () => {
    rack.setVoiceModeSettings({ voiceMode: 'mono', glide: 0 })
    const wav = await take('mono-retrigger', 1.6, [on(LEAD_MS, C4), on(LEAD_MS + SWITCH_MS, E4)])
    expect(
      rack
        .snapshot()
        .voices.filter((voice) => voice.state === 'held')
        .map((v) => v.note),
    ).toEqual([E4])

    const pitch = pitchTrack(wav)
    const seen = describeTrack(pitch, 0.6, 1.2)
    const { leaves, arrives } = glideSpan(pitch, 0.6)
    expect(leaves, seen).toBeDefined()
    expect(arrives, seen).toBeDefined()
    expect((arrives?.t as number) - (leaves?.t as number), seen).toBeLessThan(0.1)

    // A new onset: the old voice's 20 ms forced release and the new 0.2 s
    // attack leave the level ≥ 10 dB under C4's sustain right after the switch.
    const level = levelTrack(wav)
    const steady = Math.min(...levelAt(level, 0.6, 0.7))
    const after = levelAt(level, 0.7, 0.85)
    expect(Math.min(...after) - steady, after.map((db) => db.toFixed(1)).join(' ')).toBeLessThan(
      -10,
    )
    // …and it climbs back to the sustain level.
    expect(Math.max(...levelAt(level, 1.1, 1.3)) - steady).toBeGreaterThan(-3)
  })

  it('poly with glide on: a new voice starts at the last note’s pitch and slides to its own', async () => {
    rack.setParams({ attack: 0.005 })
    try {
      rack.setVoiceModeSettings({ voiceMode: 'poly', glide: 0.5 })
      // C4 alone and released; then E4 alone, which glides up from C4.
      const wav = await take('poly-glide', 1.8, [
        on(LEAD_MS, C4),
        off(LEAD_MS + 250, C4),
        on(LEAD_MS + SWITCH_MS, E4),
      ])
      const pitch = pitchTrack(wav)
      const seen = describeTrack(pitch, 0.7, 1.4)
      // E4's first sounding frames are near C4, not E4…
      const start = firstAfter(pitch, 0.76, (p) => p.hz !== null)
      expect(semis(start?.hz ?? null, C4), seen).toBeLessThan(1)
      // …and it reaches E4 about half a second later.
      const arrives = firstAfter(pitch, 0.76, (p) => Math.abs(semis(p.hz, E4)) <= 0.1)
      expect(arrives, seen).toBeDefined()
      expect((arrives?.t as number) - (start?.t as number), seen).toBeGreaterThan(0.3)
    } finally {
      rack.setParams({ attack: SMOOTH.attack })
    }
  })
})
