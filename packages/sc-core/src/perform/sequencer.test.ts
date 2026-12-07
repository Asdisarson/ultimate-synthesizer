import { describe, expect, it } from 'vitest'
import {
  type Division,
  EMPTY_STEP,
  type EngineId,
  emptyPattern,
  type Pattern,
  type Step,
  type StepLock,
  type StepNote,
  type Track,
} from '../engines/index.js'
import { type ClockTimers, PerformanceClock } from './clock.js'
import { LOOKAHEAD_MS } from './scheduler.js'
import {
  SEQUENCER_START_LEAD_MS,
  Sequencer,
  type SequencerNote,
  type SequencerPlayer,
} from './sequencer.js'

/** A hand-driven time base and timer queue (as in arp.test.ts): nothing waits on a real clock. */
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
    /** Jump without running the timers that fell due: a stalled event loop. */
    stallTo(to: number) {
      now = to
    },
  }
}

type Call =
  | {
      op: 'on'
      engine: EngineId
      notes: readonly SequencerNote[]
      at: number
      sentAt: number
      locks?: readonly StepLock[]
    }
  | { op: 'off'; engine: EngineId; keys: readonly number[]; at: number; sentAt: number }
  | { op: 'release' }

class FakePlayer implements SequencerPlayer {
  readonly calls: Call[] = []
  failNext: Error | null = null
  constructor(readonly now: () => number) {}

  stepOn(
    engine: EngineId,
    notes: readonly SequencerNote[],
    at: number,
    locks?: readonly StepLock[],
  ): void {
    if (this.failNext) {
      const err = this.failNext
      this.failNext = null
      throw err
    }
    this.calls.push({ op: 'on', engine, notes, at, sentAt: this.now(), ...(locks && { locks }) })
  }
  stepOff(engine: EngineId, keys: readonly number[], at: number): void {
    this.calls.push({ op: 'off', engine, keys, at, sentAt: this.now() })
  }
  releaseTracks(): void {
    this.calls.push({ op: 'release' })
  }
  ons(engine?: EngineId) {
    return this.calls.filter(
      (c): c is Extract<Call, { op: 'on' }> =>
        c.op === 'on' && (engine === undefined || c.engine === engine),
    )
  }
  offs(engine?: EngineId) {
    return this.calls.filter(
      (c): c is Extract<Call, { op: 'off' }> =>
        c.op === 'off' && (engine === undefined || c.engine === engine),
    )
  }
  /** The first note of every step `engine` played, in order. */
  notes(engine: EngineId) {
    return this.ons(engine).map((c) => c.notes[0]?.note)
  }
  times(engine: EngineId) {
    return this.ons(engine).map((c) => c.at)
  }
}

const START = 100_000
/** 120 BPM: a beat is 500 ms, a 1/16 step 125 ms. */
const BEAT = 500
const STEP = 125
const T0 = START + SEQUENCER_START_LEAD_MS

const n = (note: number, velocity = 100, gate = 0.5): StepNote => ({ note, velocity, gate })
const step = (note: number, patch: Partial<Step> = {}): Step => ({
  ...EMPTY_STEP,
  notes: [n(note)],
  ...patch,
})

/** A track with `steps` from its first step on. */
function track(steps: readonly Step[], patch: Partial<Track> = {}): Track {
  return { length: steps.length, division: '1/16', steps, ...patch }
}

function pattern(tracks: Partial<Record<EngineId, Track>>): Pattern {
  return { tracks: { ...emptyPattern().tracks, ...tracks } }
}

function setup(opts: { random?: () => number; mayAnchor?: () => boolean } = {}) {
  const time = fakeTime(START)
  const clock = new PerformanceClock({ now: time.now, timers: time.timers })
  const player = new FakePlayer(time.now)
  const errors: unknown[] = []
  const seq = new Sequencer({
    clock,
    player,
    timers: time.timers,
    onError: (err) => errors.push(err),
    ...opts,
  })
  return { time, clock, player, seq, errors }
}

/** A small seeded generator (mulberry32): the same draws every run. */
function seeded(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const near = (actual: readonly number[], expected: readonly number[]) => {
  expect(actual).toHaveLength(expected.length)
  actual.forEach((at, i) => {
    expect(at).toBeCloseTo(expected[i] as number, 6)
  })
}

describe('Sequencer: the transport', () => {
  it('is stopped until play, and plays nothing', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60)]) }))
    time.advanceTo(START + 1000)
    expect(seq.playing).toBe(false)
    expect(player.calls).toEqual([])
  })

  it('starts the pattern a lead ahead and puts the clock’s beat 0 there', () => {
    const { seq, player, clock, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62)]) }))
    seq.play()
    expect(seq.playing).toBe(true)
    expect(clock.beatAt(T0)).toBeCloseTo(0, 9)
    time.advanceTo(T0 + STEP)
    near(player.times('subtractive').slice(0, 2), [T0, T0 + STEP])
    expect(player.notes('subtractive').slice(0, 2)).toEqual([60, 62])
  })

  it('never schedules a step or a release further ahead than the lookahead', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62), step(64)]) }))
    seq.play()
    time.advanceTo(T0 + 20 * STEP)
    const timed = player.calls.filter((c) => c.op !== 'release')
    expect(timed.length).toBeGreaterThan(30)
    for (const call of timed) expect(call.at - call.sentAt).toBeLessThanOrEqual(LOOKAHEAD_MS)
  })

  it('play while playing changes nothing', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62)]) }))
    seq.play()
    time.advanceTo(T0 + STEP)
    seq.play()
    time.advanceTo(T0 + 3 * STEP)
    near(player.times('subtractive'), [T0, T0 + STEP, T0 + 2 * STEP, T0 + 3 * STEP])
  })

  it('stop releases every track’s voices and schedules nothing more', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60, { notes: [n(60, 100, 4)] })]) }))
    seq.play()
    time.advanceTo(T0 + 10)
    seq.stop()
    expect(seq.playing).toBe(false)
    const before = player.calls.length
    expect(player.calls.at(-1)).toEqual({ op: 'release' })
    time.advanceTo(T0 + 20 * STEP)
    // Not even the long note's own release: stop ended it.
    expect(player.calls).toHaveLength(before)
  })

  it('stop without release sends nothing: a CmdPeriod has freed every node', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60)]) }))
    seq.play()
    time.advanceTo(T0 + 10)
    const before = player.calls.length
    seq.stop({ release: false })
    time.advanceTo(T0 + 20 * STEP)
    expect(seq.playing).toBe(false)
    expect(player.calls).toHaveLength(before)
  })

  it('plays from the top again after a stop', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62), step(64)]) }))
    seq.play()
    time.advanceTo(T0 + STEP)
    seq.stop()
    player.calls.length = 0
    time.advanceTo(START + 2000)
    seq.play()
    time.advanceTo(START + 2000 + SEQUENCER_START_LEAD_MS)
    expect(player.notes('subtractive')).toEqual([60])
    near(player.times('subtractive'), [START + 2000 + SEQUENCER_START_LEAD_MS])
  })

  it('joins the grid at the next beat when it may not move it', () => {
    const { seq, player, time } = setup({ mayAnchor: () => false })
    seq.setPattern(pattern({ subtractive: track([step(60), step(62)]) }))
    time.advanceTo(START + 130)
    seq.play()
    time.advanceTo(START + BEAT + STEP)
    // The clock's beat 0 stayed at START: the pattern starts on beat 1.
    near(player.times('subtractive'), [START + BEAT, START + BEAT + STEP])
  })

  it('ignores a stop while stopped', () => {
    const { seq, player } = setup()
    seq.stop()
    expect(player.calls).toEqual([])
  })
})

describe('Sequencer: step times', () => {
  it.each([
    ['1/16', 125],
    ['1/8', 250],
    ['1/4', 500],
    ['1/8t', 500 / 3],
    ['1/16d', 187.5],
    ['1/32', 62.5],
  ] as const)('a %s track steps every %f ms at 120 BPM', (division, ms) => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({
        fm: track([step(60), step(61), step(62), step(63)], { division: division as Division }),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 3 * ms)
    near(player.times('fm').slice(0, 4), [T0, T0 + ms, T0 + 2 * ms, T0 + 3 * ms])
  })

  it('steps each track on its own division at once', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({
        subtractive: track([step(60)], { division: '1/8' }),
        fm: track([step(72)], { division: '1/8t' }),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 500)
    near(player.times('subtractive'), [T0, T0 + 250, T0 + 500])
    near(player.times('fm'), [T0, T0 + 500 / 3, T0 + 1000 / 3, T0 + 500])
  })

  it('sounds a nudged step that part of its own step off the grid', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({
        subtractive: track([
          step(60),
          step(62, { nudge: 0.5 }),
          step(64, { nudge: -0.25 }),
          step(65),
        ]),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 3 * STEP)
    near(player.times('subtractive').slice(0, 4), [
      T0,
      T0 + 1.5 * STEP,
      T0 + 1.75 * STEP,
      T0 + 3 * STEP,
    ])
  })

  it('starts a first step nudged early at the start: nothing sounds before play', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60, { nudge: -0.5 }), step(62)]) }))
    seq.play()
    time.advanceTo(T0 + 2 * STEP)
    // The second time round it is early, as written.
    near(player.times('subtractive'), [T0, T0 + STEP, T0 + 1.5 * STEP])
  })

  it('follows a tempo change from the next step, never playing one again', () => {
    const { seq, player, clock, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62), step(64), step(65)]) }))
    seq.play()
    time.advanceTo(T0 + STEP + 10)
    clock.set({ bpm: 60 })
    time.advanceTo(T0 + 5 * STEP)
    // Step 2 was a step after step 1 at 120; from the change the beat runs at half speed.
    const changeAt = T0 + STEP + 10
    const step2 = changeAt + (STEP - 10) * 2
    expect(player.notes('subtractive')).toEqual([60, 62, 64, 65])
    near(player.times('subtractive'), [T0, T0 + STEP, step2, step2 + 2 * STEP])
  })

  it('skips the steps a stalled loop missed rather than playing them in a burst', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62), step(64), step(65)]) }))
    seq.play()
    time.advanceTo(T0)
    time.stallTo(T0 + 6 * STEP + 5)
    time.advanceTo(T0 + 8 * STEP)
    const times = player.times('subtractive')
    // Step 0 played; steps 1-5 were missed; step 6 is 5 ms late and still plays.
    near(times, [T0, T0 + 6 * STEP, T0 + 7 * STEP, T0 + 8 * STEP])
    expect(player.notes('subtractive')).toEqual([60, 64, 65, 60])
  })
})

describe('Sequencer: a clock that gives no time', () => {
  it('sends nothing and never spins when a step has no finite time', () => {
    const { seq, player, clock, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60)]) }))
    // Bounded, so a regression fails here instead of hanging the run.
    let calls = 0
    ;(clock as { timeAt: PerformanceClock['timeAt'] }).timeAt = () => {
      if (++calls > 10_000) throw new Error('the pump is spinning')
      return Number.NaN
    }
    seq.play()
    time.advanceTo(T0 + 4 * STEP)
    expect(player.ons()).toEqual([])
  })
})

describe('Sequencer: each track loops on its own', () => {
  it('wraps a track at its length while another runs on', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({
        subtractive: track([step(60), step(61), step(62)]),
        fm: track([step(70), step(71), step(72), step(73)]),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 7 * STEP)
    expect(player.notes('subtractive')).toEqual([60, 61, 62, 60, 61, 62, 60, 61])
    expect(player.notes('fm')).toEqual([70, 71, 72, 73, 70, 71, 72, 73])
  })

  it('plays only the steps inside the track’s length', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({ subtractive: track([step(60), step(61), step(62), step(63)], { length: 2 }) }),
    )
    seq.play()
    time.advanceTo(T0 + 4 * STEP)
    expect(player.notes('subtractive')).toEqual([60, 61, 60, 61, 60])
  })

  it('rests on an empty step and on one past the steps written', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), EMPTY_STEP], { length: 4 }) }))
    seq.play()
    time.advanceTo(T0 + 5 * STEP)
    near(player.times('subtractive'), [T0, T0 + 4 * STEP])
  })

  it('plays a new pattern from the next step, at the place each track was', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(61), step(62), step(63)]) }))
    seq.play()
    time.advanceTo(T0 + STEP)
    seq.setPattern(pattern({ subtractive: track([step(70), step(71), step(72), step(73)]) }))
    time.advanceTo(T0 + 3 * STEP)
    expect(player.notes('subtractive')).toEqual([60, 61, 72, 73])
  })

  it('takes a new division from the next step on, with no gap or overlap', () => {
    const { seq, player, time } = setup()
    const steps = [step(60), step(61), step(62), step(63)]
    seq.setPattern(pattern({ subtractive: track(steps) }))
    seq.play()
    time.advanceTo(T0 + STEP)
    seq.setPattern(pattern({ subtractive: track(steps, { division: '1/8' }) }))
    time.advanceTo(T0 + 2 * STEP + 250)
    near(player.times('subtractive'), [T0, T0 + STEP, T0 + 2 * STEP, T0 + 2 * STEP + 250])
  })

  it('wraps at once when the track is made shorter than where it stands', () => {
    const { seq, player, time } = setup()
    const steps = [step(60), step(61), step(62), step(63)]
    seq.setPattern(pattern({ subtractive: track(steps) }))
    seq.play()
    time.advanceTo(T0 + 2 * STEP)
    seq.setPattern(pattern({ subtractive: track(steps, { length: 2 }) }))
    time.advanceTo(T0 + 4 * STEP)
    expect(player.notes('subtractive')).toEqual([60, 61, 62, 61, 60])
  })

  it('refuses a pattern that breaks the model’s limits, keeping the one it has', () => {
    const { seq } = setup()
    const good = pattern({ subtractive: track([step(60)]) })
    seq.setPattern(good)
    expect(() =>
      seq.setPattern(pattern({ subtractive: track([step(60)], { length: 65 }) })),
    ).toThrow()
    expect(seq.pattern).toEqual(good)
  })
})

describe('Sequencer: a step’s notes', () => {
  it('hands the player a whole step at once, each note with its velocity and a key of its own', () => {
    const { seq, player, time } = setup()
    const chord = Array.from({ length: 8 }, (_, i) => n(60 + i, 50 + i))
    seq.setPattern(pattern({ subtractive: track([{ ...EMPTY_STEP, notes: chord }]) }))
    seq.play()
    time.advanceTo(T0 + STEP)
    const [first, second] = player.ons('subtractive')
    expect(first?.notes.map(({ note, velocity }) => ({ note, velocity }))).toEqual(
      chord.map(({ note, velocity }) => ({ note, velocity })),
    )
    const keys = [...(first?.notes ?? []), ...(second?.notes ?? [])].map((note) => note.key)
    expect(new Set(keys).size).toBe(16)
  })

  it('ends each note its gate in steps after the step sounds, nudge and all', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({
        subtractive: track(
          [{ ...EMPTY_STEP, nudge: 0.5, notes: [n(60, 100, 0.5), n(64, 100, 2)] }],
          { length: 8 },
        ),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 4 * STEP)
    const [on] = player.ons('subtractive')
    const offs = player.offs('subtractive')
    near([on?.at ?? 0], [T0 + 0.5 * STEP])
    near(
      offs.map((off) => off.at),
      [T0 + STEP, T0 + 2.5 * STEP],
    )
    expect(offs.map((off) => off.keys)).toEqual([[on?.notes[0]?.key], [on?.notes[1]?.key]])
  })

  it('ends the notes of a step that share a gate together, in one call', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({
        subtractive: track([{ ...EMPTY_STEP, notes: [n(60), n(64), n(67)] }], { length: 8 }),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 2 * STEP)
    const offs = player.offs('subtractive')
    expect(offs).toHaveLength(1)
    expect(offs[0]?.keys).toHaveLength(3)
  })

  it('holds a note over the track’s loop when its gate is longer', () => {
    const { seq, player, time } = setup()
    seq.setPattern(
      pattern({ subtractive: track([step(60, { notes: [n(60, 100, 3)] }), step(62)]) }),
    )
    seq.play()
    time.advanceTo(T0 + 3 * STEP)
    near(
      [player.offs('subtractive').find((off) => off.at > T0 + 2.9 * STEP)?.at ?? 0],
      [T0 + 3 * STEP],
    )
  })

  it('ends a note on the new tempo when it changes while the note is held', () => {
    const { seq, player, clock, time } = setup()
    seq.setPattern(
      pattern({ subtractive: track([step(60, { notes: [n(60, 100, 2)] })], { length: 16 }) }),
    )
    seq.play()
    time.advanceTo(T0 + STEP)
    clock.set({ bpm: 60 })
    time.advanceTo(T0 + 4 * STEP)
    // One step was left of the gate: at 60 BPM it takes two.
    near(
      player.offs('subtractive').map((off) => off.at),
      [T0 + 3 * STEP],
    )
  })

  it('reports a step the player refused and steps on', () => {
    const { seq, player, errors, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62)]) }))
    player.failNext = new Error('queue full')
    seq.play()
    time.advanceTo(T0 + STEP)
    expect(errors).toHaveLength(1)
    expect(player.notes('subtractive')).toEqual([62])
    // The refused step has no release of its own.
    time.advanceTo(T0 + 1.6 * STEP)
    expect(player.offs('subtractive')).toHaveLength(1)
  })
})

describe('Sequencer: param locks (#128)', () => {
  it('hands the player a step’s locks with its notes, and none for a step without', () => {
    const { seq, player, time } = setup()
    const locks = [{ param: 'cutoff', value: 300 }]
    seq.setPattern(pattern({ subtractive: track([step(60, { locks }), step(62)]) }))
    seq.play()
    time.advanceTo(T0 + STEP)
    const [locked, plain] = player.ons('subtractive')
    expect(locked?.locks).toEqual(locks)
    expect(plain?.locks).toBeUndefined()
  })

  it('refuses a pattern with a lock its track’s engine can’t take, keeping the one it has', () => {
    const { seq } = setup()
    const good = pattern({ subtractive: track([step(60)]) })
    seq.setPattern(good)
    for (const locks of [
      [{ param: 'cutoff', value: 99_999 }],
      [{ param: 'index', value: 1 }],
      [{ param: 'freq', value: 440 }],
    ]) {
      expect(() => seq.setPattern(pattern({ subtractive: track([step(60, { locks })]) }))).toThrow()
    }
    expect(seq.pattern).toEqual(good)
  })
})

describe('Sequencer: probability', () => {
  const half = pattern({ subtractive: track([step(60, { probability: 0.5 })]) })

  it('plays the same steps every run from the same seed', () => {
    const run = (seed: number) => {
      const { seq, player, time } = setup({ random: seeded(seed) })
      seq.setPattern(half)
      seq.play()
      time.advanceTo(T0 + 63 * STEP)
      return player.times('subtractive').map((at) => Math.round((at - T0) / STEP))
    }
    const first = run(7)
    expect(run(7)).toEqual(first)
    expect(run(8)).not.toEqual(first)
    // Half of 64 steps, give or take.
    expect(first.length).toBeGreaterThan(20)
    expect(first.length).toBeLessThan(44)
  })

  it('never plays a step at 0 % and always one at 100 %, whatever is drawn', () => {
    const { seq, player, time } = setup({ random: () => 0.999 })
    seq.setPattern(
      pattern({
        subtractive: track([step(60, { probability: 0 })]),
        fm: track([step(72, { probability: 1 })]),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 7 * STEP)
    expect(player.ons('subtractive')).toHaveLength(0)
    expect(player.ons('fm')).toHaveLength(8)
  })

  it('draws once per step with a chance, so a rest or a certain step never shifts the draws', () => {
    let draws = 0
    const { seq, time } = setup({
      random: () => {
        draws += 1
        return 0.1
      },
    })
    seq.setPattern(
      pattern({
        subtractive: track([step(60, { probability: 0.5 }), step(62), EMPTY_STEP, step(64)]),
      }),
    )
    seq.play()
    time.advanceTo(T0 + 7 * STEP)
    expect(draws).toBe(2)
  })
})

describe('Sequencer: on MIDI clock', () => {
  function midi() {
    const made = setup()
    made.clock.set({ source: 'midi' })
    made.clock.handshake({ timeOrigin: 1, now: 0 }, START)
    return made
  }

  it('waits for the clock to run, then plays from beat 0', () => {
    const { seq, player, clock, time } = midi()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62)]) }))
    seq.play()
    time.advanceTo(START + 300)
    expect(seq.playing).toBe(true)
    expect(player.calls).toEqual([])
    // Start: beat 0 falls 10 ms from now on main's time base.
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 310, running: true })
    time.advanceTo(START + 310 + STEP)
    near(player.times('subtractive'), [START + 310, START + 310 + STEP])
  })

  it('takes a beat that fell just before it looked, rather than start a beat late', () => {
    const { seq, player, clock, time } = midi()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62)]) }))
    seq.play()
    time.advanceTo(START + 300)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 290, running: true })
    time.advanceTo(START + 290 + STEP)
    near(player.times('subtractive'), [START + 290, START + 290 + STEP])
  })

  it('releases its voices when the clock stops, and starts from the top when it runs again', () => {
    const { seq, player, clock, time } = midi()
    seq.setPattern(pattern({ subtractive: track([step(60), step(62), step(64)]) }))
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    seq.play()
    time.advanceTo(START + STEP)
    expect(player.notes('subtractive')).toEqual([60, 62])
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: false })
    expect(player.calls.at(-1)).toEqual({ op: 'release' })
    expect(seq.playing).toBe(true)
    player.calls.length = 0
    time.advanceTo(START + 2000)
    expect(player.calls).toEqual([])
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 2010, running: true })
    time.advanceTo(START + 2010)
    expect(player.notes('subtractive')).toEqual([60])
  })

  it('starts from the top at the next beat when the clock’s beat jumps back', () => {
    const { seq, player, clock, time } = midi()
    seq.setPattern(
      pattern({ subtractive: track([step(60, { notes: [n(60, 100, 8)] }), step(62), step(64)]) }),
    )
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    seq.play()
    time.advanceTo(START + 2 * STEP)
    expect(player.notes('subtractive')).toEqual([60, 62, 64])
    // Logic went back to the top: beat 0 is 100 ms away again.
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 2 * STEP + 100, running: true })
    // The long note would have ended beats from now: it is released instead.
    expect(player.calls.at(-1)).toEqual({ op: 'release' })
    time.advanceTo(START + 2 * STEP + 100)
    expect(player.notes('subtractive')).toEqual([60, 62, 64, 60])
    near(player.times('subtractive').slice(-1), [START + 2 * STEP + 100])
  })
})

describe('Sequencer: dispose', () => {
  it('stops for good, sending nothing', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60)]) }))
    seq.play()
    time.advanceTo(T0)
    const before = player.calls.length
    seq.dispose()
    seq.play()
    time.advanceTo(T0 + 10 * STEP)
    expect(player.calls).toHaveLength(before)
    expect(seq.playing).toBe(false)
  })
})
