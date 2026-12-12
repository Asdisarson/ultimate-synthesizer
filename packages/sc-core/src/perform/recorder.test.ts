import { describe, expect, it, vi } from 'vitest'
import {
  EMPTY_STEP,
  type EngineId,
  emptyPattern,
  KEEP_BUFFER_MAX,
  type Pattern,
  RECORD_GATE_DEFAULT,
  type Step,
  type StepNote,
  stepAt,
  type Track,
} from '../engines/index.js'
import { type ClockTimers, PerformanceClock } from './clock.js'
import { isLiveSource, LiveRecorder } from './recorder.js'
import {
  SEQUENCER_START_LEAD_MS,
  Sequencer,
  type SequencerNote,
  type SequencerPlayer,
} from './sequencer.js'

/** A hand-driven time base and timer queue: nothing waits on a real clock. */
function fakeTime(start: number) {
  let now = start
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const api: ClockTimers = {
    setTimeout: (fn, ms) => {
      const id = nextId++
      timers.set(id, { at: now + Math.max(0, ms), fn })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
  }
  return {
    now: () => now,
    timers: api,
    advanceTo(to: number) {
      for (let fired = 0; ; fired++) {
        if (fired > 100_000) throw new Error('timer storm')
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= to)
          .sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].fn()
      }
      now = to
    },
  }
}

interface On {
  readonly engine: EngineId
  readonly notes: readonly SequencerNote[]
  readonly at: number
}

class FakePlayer implements SequencerPlayer {
  readonly ons: On[] = []
  stepOn(engine: EngineId, notes: readonly SequencerNote[], at: number): void {
    this.ons.push({ engine, notes, at })
  }
  stepOff(): void {}
  releaseTracks(): void {}
  /** Every pitch started on `engine`, with its time. */
  pitches(engine: EngineId): [number, number][] {
    return this.ons
      .filter((on) => on.engine === engine)
      .flatMap((on) => on.notes.map((note): [number, number] => [note.note, on.at]))
  }
}

const START = 100_000
/** 120 BPM: a beat is 500 ms, a 1/16 step 125 ms. */
const BEAT = 500
const STEP = 125
const T0 = START + SEQUENCER_START_LEAD_MS

function setup() {
  const time = fakeTime(START)
  const clock = new PerformanceClock({ now: time.now, timers: time.timers })
  const player = new FakePlayer()
  const seq = new Sequencer({
    clock,
    player,
    timers: time.timers,
    onError: (err) => errors.push(err),
  })
  const errors: unknown[] = []
  const rec = new LiveRecorder({ clock, sequencer: seq })
  return { time, clock, player, seq, rec, errors }
}

const loop = (patch: Partial<Track> = {}): Track => ({
  length: 16,
  division: '1/16',
  steps: [],
  ...patch,
})
const pattern = (tracks: Partial<Record<EngineId, Track>>): Pattern => ({
  ...emptyPattern(),
  tracks: { ...emptyPattern().tracks, ...tracks },
})
const note = (pitch: number, velocity = 100, gate = 0.5): StepNote => ({
  note: pitch,
  velocity,
  gate,
})
const pitchesOf = (step: Step) => step.notes.map((held) => held.note)

/** A sequencer playing a 16-step 1/16 track on fm from T0, advanced to `T0 + ms`. */
function playingFm(ms: number, track: Track = loop()) {
  const s = setup()
  s.seq.setPattern(pattern({ fm: track }))
  s.seq.play()
  s.time.advanceTo(T0 + ms)
  return s
}

describe('LiveRecorder: which keys are live', () => {
  it('a track, the arp and a phrase are not live keys; every input is', () => {
    expect(isLiveSource('track:fm')).toBe(false)
    expect(isLiveSource('arp')).toBe(false)
    expect(isLiveSource('play:3')).toBe(false)
    for (const source of ['midi', 'midi:2', 'typing', 'mouse', 'mcp', 'kbd', 'ui']) {
      expect(isLiveSource(source)).toBe(true)
    }
  })

  it('a key of a source that is not live is never buffered, entered or recorded', () => {
    const { rec, seq } = playingFm(1000)
    const before = structuredClone(seq.pattern)
    rec.recordArmed = true
    rec.holdStep('fm', 2)
    for (const source of ['track:fm', 'arp', 'play:1']) rec.keyDown('fm', source, 60, [60], 100)
    expect(rec.buffered).toBe(0)
    expect(seq.pattern).toEqual(before)
  })

  it('a key-up for a key never tapped does nothing', () => {
    const { rec } = setup()
    expect(() => rec.keyUp('play:1', 60)).not.toThrow()
    expect(() => rec.releaseSource('play:1')).not.toThrow()
    expect(rec.buffered).toBe(0)
  })
})

describe('LiveRecorder: live record', () => {
  it('writes the note at the nearest step with the remainder as its nudge, the velocity as played', () => {
    const { rec, seq } = playingFm(1000 + 30)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 87)
    const step = stepAt(seq.pattern.tracks.fm, 8)
    expect(step.notes).toEqual([{ note: 60, velocity: 87, gate: RECORD_GATE_DEFAULT }])
    expect(step.nudge).toBeCloseTo(30 / STEP, 6)
  })

  it('a note just before a step goes to it with a negative nudge', () => {
    const { rec, seq } = playingFm(1000 - 25)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    expect(stepAt(seq.pattern.tracks.fm, 8).nudge).toBeCloseTo(-25 / STEP, 6)
  })

  it('sets the gate when the key is let go: its held length in steps of the track', () => {
    const { rec, seq, time } = playingFm(1000)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(T0 + 1000 + 3 * STEP)
    rec.keyUp('kbd', 60)
    expect(stepAt(seq.pattern.tracks.fm, 8).notes[0]?.gate).toBeCloseTo(3, 6)
  })

  it('a note held longer than the track’s loop ends at one loop', () => {
    const { rec, seq, time } = playingFm(0, loop({ length: 4 }))
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(T0 + 20 * STEP)
    rec.keyUp('kbd', 60)
    expect(stepAt(seq.pattern.tracks.fm, 0).notes[0]?.gate).toBe(4)
  })

  it('overdubs: a second note on the step is added, a pitch it holds is skipped, the ninth is dropped', () => {
    const { rec, seq } = playingFm(1000)
    rec.recordArmed = true
    for (const pitch of [60, 60, 61, 62, 63, 64, 65, 66, 67, 68]) {
      rec.keyDown('fm', 'kbd', pitch, [pitch], 100)
    }
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 8))).toEqual([60, 61, 62, 63, 64, 65, 66, 67])
  })

  it('overdub keeps what the step held: its notes, probability and nudge', () => {
    const held: Step = { ...EMPTY_STEP, notes: [note(48)], probability: 0.5, nudge: -0.1 }
    const steps = Array.from({ length: 16 }, (_, k) => (k === 8 ? held : EMPTY_STEP))
    const { rec, seq } = playingFm(1000 + 30, loop({ steps }))
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    const step = stepAt(seq.pattern.tracks.fm, 8)
    expect(pitchesOf(step)).toEqual([48, 60])
    expect(step.probability).toBe(0.5)
    expect(step.nudge).toBe(-0.1)
  })

  it('a chord spread over a step boundary lands whole on the first note’s step and nudge', () => {
    // Step 8 at 1000, step 9 at 1125: the midpoint is 1062.5.
    const { rec, seq, time } = playingFm(1055)
    rec.recordArmed = true
    rec.keyDown('fm', 'midi', 60, [60], 100)
    time.advanceTo(T0 + 1075)
    rec.keyDown('fm', 'midi', 64, [64], 100)
    time.advanceTo(T0 + 1085)
    rec.keyDown('fm', 'midi', 67, [67], 100)
    const track = seq.pattern.tracks.fm
    expect(pitchesOf(stepAt(track, 8))).toEqual([60, 64, 67])
    expect(stepAt(track, 9).notes).toEqual([])
    expect(stepAt(track, 8).nudge).toBeCloseTo(55 / STEP, 6)
  })

  it('the chord window ends 30 ms after the first onset: a press after it is a chord of its own', () => {
    const { rec, seq, time } = playingFm(1055)
    rec.recordArmed = true
    rec.keyDown('fm', 'midi', 60, [60], 100)
    time.advanceTo(T0 + 1085)
    rec.keyDown('fm', 'midi', 64, [64], 100)
    time.advanceTo(T0 + 1086)
    rec.keyDown('fm', 'midi', 67, [67], 100)
    const track = seq.pattern.tracks.fm
    expect(pitchesOf(stepAt(track, 8))).toEqual([60, 64])
    // 1086 ms is 0.69 of a step past step 8: it goes to step 9, early.
    expect(pitchesOf(stepAt(track, 9))).toEqual([67])
  })

  it('a pipeline chord (several notes of one key) is one chord at one onset', () => {
    const { rec, seq } = playingFm(1020)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60, 64, 67], 100)
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 8))).toEqual([60, 64, 67])
  })

  it('records only while armed and the transport plays', () => {
    const idle = setup()
    idle.rec.recordArmed = true
    idle.seq.setPattern(pattern({ fm: loop() }))
    idle.rec.keyDown('fm', 'kbd', 60, [60], 100)
    expect(idle.seq.pattern.tracks.fm.steps).toEqual([])

    const disarmed = playingFm(1000)
    disarmed.rec.keyDown('fm', 'kbd', 60, [60], 100)
    expect(disarmed.seq.pattern.tracks.fm.steps).toEqual([])

    const stopped = playingFm(1000)
    stopped.rec.recordArmed = true
    stopped.seq.stop()
    stopped.rec.keyDown('fm', 'kbd', 60, [60], 100)
    expect(stopped.seq.pattern.tracks.fm.steps).toEqual([])
  })

  it('records on the engine it was played on, and the play it was never on stays as it was', () => {
    const { rec, seq } = playingFm(1000)
    rec.recordArmed = true
    rec.keyDown('subtractive', 'kbd', 60, [60], 100)
    expect(pitchesOf(stepAt(seq.pattern.tracks.subtractive, 8))).toEqual([60])
    expect(seq.pattern.tracks.fm.steps).toEqual([])
  })

  it('a step written before its turn does not sound the note again in the same pass', () => {
    // Step 4 is at 500, so at 440 it is not taken yet; a press at 440 is 60 ms early (−0.48 of a step).
    const { rec, seq, player, time } = playingFm(440)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    const written = stepAt(seq.pattern.tracks.fm, 4)
    expect(written.nudge).toBeCloseTo(-0.48, 2)
    rec.keyUp('kbd', 60)
    time.advanceTo(T0 + 700)
    expect(player.pitches('fm')).toEqual([])
    // Next loop (2000 ms on, the step's place less its nudge): it plays.
    time.advanceTo(T0 + 2000 + 4 * STEP + 100)
    expect(player.pitches('fm').map(([pitch]) => pitch)).toEqual([60])
    expect(player.pitches('fm')[0]?.[1]).toBeCloseTo(T0 + 2000 + 4 * STEP - 0.48 * STEP, 3)
  })

  it('the step’s other notes still play in that pass; only what the press sounded is left out', () => {
    const held: Step = { ...EMPTY_STEP, notes: [note(48)] }
    const steps = Array.from({ length: 16 }, (_, k) => (k === 4 ? held : EMPTY_STEP))
    const { rec, player, time } = playingFm(440, loop({ steps }))
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(T0 + 700)
    expect(player.pitches('fm').map(([pitch]) => pitch)).toEqual([48])
  })

  it('a step already taken plays the note on the next loop, with nothing left out', () => {
    // 30 ms after step 3 (375): step 3 was taken at 375.
    const { rec, player, time } = playingFm(405)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(T0 + 2000 + 3 * STEP + 100)
    expect(player.pitches('fm').map(([pitch]) => pitch)).toEqual([60])
  })

  it('a gate set after a queued switch lands goes to the slot the note was written to', () => {
    const s = setup()
    s.seq.setPatternAt(0, pattern({ fm: loop() }))
    s.seq.setPatternAt(1, pattern({ fm: loop() }))
    s.seq.play()
    s.time.advanceTo(T0 + 1700)
    s.rec.recordArmed = true
    s.rec.keyDown('fm', 'kbd', 60, [60], 100)
    s.seq.queue(1)
    // The bar line is at 2000: the live pattern is slot 1 by the time the key is let go.
    s.time.advanceTo(T0 + 2300)
    expect(s.seq.current).toBe(1)
    s.rec.keyUp('kbd', 60)
    expect(stepAt(s.seq.patternAt(0).tracks.fm, 14).notes[0]?.gate).toBeCloseTo(4.8, 6)
    expect(s.seq.patternAt(1).tracks.fm.steps).toEqual([])
  })

  it('releaseSource and releaseAll end the notes a source holds', () => {
    const { rec, seq, time } = playingFm(1000)
    rec.recordArmed = true
    rec.keyDown('fm', 'midi', 60, [60], 100)
    rec.keyDown('fm', 'typing', 64, [64], 100)
    time.advanceTo(T0 + 1000 + 2 * STEP)
    rec.releaseSource('midi')
    expect(stepAt(seq.pattern.tracks.fm, 8).notes.map((n) => n.gate)).toEqual([
      2,
      RECORD_GATE_DEFAULT,
    ])
    rec.releaseAll()
    expect(stepAt(seq.pattern.tracks.fm, 8).notes.map((n) => n.gate)).toEqual([2, 2])
  })

  it('a gate set by hand since is left as the user made it', () => {
    const { rec, seq, time } = playingFm(1000)
    rec.recordArmed = true
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    const step = stepAt(seq.pattern.tracks.fm, 8)
    seq.setPattern(
      pattern({
        fm: loop({
          steps: Array.from({ length: 16 }, (_, k) =>
            k === 8
              ? { ...step, notes: [{ ...(step.notes[0] as StepNote), gate: 3 }] }
              : EMPTY_STEP,
          ),
        }),
      }),
    )
    time.advanceTo(T0 + 1500)
    rec.keyUp('kbd', 60)
    expect(stepAt(seq.pattern.tracks.fm, 8).notes[0]?.gate).toBe(3)
  })

  it('arming off forgets the chord in progress', () => {
    const { rec, seq, time } = playingFm(1055)
    rec.recordArmed = true
    rec.keyDown('fm', 'midi', 60, [60], 100)
    rec.recordArmed = false
    rec.recordArmed = true
    time.advanceTo(T0 + 1075)
    rec.keyDown('fm', 'midi', 64, [64], 100)
    // A chord of its own: 1075 is past step 8's midpoint, so step 9.
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 9))).toEqual([64])
  })
})

describe('LiveRecorder: step entry', () => {
  it('a press while a step is held writes it into the step at its velocity and the default gate', () => {
    const { rec, seq } = setup()
    seq.setPattern(pattern({ fm: loop() }))
    rec.holdStep('fm', 5)
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(stepAt(seq.pattern.tracks.fm, 5).notes).toEqual([
      { note: 60, velocity: 90, gate: RECORD_GATE_DEFAULT },
    ])
  })

  it('a second press of a note the step holds removes it', () => {
    const { rec, seq } = setup()
    rec.holdStep('fm', 5)
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    rec.keyUp('kbd', 60)
    rec.keyDown('fm', 'kbd', 64, [64], 90)
    rec.keyUp('kbd', 64)
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 5))).toEqual([64])
  })

  it('a pipeline chord enters whole, and a second press of the chord takes it out whole', () => {
    const { rec, seq } = setup()
    rec.holdStep('fm', 1)
    rec.keyDown('fm', 'kbd', 60, [60, 64, 67], 100)
    rec.keyUp('kbd', 60)
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 1))).toEqual([60, 64, 67])
    rec.keyDown('fm', 'kbd', 60, [60, 64, 67], 100)
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 1))).toEqual([])
  })

  it('stops at eight notes', () => {
    const { rec, seq } = setup()
    rec.holdStep('fm', 0)
    for (let pitch = 40; pitch < 52; pitch++) rec.keyDown('fm', 'kbd', pitch, [pitch], 100)
    expect(stepAt(seq.pattern.tracks.fm, 0).notes).toHaveLength(8)
  })

  it('releaseStep ends it; a key on another engine than the held step’s writes nothing', () => {
    const { rec, seq } = setup()
    rec.holdStep('fm', 5)
    rec.keyDown('subtractive', 'kbd', 60, [60], 90)
    expect(seq.pattern.tracks.subtractive.steps).toEqual([])
    expect(seq.pattern.tracks.fm.steps).toEqual([])
    rec.releaseStep()
    expect(rec.heldStep).toBeNull()
    rec.keyDown('fm', 'kbd', 62, [62], 90)
    expect(seq.pattern.tracks.fm.steps).toEqual([])
  })

  it('the entry wins over record: an armed, playing transport does not also record the press', () => {
    const { rec, seq } = playingFm(1000)
    rec.recordArmed = true
    rec.holdStep('fm', 2)
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 2))).toEqual([60])
    expect(stepAt(seq.pattern.tracks.fm, 8).notes).toEqual([])
  })

  it('the step must be on the track', () => {
    const { rec, seq } = setup()
    seq.setPattern(pattern({ fm: loop({ length: 8 }) }))
    expect(() => rec.holdStep('fm', 8)).toThrow(RangeError)
    expect(() => rec.holdStep('fm', -1)).toThrow(RangeError)
    expect(() => rec.holdStep('fm', 1.5)).toThrow(RangeError)
    expect(() => rec.holdStep('nope' as EngineId, 0)).toThrow(RangeError)
    rec.holdStep('fm', 7)
    expect(rec.heldStep).toEqual({ engine: 'fm', index: 7, slot: 0 })
  })

  it('writes the live slot of the bank', () => {
    const { rec, seq } = setup()
    seq.queue(3)
    rec.holdStep('fm', 0)
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(pitchesOf(stepAt(seq.patternAt(3).tracks.fm, 0))).toEqual([60])
    expect(seq.patternAt(0).tracks.fm.steps).toEqual([])
  })
})

describe('LiveRecorder: the rolling buffer and Keep', () => {
  it('fills with the transport stopped and record off', () => {
    const { rec, time } = setup()
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(START + 100)
    rec.keyUp('kbd', 60)
    expect(rec.buffered).toBe(1)
  })

  it('keep puts the notes on the track of the engine each was played on, then empties the buffer', () => {
    const { rec, seq, time } = setup()
    seq.setPattern(pattern({ fm: loop(), subtractive: loop() }))
    // Beat 0 of the free-running grid is START: step 0, step 4 (500 ms) and a note on another engine.
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(START + 125)
    rec.keyUp('kbd', 60)
    time.advanceTo(START + BEAT)
    rec.keyDown('fm', 'kbd', 64, [64], 80)
    rec.keyDown('subtractive', 'mouse', 36, [36], 70)
    time.advanceTo(START + BEAT + 250)
    const result = rec.keep()
    expect(result).toEqual({ written: 3, dropped: 0, engines: ['subtractive', 'fm'] })
    const fm = seq.pattern.tracks.fm
    expect(stepAt(fm, 0).notes).toEqual([{ note: 60, velocity: 100, gate: 1 }])
    // Still down at keep: held until now (250 ms = two steps).
    expect(stepAt(fm, 4).notes).toEqual([{ note: 64, velocity: 80, gate: 2 }])
    expect(stepAt(seq.pattern.tracks.subtractive, 4).notes).toEqual([
      { note: 36, velocity: 70, gate: 2 },
    ])
    expect(rec.buffered).toBe(0)
    expect(rec.keep()).toEqual({ written: 0, dropped: 0, engines: [] })
  })

  it('quantises with a nudge, as record does, and keeps a chord’s first nudge', () => {
    const { rec, seq, time } = setup()
    time.advanceTo(START + 55)
    rec.keyDown('fm', 'midi', 60, [60], 100)
    time.advanceTo(START + 75)
    rec.keyDown('fm', 'midi', 64, [64], 100)
    rec.keep()
    // 55 ms is 0.44 of step 0; 75 ms is past the midpoint (62.5) but in the chord.
    const step = stepAt(seq.pattern.tracks.fm, 0)
    expect(pitchesOf(step)).toEqual([60, 64])
    expect(step.nudge).toBeCloseTo(55 / STEP, 6)
  })

  it('lays the notes over the track’s loop: the position modulo its length', () => {
    const { rec, seq, time } = setup()
    seq.setPattern(pattern({ fm: loop({ length: 6 }) }))
    // 3 beats in is step 12 of a 1/16 grid: 12 mod 6 = 0; and 1.25 beats is step 5.
    time.advanceTo(START + 3 * BEAT)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(START + 3 * BEAT + 1 * STEP)
    rec.keyDown('fm', 'kbd', 62, [62], 100)
    rec.keep()
    const track = seq.pattern.tracks.fm
    expect(pitchesOf(stepAt(track, 0))).toEqual([60])
    expect(pitchesOf(stepAt(track, 1))).toEqual([62])
  })

  it('a division of its own: a triplet track snaps to thirds of a beat', () => {
    const { rec, seq, time } = setup()
    seq.setPattern(pattern({ fm: loop({ division: '1/8t' }) }))
    // 1/8t is a third of a beat (166.67 ms): 340 ms is step 2 (333.3) and 6.7 ms late.
    time.advanceTo(START + 340)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    rec.keep()
    const step = stepAt(seq.pattern.tracks.fm, 2)
    expect(pitchesOf(step)).toEqual([60])
    expect(step.nudge).toBeCloseTo(6.667 / 166.667, 3)
  })

  it('adds to what a step holds and does not double a pass that was just recorded', () => {
    const { rec, seq, time } = playingFm(1000)
    rec.recordArmed = true
    time.advanceTo(T0 + 1030)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(T0 + 1250)
    rec.keyUp('kbd', 60)
    const before = seq.pattern.tracks.fm
    const result = rec.keep()
    expect(result.written).toBe(0)
    expect(seq.pattern.tracks.fm).toEqual(before)
  })

  it('while the transport plays, a track is laid out from its own place', () => {
    const { rec, seq, time } = playingFm(2000 + 5 * STEP)
    // The loop began at T0; now the second pass is at step 5. A note pressed at step 9 of the first.
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(T0 + 2000 + 6 * STEP)
    rec.keyUp('kbd', 60)
    rec.keep()
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 5))).toEqual([60])
    expect(seq.pattern.tracks.fm.steps[5]?.notes[0]?.gate).toBeCloseTo(1, 6)
  })

  it('noodling before play: the notes keep their place against the grid play puts beat 0 on', () => {
    const { rec, seq, time } = setup()
    seq.setPattern(pattern({ fm: loop() }))
    // Played at START + 75 and START + 200; play at START + 300 anchors beat 0 at START + 325.
    time.advanceTo(START + 75)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    rec.keyUp('kbd', 60)
    time.advanceTo(START + 200)
    rec.keyDown('fm', 'kbd', 62, [62], 100)
    rec.keyUp('kbd', 62)
    time.advanceTo(START + 300)
    seq.play()
    time.advanceTo(START + 300 + SEQUENCER_START_LEAD_MS + 100)
    rec.keep()
    // Against the new grid they are 2 and 1 steps before beat 0: the loop's last steps but one.
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 14))).toEqual([60])
    expect(pitchesOf(stepAt(seq.pattern.tracks.fm, 15))).toEqual([62])
  })

  it('a clock with no running grid takes the first buffered note as beat 0', () => {
    const { rec, seq, clock, time } = setup()
    clock.set({ source: 'midi' })
    expect(clock.running).toBe(false)
    time.advanceTo(START + 777)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(START + 777 + BEAT)
    rec.keyDown('fm', 'kbd', 64, [64], 100)
    rec.keep()
    const track = seq.pattern.tracks.fm
    expect(pitchesOf(stepAt(track, 0))).toEqual([60])
    expect(pitchesOf(stepAt(track, 4))).toEqual([64])
  })

  it('keeps no more than eight bars: older notes are gone', () => {
    const { rec, seq, time } = setup()
    // Eight bars at 120 BPM are 16 s.
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    rec.keyUp('kbd', 60)
    time.advanceTo(START + 15_000)
    rec.keyDown('fm', 'kbd', 62, [62], 100)
    rec.keyUp('kbd', 62)
    time.advanceTo(START + 16_500)
    rec.keyDown('fm', 'kbd', 64, [64], 100)
    expect(rec.keep().written).toBe(2)
    expect(
      seq.pattern.tracks.fm.steps.flatMap((step) => step.notes.map((n) => n.note)).sort(),
    ).toEqual([62, 64])
  })

  it('a slower tempo keeps longer: eight bars at 60 BPM are 32 s', () => {
    const { rec, clock, time } = setup()
    clock.set({ bpm: 60 })
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    rec.keyUp('kbd', 60)
    time.advanceTo(START + 30_000)
    expect(rec.keep().written).toBe(1)
  })

  it('holds at most 2,048 notes, the oldest dropped first', () => {
    const { rec } = setup()
    for (let i = 0; i < KEEP_BUFFER_MAX + 50; i++) {
      rec.keyDown('fm', `kbd${i}`, 60, [60], 100)
      rec.keyUp(`kbd${i}`, 60)
    }
    expect(rec.buffered).toBe(KEEP_BUFFER_MAX)
  })

  it('a key pressed again before it was let go ends the first press', () => {
    const { rec, seq, time } = setup()
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(START + 250)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    time.advanceTo(START + 500)
    rec.keyUp('kbd', 60)
    rec.keep()
    // The first held 250 ms (two steps), the second 250 ms: both on their own steps.
    expect(stepAt(seq.pattern.tracks.fm, 0).notes[0]?.gate).toBe(2)
    expect(stepAt(seq.pattern.tracks.fm, 2).notes[0]?.gate).toBe(2)
  })

  it('a step that already holds eight notes drops the rest and says so', () => {
    const { rec, seq } = setup()
    seq.setPattern(
      pattern({
        fm: loop({
          steps: [{ ...EMPTY_STEP, notes: [40, 41, 42, 43, 44, 45, 46, 47].map((p) => note(p)) }],
        }),
      }),
    )
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    expect(rec.keep()).toEqual({ written: 0, dropped: 1, engines: [] })
    expect(rec.buffered).toBe(0)
  })

  it('keep writes the live slot of the bank', () => {
    const { rec, seq } = setup()
    seq.queue(2)
    rec.keyDown('fm', 'kbd', 60, [60], 100)
    rec.keep()
    expect(pitchesOf(stepAt(seq.patternAt(2).tracks.fm, 0))).toEqual([60])
    expect(seq.patternAt(0).tracks.fm.steps).toEqual([])
  })
})

describe('Sequencer.trackGrid', () => {
  it('is the clock’s beat 0 while stopped, the run’s own place while it plays', () => {
    const { seq, time } = setup()
    seq.setPattern(pattern({ fm: loop({ division: '1/8' }) }))
    const stopped = seq.trackGrid('fm')
    expect(stopped.live).toBe(false)
    expect(stopped.grid).toEqual({ originBeat: 0, stepBeats: 0.5, length: 16, firstIndex: 0 })
    seq.play()
    time.advanceTo(T0 + 3 * 250 + 10)
    const live = seq.trackGrid('fm')
    expect(live.live).toBe(true)
    expect(live.grid.originBeat).toBe(0)
    // Four steps taken (0-3): the next is index 4 at count 4, so grid number 0 is index 0.
    expect(live.grid.firstIndex % 16).toBe(0)
  })

  it('a pattern that joins the grid on a whole beat counts from that beat', () => {
    const time = fakeTime(START)
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const seq = new Sequencer({
      clock,
      player: new FakePlayer(),
      timers: time.timers,
      mayAnchor: () => false,
    })
    seq.setPattern(pattern({ fm: loop() }))
    time.advanceTo(START + 130)
    seq.play()
    time.advanceTo(START + BEAT + 10)
    expect(seq.trackGrid('fm').grid.originBeat).toBe(1)
  })
})

describe('LiveRecorder: review fixes', () => {
  it('a press consumed by step entry is not put in the rolling buffer', () => {
    const { rec } = setup()
    rec.holdStep('fm', 2)
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(rec.buffered).toBe(0)
    // On another engine the held step takes nothing: it is buffered as any key.
    rec.keyDown('subtractive', 'kbd', 62, [62], 90)
    expect(rec.buffered).toBe(1)
  })

  it('a held step the track no longer has is released and nothing is written', () => {
    const { rec, seq } = setup()
    seq.setPattern(pattern({ fm: loop() }))
    rec.holdStep('fm', 10)
    seq.setPattern(pattern({ fm: loop({ length: 8 }) }))
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(rec.heldStep).toBeNull()
    expect(seq.pattern.tracks.fm.steps).toEqual([])
  })

  it('a pattern switch clears the hold, and the press goes nowhere in the new pattern', () => {
    const { rec, seq } = setup()
    rec.holdStep('fm', 2)
    seq.queue(3)
    expect(rec.heldStep).toBeNull()
    rec.keyDown('fm', 'kbd', 60, [60], 90)
    expect(seq.patternAt(3).tracks.fm.steps).toEqual([])
  })

  it('markHeard is only called for a press that sounds now', () => {
    const quiet = playingFm(440)
    const spy = vi.spyOn(quiet.seq, 'markHeard')
    quiet.rec.recordArmed = true
    quiet.rec.keyDown('fm', 'kbd', 60, [60], 100, false)
    expect(spy).not.toHaveBeenCalled()
    expect(stepAt(quiet.seq.pattern.tracks.fm, 4).notes).toHaveLength(1)
    quiet.rec.keyDown('fm', 'kbd', 64, [64], 100)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('a throw while recording leaves no stale open key', () => {
    const { rec, seq, time } = playingFm(1000)
    rec.recordArmed = true
    const spy = vi.spyOn(seq, 'patternAt').mockImplementation(() => {
      throw new Error('boom')
    })
    expect(() => rec.keyDown('fm', 'kbd', 60, [60], 100)).toThrow('boom')
    spy.mockRestore()
    time.advanceTo(T0 + 1500)
    rec.keyUp('kbd', 60)
    expect(seq.pattern.tracks.fm.steps).toEqual([])
  })
})
