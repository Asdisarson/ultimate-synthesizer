import { describe, expect, it } from 'vitest'
import {
  EMPTY_STEP,
  NUDGE_MAX,
  STEP_GATE_MAX,
  STEP_GATE_MIN,
  STEP_NOTES_MAX,
  type Step,
  type StepNote,
  stepAt,
  type Track,
} from './pattern.js'
import {
  KEEP_BARS,
  KEEP_BUFFER_MAX,
  KeepBuffer,
  keepPlace,
  keepSpanMs,
  RECORD_CHORD_WINDOW_MS,
  RECORD_GATE_DEFAULT,
  type RecordGrid,
  type RecordSnap,
  recordChordGroups,
  recordGate,
  recordJoinsChord,
  recordOverdub,
  recordSnap,
  recordToggle,
} from './record.js'

/** A 1/16 grid from beat 0: a step is a quarter of a beat. */
const GRID: RecordGrid = { originBeat: 0, stepBeats: 0.25, length: 16, firstIndex: 0 }
const note = (pitch: number, velocity = 100, gate = 0.5): StepNote => ({
  note: pitch,
  velocity,
  gate,
})
const step = (...pitches: number[]): Step => ({ ...EMPTY_STEP, notes: pitches.map((p) => note(p)) })
const emptyTrack = (length = 16): Track => ({ length, division: '1/16', steps: [] })

const snapOf = (beat: number, grid: RecordGrid): RecordSnap => recordSnap(beat, grid) as RecordSnap

describe('recordSnap', () => {
  it('a beat on the grid is its step with no nudge', () => {
    expect(snapOf(0.75, GRID)).toEqual({ n: 3, index: 3, nudge: 0 })
  })

  it('a beat a little after a step keeps the remainder as a positive nudge', () => {
    const snap = snapOf(0.75 + 0.05, GRID)
    expect(snap.index).toBe(3)
    expect(snap.nudge).toBeCloseTo(0.2, 9)
  })

  it('a beat a little before a step is a negative nudge', () => {
    const snap = snapOf(0.75 - 0.05, GRID)
    expect(snap.index).toBe(3)
    expect(snap.nudge).toBeCloseTo(-0.2, 9)
  })

  it('past the half way it goes to the next step, with a negative nudge', () => {
    const snap = snapOf(0.5 + 0.2, GRID)
    expect(snap.index).toBe(3)
    expect(snap.nudge).toBeCloseTo(-0.2, 9)
  })

  it('a tie goes to the earlier step with +0.5', () => {
    expect(snapOf(0.625, GRID)).toEqual({ n: 2, index: 2, nudge: NUDGE_MAX })
    expect(snapOf(0.625 + 1e-6, GRID).index).toBe(3)
  })

  it('a nudge is never past the model’s range', () => {
    for (let beat = -1; beat < 5; beat += 0.013) {
      const { nudge } = snapOf(beat, GRID)
      expect(Math.abs(nudge)).toBeLessThanOrEqual(NUDGE_MAX)
    }
  })

  it('wraps past the track’s end and before its start', () => {
    expect(snapOf(4, GRID).index).toBe(0)
    expect(snapOf(4.25, GRID).index).toBe(1)
    expect(snapOf(-0.25, GRID).index).toBe(15)
    expect(snapOf(-0.25, GRID).n).toBe(-1)
  })

  it('counts from the grid’s origin and the index the origin stands on', () => {
    const grid: RecordGrid = { originBeat: 10, stepBeats: 0.5, length: 8, firstIndex: 5 }
    expect(snapOf(10, grid).index).toBe(5)
    expect(snapOf(11.5, grid).index).toBe(0)
    expect(snapOf(9.5, grid).index).toBe(4)
    // A negative first index (a place taken from a count) wraps too.
    expect(snapOf(10, { ...grid, firstIndex: -3 }).index).toBe(5)
  })

  it('a triplet grid snaps to thirds', () => {
    const grid: RecordGrid = { ...GRID, stepBeats: 1 / 3 }
    expect(snapOf(2 / 3 + 0.01, grid).index).toBe(2)
    expect(snapOf(2 / 3 + 0.01, grid).nudge).toBeCloseTo(0.03, 9)
  })

  it('float dust on a grid beat is no nudge, and never −0', () => {
    expect(Object.is(snapOf(0.1 + 0.2 - 0.3 + 0.5, GRID).nudge, 0)).toBe(true)
    expect(Object.is(snapOf(0, GRID).nudge, 0)).toBe(true)
  })
})

describe('a beat that is not a number', () => {
  it('snaps to nothing, and Keep writes nothing for it', () => {
    expect(recordSnap(Number.NaN, GRID)).toBeNull()
    expect(recordSnap(Number.POSITIVE_INFINITY, GRID)).toBeNull()
    const placed = keepPlace(
      emptyTrack(),
      [{ engine: 'fm', note: 60, velocity: 100, onMs: 0, offMs: 5 }],
      GRID,
      () => Number.NaN,
      10,
    )
    expect(placed).toEqual({ track: emptyTrack(), written: 0, dropped: 0 })
  })
})

describe('recordGate', () => {
  it('is the held length in steps of the track', () => {
    expect(recordGate(0.5, GRID)).toBeCloseTo(2, 9)
  })

  it('is at least the model’s smallest gate', () => {
    expect(recordGate(0, GRID)).toBe(STEP_GATE_MIN)
    expect(recordGate(-3, GRID)).toBe(STEP_GATE_MIN)
  })

  it('is at most one loop of a short track', () => {
    expect(recordGate(100, { stepBeats: 0.25, length: 4 })).toBe(4)
  })

  it('is at most the model’s largest', () => {
    expect(recordGate(1000, { stepBeats: 0.25, length: 64 })).toBe(STEP_GATE_MAX)
  })

  it('a length that is not a number is the default', () => {
    expect(recordGate(Number.NaN, GRID)).toBe(RECORD_GATE_DEFAULT)
  })
})

describe('the chord window', () => {
  it('is 30 ms, inclusive', () => {
    expect(RECORD_CHORD_WINDOW_MS).toBe(30)
    expect(recordJoinsChord(1000, 1030)).toBe(true)
    expect(recordJoinsChord(1000, 1030.001)).toBe(false)
    expect(recordJoinsChord(1000, 1000)).toBe(true)
  })

  it('a note before the first is not in its chord', () => {
    expect(recordJoinsChord(1000, 999)).toBe(false)
  })

  it('is measured from the first onset, never chained', () => {
    const groups = recordChordGroups([{ onMs: 0 }, { onMs: 25 }, { onMs: 50 }])
    expect(groups.map((g) => g.map((n) => n.onMs))).toEqual([[0, 25], [50]])
  })

  it('exactly 30 ms joins, 30 ms and a hair does not', () => {
    expect(recordChordGroups([{ onMs: 0 }, { onMs: 30 }])).toHaveLength(1)
    expect(recordChordGroups([{ onMs: 0 }, { onMs: 30.001 }])).toHaveLength(2)
  })

  it('sorts by onset first, and an empty list has no chords', () => {
    expect(
      recordChordGroups([{ onMs: 100 }, { onMs: 0 }, { onMs: 10 }]).map((g) => g.length),
    ).toEqual([2, 1])
    expect(recordChordGroups([])).toEqual([])
  })
})

describe('recordOverdub', () => {
  it('adds to an empty step and gives it the nudge', () => {
    const result = recordOverdub(EMPTY_STEP, [note(60), note(64)], -0.2)
    expect(result.added).toEqual([60, 64])
    expect(result.step.nudge).toBe(-0.2)
    expect(result.step.notes.map((n) => n.note)).toEqual([60, 64])
  })

  it('adds to what the step holds and never replaces, keeping the step’s own nudge', () => {
    const held: Step = { ...step(60), nudge: 0.1, probability: 0.5 }
    const result = recordOverdub(held, [note(67)], -0.3)
    expect(result.step.notes.map((n) => n.note)).toEqual([60, 67])
    expect(result.step.nudge).toBe(0.1)
    expect(result.step.probability).toBe(0.5)
  })

  it('skips a pitch the step already holds, and says the same step back when nothing is new', () => {
    const held = step(60)
    const result = recordOverdub(held, [note(60, 20)], 0.3)
    expect(result.step).toBe(held)
    expect(result.added).toEqual([])
    expect(result.dropped).toBe(0)
  })

  it('stops at eight notes and counts the ones left out', () => {
    const full = step(60, 61, 62, 63, 64, 65, 66)
    const result = recordOverdub(full, [note(70), note(71), note(72)], 0)
    expect(result.step.notes).toHaveLength(STEP_NOTES_MAX)
    expect(result.added).toEqual([70])
    expect(result.dropped).toBe(2)
    expect(
      recordOverdub(step(60, 61, 62, 63, 64, 65, 66, 67), [note(1)], 0).step.notes,
    ).toHaveLength(STEP_NOTES_MAX)
  })
})

describe('recordToggle (step entry)', () => {
  it('adds a note at the velocity and gate given', () => {
    const result = recordToggle(EMPTY_STEP, [60], 90, 1)
    expect(result.notes).toEqual([{ note: 60, velocity: 90, gate: 1 }])
  })

  it('a second press of a note the step holds removes it', () => {
    const result = recordToggle(step(60, 64), [60], 90, 1)
    expect(result.notes.map((n) => n.note)).toEqual([64])
  })

  it('a chord whose notes are all in the step comes out whole; one with a note missing adds the missing', () => {
    expect(recordToggle(step(60, 64, 67), [60, 64, 67], 90, 1).notes).toEqual([])
    const partial = recordToggle(step(60), [60, 64, 67], 90, 1)
    expect(partial.notes.map((n) => n.note)).toEqual([60, 64, 67])
  })

  it('the cap is eight: a ninth is not added', () => {
    const full = step(60, 61, 62, 63, 64, 65, 66, 67)
    expect(recordToggle(full, [70], 90, 1)).toEqual(full)
  })

  it('leaves the step’s probability, nudge and locks alone', () => {
    const held: Step = {
      ...step(60),
      probability: 0.4,
      nudge: 0.2,
      locks: [{ param: 'cutoff', value: 500 }],
    }
    const result = recordToggle(held, [64], 90, 1)
    expect(result.probability).toBe(0.4)
    expect(result.nudge).toBe(0.2)
    expect(result.locks).toEqual(held.locks)
  })

  it('no pitches is the step as it was', () => {
    expect(recordToggle(step(60), [], 90, 1)).toEqual(step(60))
  })
})

describe('KeepBuffer', () => {
  it('keeps what is pushed, oldest first, and a note’s release', () => {
    const buffer = new KeepBuffer()
    const kept = buffer.push('fm', 60, 100, 1000)
    buffer.push('fm', 64, 90, 1010)
    buffer.release(kept, 1500)
    expect(buffer.notes.map((n) => [n.note, n.onMs, n.offMs])).toEqual([
      [60, 1000, 1500],
      [64, 1010, null],
    ])
  })

  it('a release is taken once', () => {
    const buffer = new KeepBuffer()
    const kept = buffer.push('fm', 60, 100, 0)
    buffer.release(kept, 10)
    buffer.release(kept, 99)
    expect(kept.offMs).toBe(10)
  })

  it('is bounded in count: past the cap the oldest go first', () => {
    const buffer = new KeepBuffer(3)
    for (let i = 0; i < 5; i++) buffer.push('fm', 60 + i, 100, i)
    expect(buffer.size).toBe(3)
    expect(buffer.notes.map((n) => n.note)).toEqual([62, 63, 64])
  })

  it('the default cap is 2,048', () => {
    expect(KEEP_BUFFER_MAX).toBe(2048)
    const buffer = new KeepBuffer()
    for (let i = 0; i < KEEP_BUFFER_MAX + 100; i++) buffer.push('fm', 60, 100, i)
    expect(buffer.size).toBe(KEEP_BUFFER_MAX)
    expect(buffer.notes[0]?.onMs).toBe(100)
  })

  it('a release of a note the cap already dropped is harmless', () => {
    const buffer = new KeepBuffer(1)
    const gone = buffer.push('fm', 60, 100, 0)
    buffer.push('fm', 62, 100, 1)
    buffer.release(gone, 5)
    expect(buffer.notes.map((n) => n.note)).toEqual([62])
  })

  it('is bounded in time: prune drops what ended before the cutoff and keeps a note still down', () => {
    const buffer = new KeepBuffer()
    const ended = buffer.push('fm', 60, 100, 0)
    buffer.release(ended, 100)
    buffer.push('fm', 62, 100, 50)
    const late = buffer.push('fm', 64, 100, 900)
    buffer.release(late, 950)
    buffer.prune(500)
    // 62 began at 50 but is still down: it stays.
    expect(buffer.notes.map((n) => n.note)).toEqual([62, 64])
  })

  it('clear empties it', () => {
    const buffer = new KeepBuffer()
    buffer.push('fm', 60, 100, 0)
    buffer.clear()
    expect(buffer.size).toBe(0)
  })

  it('eight bars is 32 beats: 16 s at 120 BPM, and longer when slower', () => {
    expect(KEEP_BARS).toBe(8)
    expect(keepSpanMs(120)).toBe(16_000)
    expect(keepSpanMs(60)).toBe(32_000)
  })
})

describe('keepPlace', () => {
  /** 120 BPM, wall-clock ms from beat 0 at 0: a beat is 500 ms. */
  const toBeat = (ms: number) => ms / 500
  const kept = (pitch: number, onMs: number, offMs: number | null = null, velocity = 100) => ({
    engine: 'fm',
    note: pitch,
    velocity,
    onMs,
    offMs,
  })

  it('puts a note on the nearest step with the remainder as its nudge and its held length as its gate', () => {
    // Beat 0.8 is step 3 of 1/16 (0.75) with +0.2 of a step; held a beat: four steps.
    const placed = keepPlace(emptyTrack(), [kept(60, 400, 900)], GRID, toBeat, 5000)
    const at = stepAt(placed.track, 3)
    expect(at.notes).toEqual([{ note: 60, velocity: 100, gate: 4 }])
    expect(at.nudge).toBeCloseTo(0.2, 9)
    expect(placed.written).toBe(1)
  })

  it('lays positions over the track’s own loop length: modulo, in beats', () => {
    // Four beats in on a one-bar (16 step) track is step 0; a track of 6 steps wraps at 1.5 beats.
    const bar = keepPlace(emptyTrack(), [kept(60, 2000, 2100)], GRID, toBeat, 5000)
    expect(stepAt(bar.track, 0).notes).toHaveLength(1)
    const short = keepPlace(
      emptyTrack(6),
      [kept(60, 2750, 4000)],
      { ...GRID, length: 6 },
      toBeat,
      5000,
    )
    // beat 5.5 = n 22 = 22 mod 6 = 4
    expect(stepAt(short.track, 4).notes).toHaveLength(1)
  })

  it('a note still down is held until now', () => {
    const placed = keepPlace(emptyTrack(), [kept(60, 0, null)], GRID, toBeat, 500)
    expect(stepAt(placed.track, 0).notes[0]?.gate).toBe(4)
  })

  it('a chord spread across a step boundary goes whole to the first note’s step with its nudge', () => {
    // Step 3 is at 375 ms, step 4 at 500 ms: the midpoint is 437.5. The first onset (430) is
    // before it, the next two are past it: all three still go to step 3.
    const placed = keepPlace(
      emptyTrack(),
      [kept(60, 430, 600), kept(64, 445, 600), kept(67, 455, 600)],
      GRID,
      toBeat,
      5000,
    )
    const three = stepAt(placed.track, 3)
    expect(three.notes.map((n) => n.note)).toEqual([60, 64, 67])
    expect(stepAt(placed.track, 4).notes).toEqual([])
    expect(three.nudge).toBeCloseTo((430 / 500 - 0.75) / 0.25, 9)
  })

  it('the chord window ends 30 ms after the first onset: a later note is another chord, on its own step', () => {
    const placed = keepPlace(
      emptyTrack(),
      [kept(60, 430, 600), kept(64, 460, 600), kept(67, 460.5, 600)],
      GRID,
      toBeat,
      5000,
    )
    expect(stepAt(placed.track, 3).notes.map((n) => n.note)).toEqual([60, 64])
    // 460.5 ms is 0.921 beats = step 3.68: the next chord, on step 4.
    expect(stepAt(placed.track, 4).notes.map((n) => n.note)).toEqual([67])
  })

  it('adds to what a step holds, never replaces, and skips a pitch it holds', () => {
    const track: Track = { ...emptyTrack(), steps: [{ ...step(48), nudge: 0.1 }] }
    const placed = keepPlace(track, [kept(60, 0, 100), kept(48, 5, 100)], GRID, toBeat, 5000)
    const first = stepAt(placed.track, 0)
    expect(first.notes.map((n) => n.note)).toEqual([48, 60])
    expect(first.nudge).toBe(0.1)
    expect(placed.written).toBe(1)
  })

  it('a ninth note in one step is dropped and counted', () => {
    const track: Track = { ...emptyTrack(), steps: [step(40, 41, 42, 43, 44, 45, 46)] }
    const placed = keepPlace(
      track,
      [kept(60, 0, 100), kept(61, 1, 100), kept(62, 2, 100)],
      GRID,
      toBeat,
      5000,
    )
    expect(stepAt(placed.track, 0).notes).toHaveLength(STEP_NOTES_MAX)
    expect(placed.written).toBe(1)
    expect(placed.dropped).toBe(2)
  })

  it('two passes of the loop fold onto one step; the first note’s nudge stands', () => {
    // Beat 0.2 and beat 4.2 (one bar later) are the same step of a 16-step track.
    const placed = keepPlace(
      emptyTrack(),
      [kept(60, 100, 200), kept(64, 2100, 2200)],
      GRID,
      toBeat,
      5000,
    )
    expect(stepAt(placed.track, 1).notes.map((n) => n.note)).toEqual([60, 64])
  })

  it('velocity is a whole number from 1 to 127', () => {
    const placed = keepPlace(
      emptyTrack(),
      [kept(60, 0, 100, 0.2), kept(62, 600, 700, 200)],
      GRID,
      toBeat,
      5000,
    )
    expect(stepAt(placed.track, 0).notes[0]?.velocity).toBe(1)
    expect(stepAt(placed.track, 5).notes[0]?.velocity).toBe(127)
  })

  it('nothing to place is the track back', () => {
    const track = emptyTrack()
    expect(keepPlace(track, [], GRID, toBeat, 0)).toEqual({ track, written: 0, dropped: 0 })
  })
})
