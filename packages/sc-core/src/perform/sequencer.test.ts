import { describe, expect, it } from 'vitest'
import {
  type Division,
  EMPTY_STEP,
  type EngineId,
  emptyBank,
  emptyChain,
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

function setup(
  opts: {
    random?: () => number
    mayAnchor?: () => boolean
    onBankChange?: (bank: import('../engines/index.js').Bank) => void
    onTransport?: () => void
    onStateChange?: () => void
  } = {},
) {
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

describe('Sequencer: the bank and the queued switch (#129)', () => {
  /** 120 BPM: a bar is 2000 ms. One note on step 0 of a sixteen-step 1/16 track, every bar. */
  const bar = (note: number, bars = 1, patch: Partial<Track> = {}, at = 0): Pattern => ({
    bars,
    ...pattern({
      subtractive: track([...Array(at).fill(EMPTY_STEP), step(note)], { length: 16, ...patch }),
    }),
  })
  const BAR = 4 * BEAT

  function banked(patterns: readonly Pattern[], opts: Parameters<typeof setup>[0] = {}) {
    const made = setup(opts)
    for (const [slot, p] of patterns.entries()) made.seq.setPatternAt(slot, p)
    return made
  }

  it('is a bank of sixteen patterns, the first one live, nothing queued', () => {
    const { seq } = setup()
    expect(seq.bank.patterns).toHaveLength(16)
    expect(seq.current).toBe(0)
    expect(seq.queued).toBeNull()
    expect(seq.pattern).toBe(seq.bank.patterns[0])
  })

  it('setPattern is the live slot’s, and a slot of the bank can be set on its own', () => {
    const { seq } = setup()
    const a = bar(60)
    seq.setPattern(a)
    expect(seq.bank.patterns[0]).toEqual(a)
    const b = bar(62)
    seq.setPatternAt(5, b)
    expect(seq.patternAt(5)).toEqual(b)
    expect(seq.pattern).toEqual(a)
    expect(() => seq.setPatternAt(16, b)).toThrow(RangeError)
    expect(() => seq.setPatternAt(-1, b)).toThrow(RangeError)
  })

  it('refuses a bank, a chain or a slot that breaks the model, keeping what it has', () => {
    const { seq } = setup()
    seq.setPattern(bar(60))
    expect(() => seq.setBank({ ...emptyBank(), patterns: [] })).toThrow()
    expect(() => seq.setChain({ links: [{ pattern: 16, repeats: 1 }], loop: true })).toThrow()
    expect(() => seq.setPatternAt(1, { ...bar(60), bars: 0 })).toThrow()
    expect(seq.pattern).toEqual(bar(60))
    expect(seq.chain).toEqual(emptyChain())
  })

  it('chooses a pattern at once while stopped', () => {
    const { seq, player, time } = banked([bar(60), bar(72)])
    seq.queue(1)
    expect(seq.current).toBe(1)
    expect(seq.queued).toBeNull()
    seq.play()
    time.advanceTo(T0 + 10)
    expect(player.notes('subtractive')).toEqual([72])
  })

  it('refuses a pattern that is not in the bank', () => {
    const { seq } = banked([bar(60)])
    expect(() => seq.queue(16)).toThrow(RangeError)
    expect(() => seq.queue(1.5)).toThrow(RangeError)
    expect(seq.queued).toBeNull()
  })

  it('queues a pattern chosen while playing for the end of the current pattern’s bars', () => {
    const { seq, player, time } = banked([bar(60, 2), bar(72)])
    seq.play()
    time.advanceTo(T0 + 500)
    seq.queue(1)
    expect(seq.queued).toBe(1)
    expect(seq.current).toBe(0)
    time.advanceTo(T0 + 2 * BAR + 10)
    // Two bars of the first pattern's own loop, then the new one on the switch beat.
    expect(player.notes('subtractive')).toEqual([60, 60, 72])
    near(player.times('subtractive'), [T0, T0 + BAR, T0 + 2 * BAR])
    expect(seq.current).toBe(1)
    expect(seq.queued).toBeNull()
  })

  it('lands on the bar of the pattern it left, not the grid’s next bar', () => {
    const { seq, player, time } = banked([bar(60, 3), bar(72)])
    seq.play()
    time.advanceTo(T0 + 5 * BAR + 10)
    seq.queue(1)
    // At the first pattern's three-bar mark, then the next pattern's loop.
    time.advanceTo(T0 + 7 * BAR + 10)
    expect(player.ons('subtractive').map((c) => [c.notes[0]?.note, c.at - T0])).toEqual([
      [60, 0],
      [60, BAR],
      [60, 2 * BAR],
      [60, 3 * BAR],
      [60, 4 * BAR],
      [60, 5 * BAR],
      [72, 6 * BAR],
      [72, 7 * BAR],
    ])
  })

  it('starts every track of the new pattern at its first step on the switch beat', () => {
    const old = pattern({ subtractive: track([step(60), step(61), step(62)], { length: 3 }) })
    const next = pattern({
      subtractive: track([step(70), step(71), step(72)], { length: 3 }),
      fm: track([step(80), step(81)]),
    })
    const { seq, player, time } = banked([
      { ...old, bars: 1 },
      { ...next, bars: 1 },
    ])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + BAR + 3 * STEP + 10)
    // 2000 ms is not a multiple of the old loop's 375 ms: the old track is cut mid-loop.
    const sub = player.ons('subtractive').map((c) => [c.notes[0]?.note, c.at - T0])
    expect(sub).toEqual([
      [60, 0],
      [61, STEP],
      [62, 2 * STEP],
      [60, 3 * STEP],
      [61, 4 * STEP],
      [62, 5 * STEP],
      [60, 6 * STEP],
      [61, 7 * STEP],
      [62, 8 * STEP],
      [60, 9 * STEP],
      [61, 10 * STEP],
      [62, 11 * STEP],
      [60, 12 * STEP],
      [61, 13 * STEP],
      [62, 14 * STEP],
      [60, 15 * STEP],
      [70, 16 * STEP],
      [71, 17 * STEP],
      [72, 18 * STEP],
      [70, 19 * STEP],
    ])
    // A track the old pattern had none on starts with the new pattern too.
    expect(player.ons('fm').map((c) => [c.notes[0]?.note, c.at - T0])).toEqual([
      [80, 16 * STEP],
      [81, 17 * STEP],
      [80, 18 * STEP],
      [81, 19 * STEP],
    ])
  })

  it('does not play the old pattern’s steps from the switch beat on', () => {
    // Step 20 of 24 (a track longer than the bar) would sound at 2500 ms in the free loop.
    const long = (note: number) =>
      pattern({
        subtractive: track([step(note), ...Array(19).fill(EMPTY_STEP), step(note + 1)], {
          length: 24,
        }),
      })
    const free = banked([{ ...long(60), bars: 1 }, { ...bar(72) }])
    free.seq.play()
    free.time.advanceTo(T0 + BAR + 5 * STEP + 10)
    expect(free.player.notes('subtractive')).toEqual([60, 61])

    const { seq, player, time } = banked([{ ...long(60), bars: 1 }, { ...bar(72) }])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + BAR + 5 * STEP + 10)
    expect(player.notes('subtractive')).toEqual([60, 72])
  })

  it('never lets the old pattern’s tail play on: an early nudged first step of the new one starts on the switch beat', () => {
    const early = pattern({ subtractive: track([step(72, { nudge: -0.5 })], { length: 16 }) })
    const { seq, player, time } = banked([bar(60), { ...early, bars: 1 }])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + BAR + 10)
    near(player.times('subtractive'), [T0, T0 + BAR])
    expect(player.notes('subtractive')).toEqual([60, 72])
  })

  it('still sounds an old step whose nudge carries it past the switch beat', () => {
    // 1/2 dotted: a step is 1500 ms. Step 1 sits at 1500 ms; nudged half a step late it sounds at 2250.
    const slow = (note: number, nudge = 0): Pattern => ({
      bars: 1,
      ...pattern({
        subtractive: track([step(note), step(note + 1, { nudge })], {
          length: 2,
          division: '1/2d',
        }),
      }),
    })
    const { seq, player, time } = banked([slow(60, 0.5), bar(72)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + BAR + 600)
    const ons = player.ons('subtractive').map((c) => [c.notes[0]?.note, c.at - T0])
    // The new pattern's first step goes out first: it is due first. Both sound where they should.
    expect(ons).toEqual([
      [60, 0],
      [72, BAR],
      [61, 2250],
    ])
    // Sent in time order, each inside its own lookahead.
    for (const call of player.calls.filter((c) => c.op !== 'release')) {
      expect(call.at - call.sentAt).toBeLessThanOrEqual(LOOKAHEAD_MS)
    }
  })

  it('lets the notes the old pattern started play out their own gate: nothing is cut', () => {
    // A note held for 20 steps (2500 ms) from step 0; the switch at 2000 ms comes before its end.
    const held = pattern({
      subtractive: track([{ ...EMPTY_STEP, notes: [n(60, 100, 20)] }], { length: 16 }),
    })
    const { seq, player, time } = banked([{ ...held, bars: 1 }, bar(72)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + BAR + 5 * STEP)
    expect(player.calls.some((c) => c.op === 'release')).toBe(false)
    const firstKey = player.ons('subtractive')[0]?.notes[0]?.key
    const off = player.offs('subtractive').find((c) => c.keys.includes(firstKey as number))
    expect(off).toBeDefined()
    expect((off?.at ?? 0) - T0).toBeCloseTo(20 * STEP, 6)
    // The new pattern's note sounded at the switch beat, before the old one ended.
    expect(player.times('subtractive')[1]).toBeCloseTo(T0 + BAR, 6)
  })

  it('replaces a queued pattern with a later choice', () => {
    const { seq, player, time } = banked([bar(60), bar(72), bar(84)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    seq.queue(2)
    expect(seq.queued).toBe(2)
    time.advanceTo(T0 + BAR + 10)
    expect(player.notes('subtractive')).toEqual([60, 84])
    expect(seq.current).toBe(2)
  })

  it('cancels a queued pattern before it lands', () => {
    const { seq, player, time } = banked([bar(60), bar(72)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    seq.cancelQueue()
    expect(seq.queued).toBeNull()
    time.advanceTo(T0 + 2 * BAR + 10)
    expect(player.notes('subtractive')).toEqual([60, 60, 60])
    expect(seq.current).toBe(0)
  })

  it('a choice made after the bar has landed waits for the bar after', () => {
    const { seq, player, time } = banked([bar(60), bar(72)])
    seq.play()
    time.advanceTo(T0 + BAR + 20)
    seq.queue(1)
    time.advanceTo(T0 + 2 * BAR + 10)
    expect(player.notes('subtractive')).toEqual([60, 60, 72])
  })

  it('choosing the pattern that plays starts it over at its bar’s end', () => {
    const odd = pattern({ subtractive: track([step(60), step(61), step(62)], { length: 3 }) })
    const { seq, player, time } = banked([{ ...odd, bars: 1 }])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(0)
    time.advanceTo(T0 + BAR + 10)
    // The 375 ms loop would be at its step 0 at 2250: the switch restarts it at 2000.
    expect(player.ons('subtractive').at(-1)?.at).toBeCloseTo(T0 + BAR, 6)
  })

  it('stopping cancels a queued pattern', () => {
    const { seq, time } = banked([bar(60), bar(72)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    seq.stop()
    expect(seq.queued).toBeNull()
    expect(seq.current).toBe(0)
    seq.play()
    time.advanceTo(T0 + 3000)
    expect(seq.current).toBe(0)
  })

  it('keeps every step and release inside the lookahead across a switch', () => {
    const { seq, player, time } = banked([bar(60, 1, {}, 3), bar(72, 1, {}, 5)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + 3 * BAR)
    const timed = player.calls.filter((c) => c.op !== 'release')
    expect(timed.length).toBeGreaterThan(4)
    for (const call of timed) expect(call.at - call.sentAt).toBeLessThanOrEqual(LOOKAHEAD_MS)
  })

  it('moves the switch with the tempo: the bar is counted in beats', () => {
    const { seq, player, clock, time } = banked([bar(60), bar(72)])
    seq.play()
    time.advanceTo(T0 + 100)
    seq.queue(1)
    time.advanceTo(T0 + 500)
    clock.set({ bpm: 60 })
    time.advanceTo(T0 + 3 * BAR)
    // Beat 1 was at T0 + 500; the other three beats of the bar run at 1000 ms each.
    const switchAt = T0 + 500 + 3 * 1000
    expect(player.ons('subtractive').at(-1)?.at).toBeCloseTo(switchAt, 6)
    expect(player.notes('subtractive')).toEqual([60, 72])
  })

  it('a live pattern made shorter mid-run switches at its next bar line, never one long past', () => {
    const { seq, player, time } = banked([bar(60, 4), bar(72)])
    seq.play()
    time.advanceTo(T0 + 2.5 * BAR)
    seq.setPattern(bar(60, 1))
    seq.queue(1)
    time.advanceTo(T0 + 4 * BAR - 100)
    const ons = player.ons('subtractive')
    const first72 = ons.find((on) => on.notes[0]?.note === 72)
    expect((first72?.at ?? 0) - T0).toBeCloseTo(3 * BAR, 6)
  })

  describe('the chain', () => {
    const links = (...pairs: [number, number][]) =>
      pairs.map(([pattern, repeats]) => ({ pattern, repeats }))

    it('plays the patterns in order, each its repeat count of bars, and loops', () => {
      const { seq, player, time } = banked([bar(60), bar(72), bar(84)])
      seq.setChain({ links: links([0, 2], [2, 1], [1, 3]), loop: true })
      seq.play()
      time.advanceTo(T0 + 13 * BAR + 10)
      // 2 + 1 + 3 bars = six, then again.
      const heard = player.ons('subtractive').map((c) => [c.notes[0]?.note, (c.at - T0) / BAR])
      expect(heard).toEqual([
        [60, 0],
        [60, 1],
        [84, 2],
        [72, 3],
        [72, 4],
        [72, 5],
        [60, 6],
        [60, 7],
        [84, 8],
        [72, 9],
        [72, 10],
        [72, 11],
        [60, 12],
        [60, 13],
      ])
      expect(seq.playing).toBe(true)
    })

    it('counts each pattern in its own bars', () => {
      const { seq, player, time } = banked([bar(60, 2), bar(72, 1)])
      seq.setChain({ links: links([0, 1], [1, 2]), loop: true })
      seq.play()
      time.advanceTo(T0 + 5 * BAR + 10)
      expect(player.ons('subtractive').map((c) => [c.notes[0]?.note, (c.at - T0) / BAR])).toEqual([
        [60, 0],
        [60, 1],
        [72, 2],
        [72, 3],
        [60, 4],
        [60, 5],
      ])
    })

    it('stops at its end when it does not loop, with the transport stopped', () => {
      const { seq, player, time } = banked([bar(60), bar(72)])
      seq.setChain({ links: links([0, 1], [1, 2]), loop: false })
      seq.play()
      time.advanceTo(T0 + 3 * BAR - 100)
      expect(seq.playing).toBe(true)
      time.advanceTo(T0 + 10 * BAR)
      expect(seq.playing).toBe(false)
      expect(player.ons('subtractive').map((c) => [c.notes[0]?.note, (c.at - T0) / BAR])).toEqual([
        [60, 0],
        [72, 1],
        [72, 2],
      ])
      expect(seq.chainPosition).toBeNull()
    })

    it('leaves the last notes to end on their own gate when it stops', () => {
      const held = pattern({
        subtractive: track([{ ...EMPTY_STEP, notes: [n(60, 100, 20)] }], { length: 16 }),
      })
      const { seq, player, time } = banked([{ ...held, bars: 1 }])
      seq.setChain({ links: links([0, 1]), loop: false })
      seq.play()
      time.advanceTo(T0 + 3 * BAR)
      expect(seq.playing).toBe(false)
      expect(player.calls.some((c) => c.op === 'release')).toBe(false)
      expect(player.offs('subtractive')).toHaveLength(1)
      expect((player.offs('subtractive')[0]?.at ?? 0) - T0).toBeCloseTo(20 * STEP, 6)
    })

    it('releases the last notes if the clock stops after the chain ended', () => {
      const held = pattern({
        subtractive: track([{ ...EMPTY_STEP, notes: [n(60, 100, 20)] }], { length: 16 }),
      })
      const { seq, player, clock, time } = banked([{ ...held, bars: 1 }])
      seq.setChain({ links: links([0, 1]), loop: false })
      seq.play()
      time.advanceTo(T0 + BAR + 10)
      expect(seq.playing).toBe(false)
      expect(player.offs('subtractive')).toHaveLength(0)
      clock.set({ source: 'midi' })
      expect(player.calls.some((c) => c.op === 'release')).toBe(true)
    })

    it('plays the chain from its first link again after it ended, or after a stop', () => {
      const { seq, player, time } = banked([bar(60), bar(72)])
      seq.setChain({ links: links([0, 1], [1, 1]), loop: true })
      seq.play()
      time.advanceTo(T0 + 1.5 * BAR)
      expect(seq.chainPosition).toEqual({ link: 1, repeat: 1 })
      seq.stop()
      expect(seq.chainPosition).toBeNull()
      const mark = player.ons('subtractive').length
      time.advanceTo(T0 + 3 * BAR)
      seq.play()
      time.advanceTo(T0 + 3 * BAR + SEQUENCER_START_LEAD_MS + BAR + 10)
      expect(
        player
          .ons('subtractive')
          .slice(mark)
          .map((c) => c.notes[0]?.note),
      ).toEqual([60, 72])
    })

    it('starts every track over at each play of a link, a repeat included', () => {
      const odd = pattern({ subtractive: track([step(60), step(61), step(62)], { length: 3 }) })
      const { seq, player, time } = banked([{ ...odd, bars: 1 }])
      seq.setChain({ links: links([0, 2]), loop: true })
      seq.play()
      time.advanceTo(T0 + 2 * BAR + 10)
      const starts = player
        .ons('subtractive')
        .filter((c) => c.notes[0]?.note === 60)
        .map((c) => c.at - T0)
      // Without the chain the loop would be at step 0 at 2250 ms: the repeat starts it at 2000.
      expect(starts).toContain(BAR)
      expect(starts).toContain(2 * BAR)
      expect(starts).not.toContain(2250)
    })

    it('a lone pattern with no chain loops its tracks freely, bars or not', () => {
      const odd = pattern({ subtractive: track([step(60), step(61), step(62)], { length: 3 }) })
      const { seq, player, time } = banked([{ ...odd, bars: 1 }])
      seq.play()
      time.advanceTo(T0 + BAR + 600)
      const starts = player
        .ons('subtractive')
        .filter((c) => c.notes[0]?.note === 60)
        .map((c) => c.at - T0)
      expect(starts).toContain(2250)
      expect(starts).not.toContain(BAR)
    })

    it('a pattern chosen by hand takes the player off the chain', () => {
      const { seq, player, time } = banked([bar(60), bar(72), bar(84)])
      seq.setChain({ links: links([0, 1], [1, 1]), loop: true })
      seq.play()
      time.advanceTo(T0 + 100)
      seq.queue(2)
      time.advanceTo(T0 + 4 * BAR + 10)
      expect(player.notes('subtractive')).toEqual([60, 84, 84, 84, 84])
      expect(seq.followingChain).toBe(false)
      expect(seq.chainPosition).toBeNull()
    })

    it('a pattern chosen while stopped is played from the first bar, not the chain', () => {
      const { seq, player, time } = banked([bar(60), bar(72), bar(84)])
      seq.setChain({ links: links([0, 1], [1, 1]), loop: true })
      seq.queue(2)
      seq.play()
      time.advanceTo(T0 + 2 * BAR + 10)
      expect(player.notes('subtractive')).toEqual([84, 84, 84])
    })

    it('setting the chain again puts the player back on it, from its first link at the next bar', () => {
      const { seq, player, time } = banked([bar(60), bar(72), bar(84)])
      seq.queue(2)
      seq.play()
      time.advanceTo(T0 + 100)
      seq.setChain({ links: links([1, 1], [0, 1]), loop: true })
      expect(seq.followingChain).toBe(true)
      time.advanceTo(T0 + 3 * BAR + 10)
      expect(player.notes('subtractive')).toEqual([84, 72, 60, 72])
    })

    it('a loaded bank starts its chain over at the next bar line, and leaves a hand-picked pattern off the chain', () => {
      const { seq, player, time } = banked([bar(60), bar(72)])
      seq.setChain({ links: links([0, 1], [1, 1]), loop: true })
      seq.play()
      time.advanceTo(T0 + BAR + 100)
      expect(seq.chainPosition).toEqual({ link: 1, repeat: 1 })
      const other = emptyBank()
      seq.setBank({
        patterns: [bar(80), bar(81), ...other.patterns.slice(2)],
        chain: { links: links([1, 1], [0, 1]), loop: true },
      })
      expect(seq.chainPosition).toBeNull()
      time.advanceTo(T0 + 3 * BAR + 10)
      expect(player.notes('subtractive').slice(2)).toEqual([81, 80])

      const off = banked([bar(60), bar(72)])
      off.seq.queue(1)
      off.seq.setBank({ ...emptyBank(), patterns: [bar(80), bar(81), ...other.patterns.slice(2)] })
      expect(off.seq.followingChain).toBe(false)
      expect(off.seq.current).toBe(1)
    })

    it('an empty chain is no chain: the pattern loops', () => {
      const { seq, player, time } = banked([bar(60)])
      seq.play()
      time.advanceTo(T0 + 3 * BAR + 10)
      expect(player.notes('subtractive')).toEqual([60, 60, 60, 60])
      expect(seq.chainPosition).toBeNull()
    })

    it('reports where it stands while it plays', () => {
      const { seq, time } = banked([bar(60), bar(72)])
      seq.setChain({ links: links([0, 2], [1, 1]), loop: true })
      expect(seq.chainPosition).toBeNull()
      seq.play()
      time.advanceTo(T0 + 100)
      expect(seq.chainPosition).toEqual({ link: 0, repeat: 1 })
      expect(seq.current).toBe(0)
      time.advanceTo(T0 + BAR + 100)
      expect(seq.chainPosition).toEqual({ link: 0, repeat: 2 })
      time.advanceTo(T0 + 2 * BAR + 100)
      expect(seq.chainPosition).toEqual({ link: 1, repeat: 1 })
      expect(seq.current).toBe(1)
    })

    it('a chain made shorter than where it stands is over at the next bar', () => {
      const { seq, time } = banked([bar(60), bar(72)])
      seq.setChain({ links: links([0, 1], [1, 1], [0, 1]), loop: false })
      seq.play()
      time.advanceTo(T0 + 2 * BAR + 100)
      seq.setChain({ links: links([0, 1]), loop: false })
      time.advanceTo(T0 + 4 * BAR)
      expect(seq.playing).toBe(false)
    })
  })

  it('goes back to the top of the chain when a MIDI clock stops and runs again', () => {
    const { seq, player, clock, time } = setup()
    clock.set({ source: 'midi' })
    clock.handshake({ timeOrigin: 1, now: 0 }, START)
    seq.setPatternAt(0, bar(60))
    seq.setPatternAt(1, bar(72))
    seq.setChain({
      links: [
        { pattern: 0, repeats: 1 },
        { pattern: 1, repeats: 1 },
      ],
      loop: true,
    })
    seq.play()
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 10, running: true })
    time.advanceTo(START + 10 + BAR + 100)
    expect(seq.chainPosition).toEqual({ link: 1, repeat: 1 })
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 10, running: false })
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 3000, running: true })
    time.advanceTo(START + 3000 + 100)
    expect(seq.chainPosition).toEqual({ link: 0, repeat: 1 })
    expect(player.notes('subtractive').slice(-1)).toEqual([60])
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

describe('Sequencer: onBankChange (#131)', () => {
  it('fires for a pattern write, the whole bank and the chain, never for the live slot, the queue or the transport', () => {
    const seen: number[] = []
    const { seq } = setup({ onBankChange: (bank) => seen.push(bank.chain.links.length) })
    seq.setPatternAt(3, emptyPattern())
    seq.setPattern(emptyPattern())
    seq.setChain({ links: [{ pattern: 1, repeats: 1 }], loop: true })
    seq.setBank(emptyBank())
    expect(seen).toEqual([0, 0, 1, 0])
    seq.queue(5)
    seq.cancelQueue()
    seq.play()
    seq.stop()
    expect(seen).toHaveLength(4)
  })

  it('a refused write fires nothing and a throwing hook never undoes the change', () => {
    let calls = 0
    const { seq, errors } = setup({
      onBankChange: () => {
        calls++
        throw new Error('store gone')
      },
    })
    expect(() => seq.setChain({ links: [{ pattern: 99, repeats: 1 }], loop: true })).toThrow()
    expect(calls).toBe(0)
    seq.setChain({ links: [{ pattern: 2, repeats: 1 }], loop: true })
    expect(calls).toBe(1)
    expect(errors).toHaveLength(1)
    expect(seq.chain.links).toEqual([{ pattern: 2, repeats: 1 }])
  })
})

describe('Sequencer: track mutes (#136)', () => {
  const BAR = 4 * BEAT
  const twoTracks = () =>
    pattern({
      subtractive: track([step(60), step(62)]),
      fm: track([step(48), step(50)]),
    })

  it('has none at start and keeps them across stop and play: never stored, never a bank change', () => {
    const changes: number[] = []
    const { seq, time } = setup({ onBankChange: () => changes.push(1) })
    expect([...seq.mutes]).toEqual([])
    seq.setMuted('fm', true)
    seq.play()
    time.advanceTo(T0 + 10)
    seq.stop()
    seq.play()
    expect([...seq.mutes]).toEqual(['fm'])
    expect(changes).toEqual([])
  })

  it('sends no step of a muted track, and the others play on', () => {
    const { seq, player, time } = setup()
    seq.setPattern(twoTracks())
    seq.setMuted('fm', true)
    seq.play()
    time.advanceTo(T0 + 4 * STEP + 10)
    expect(player.notes('fm')).toEqual([])
    expect(player.notes('subtractive')).toEqual([60, 62, 60, 62, 60])
  })

  it('keeps the track on its grid: unmuting plays the step the grid is at, not the first', () => {
    const { seq, player, time } = setup()
    seq.setPattern(twoTracks())
    seq.setMuted('fm', true)
    seq.play()
    // Before step 3 is inside the lookahead: steps 0-2 passed muted.
    time.advanceTo(T0 + 3 * STEP - 80)
    seq.setMuted('fm', false)
    time.advanceTo(T0 + 5 * STEP + 10)
    // Step 3 of the grid is the track's step 1 (two steps long): 50, then 48 — never the first again.
    expect(player.notes('fm').slice(0, 2)).toEqual([50, 48])
    expect(player.times('fm')[0]).toBeCloseTo(T0 + 3 * STEP, 6)
  })

  it('lets a note already sounding end on its own gate', () => {
    const { seq, player, time } = setup()
    seq.setPattern(pattern({ fm: track([step(48, { notes: [n(48, 100, 4)] })], { length: 4 }) }))
    seq.play()
    time.advanceTo(T0 + 20)
    expect(player.ons('fm')).toHaveLength(1)
    seq.setMuted('fm', true)
    time.advanceTo(T0 + 6 * STEP)
    expect(player.offs('fm')).toHaveLength(1)
    expect(player.calls.some((c) => c.op === 'release')).toBe(false)
  })

  it('stays muted through a queued switch: the new pattern’s track is skipped too', () => {
    const { seq, player, time } = setup()
    seq.setPatternAt(0, pattern({ fm: track([step(48)], { length: 16 }) }))
    seq.setPatternAt(1, pattern({ fm: track([step(72)], { length: 16 }) }))
    seq.setMuted('fm', true)
    seq.play()
    seq.queue(1)
    time.advanceTo(T0 + 2 * BAR)
    expect(seq.current).toBe(1)
    expect(player.notes('fm')).toEqual([])
  })

  it('draws no probability for a muted step, so the draws the others see do not shift', () => {
    const draws: number[] = []
    const { seq, time } = setup({
      random: () => {
        draws.push(1)
        return 0
      },
    })
    seq.setPattern(pattern({ fm: track([step(48, { probability: 0.5 })]) }))
    seq.setMuted('fm', true)
    seq.play()
    time.advanceTo(T0 + 4 * STEP)
    expect(draws).toEqual([])
  })

  it('refuses an engine it does not have', () => {
    const { seq } = setup()
    expect(() => seq.setMuted('theremin' as EngineId, true)).toThrow(/no engine/)
  })
})

describe('Sequencer: state changes by itself (#136)', () => {
  const BAR = 4 * BEAT
  it('reports a queued pattern landing, and each link of a chain, never a step', () => {
    let reports = 0
    const { seq, time } = setup({ onStateChange: () => (reports += 1) })
    const bar = (note: number): Pattern =>
      pattern({ subtractive: track([step(note)], { length: 16 }) })
    seq.setPatternAt(0, bar(60))
    seq.setPatternAt(1, bar(72))
    seq.play()
    time.advanceTo(T0 + 3 * BAR)
    // A lone pattern with nothing queued: its bar lines change nothing.
    expect(reports).toBe(0)
    seq.queue(1)
    time.advanceTo(T0 + 4 * BAR + 10)
    expect(reports).toBe(1)
    expect(seq.current).toBe(1)
    seq.setChain({
      links: [
        { pattern: 0, repeats: 2 },
        { pattern: 1, repeats: 1 },
      ],
      loop: true,
    })
    seq.stop()
    seq.play()
    reports = 0
    time.advanceTo(T0 + 100_000)
    time.advanceTo(time.now() + 3 * BAR)
    expect(reports).toBeGreaterThanOrEqual(3)
  })

  it('reports the transport through onTransport only: play, stop, a chain ending', () => {
    const seen: string[] = []
    const { seq, time } = setup({
      onTransport: () => seen.push(seq.playing ? 'playing' : 'stopped'),
    })
    seq.setPatternAt(0, pattern({ subtractive: track([step(60)], { length: 16 }) }))
    seq.setChain({ links: [{ pattern: 0, repeats: 1 }], loop: false })
    seq.play()
    time.advanceTo(T0 + 2 * BAR + 10)
    seq.stop()
    expect(seen).toEqual(['playing', 'stopped'])
  })
})

describe('Sequencer: position (#136)', () => {
  const BAR = 4 * BEAT
  it('is null while stopped', () => {
    expect(setup().seq.position()).toBeNull()
  })

  it('reads the bar, the beat and each track’s step at this moment, not a lookahead ahead', () => {
    const { seq, time } = setup()
    seq.setPattern({
      bars: 2,
      ...pattern({
        subtractive: track([step(60)], { length: 16 }),
        fm: track([step(48)], { length: 4, division: '1/8' }),
      }),
    })
    seq.play()
    time.advanceTo(T0 - 20)
    // Inside the start's lead: nothing has sounded.
    expect(seq.position()).toMatchObject({ bar: 1, beat: 1 })
    expect(seq.position()?.steps.subtractive).toBeNull()
    time.advanceTo(T0 + 3 * STEP + 5)
    expect(seq.position()).toMatchObject({ countingIn: false, bar: 1, beat: 1 })
    expect(seq.position()?.steps.subtractive).toBe(3)
    time.advanceTo(T0 + BAR + 2 * BEAT + 5)
    const at = seq.position()
    expect(at).toMatchObject({ bar: 2, beat: 3 })
    // 1/16 track: 6 beats = 24 steps → 24 mod 16 = 8; 1/8 track of 4 steps: 12 steps → 0.
    expect(at?.steps.subtractive).toBe(8)
    expect(at?.steps.fm).toBe(0)
  })

  it('wraps back to bar 1 at the pattern’s end, never past its bars', () => {
    const { seq, time } = setup()
    seq.setPattern(pattern({ subtractive: track([step(60)], { length: 16 }) }))
    seq.play()
    time.advanceTo(T0 + 3 * BAR + BEAT + 5)
    expect(seq.position()).toMatchObject({ bar: 1, beat: 2 })
  })
})
