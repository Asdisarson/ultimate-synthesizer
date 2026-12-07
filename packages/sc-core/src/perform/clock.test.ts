import { describe, expect, it, vi } from 'vitest'
import type { ClockFollowUpdate, ClockState } from '../engines/index.js'
import { type ClockTimers, mainClockNow, PerformanceClock } from './clock.js'
import { wallClockMs } from './scheduler.js'

/** A hand-driven time base and timer queue: nothing here waits on a real clock. */
function fakeTime(start = 100_000, early = 0) {
  let now = start
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const api: ClockTimers = {
    setTimeout: (fn, ms) => {
      const id = nextId++
      // `early`: a real timer can fire up to ~1 ms before a fractional deadline.
      timers.set(id, { at: now + Math.max(0, ms - early), fn })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
  }
  return {
    now: () => now,
    timers: api,
    pending: () => timers.size,
    /** Move time on to `to`, firing each due timer at its own time, in order. */
    advanceTo(to: number) {
      for (let fired = 0; ; fired++) {
        if (fired > 10_000) throw new Error('timer storm: a timer keeps re-arming at the same time')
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

function setup(start = 100_000) {
  const time = fakeTime(start)
  const clock = new PerformanceClock({ now: time.now, timers: time.timers })
  const changes: ClockState[] = []
  const beats: ClockState[] = []
  clock.onChange((state) => changes.push(state))
  clock.onBeat((state) => beats.push(state))
  return { time, clock, changes, beats }
}

describe('PerformanceClock: the internal clock', () => {
  it('starts on the internal source at 120 BPM, locked and running, beat 0 now', () => {
    const { clock } = setup()
    expect(clock.source).toBe('internal')
    expect(clock.bpm).toBe(120)
    expect(clock.locked).toBe(true)
    expect(clock.running).toBe(true)
    expect(clock.beatAt(100_000)).toBe(0)
    expect(clock.beatAt(100_500)).toBe(1)
    expect(clock.timeAt(4)).toBe(102_000)
    expect(clock.state()).toEqual({
      bpm: 120,
      source: 'internal',
      locked: true,
      running: true,
      sync: 'internal',
      beat: 0,
      beatAtMs: 100_000,
      beatsPerBar: 4,
    })
  })

  it('takes its settings from the caller', () => {
    const clock = new PerformanceClock({ settings: { bpm: 90, source: 'midi' }, now: () => 0 })
    expect(clock.settings).toEqual({ bpm: 90, source: 'midi' })
    expect(clock.source).toBe('midi')
    clock.dispose()
  })

  it('rounds a set tempo to 0.1 BPM and keeps it in 20-300', () => {
    const { clock } = setup()
    expect(clock.set({ bpm: 97.36 }).bpm).toBe(97.4)
    expect(clock.set({ bpm: 400 }).bpm).toBe(300)
    expect(clock.settings.bpm).toBe(300)
  })

  it('a tempo change keeps the beat where it is: the grid bends at the change, never jumps', () => {
    const { clock, time } = setup()
    time.advanceTo(101_000) // beat 2 at 120
    clock.set({ bpm: 60 })
    expect(clock.beatAt(101_000)).toBeCloseTo(2, 9)
    expect(clock.beatAt(102_000)).toBeCloseTo(3, 9)
    expect(clock.timeAt(4)).toBeCloseTo(103_000, 9)
  })

  it('re-anchors beat 0 to the first note after silence (anchor)', () => {
    const { clock, time, changes } = setup()
    time.advanceTo(100_730)
    clock.anchor(100_730)
    expect(clock.beatAt(100_730)).toBe(0)
    expect(clock.timeAt(1)).toBe(101_230)
    expect(changes.at(-1)).toMatchObject({ beat: 0, beatAtMs: 100_730 })
    // The note may start a little ahead (the scheduler's lookahead): the grid starts there.
    clock.anchor(100_780)
    expect(clock.nextStep('1/4', 0.5, 100_779)?.timeMs).toBe(100_780)
  })

  it('anchor is the internal clock’s alone', () => {
    const { clock } = setup()
    clock.set({ source: 'midi' })
    const before = clock.state()
    clock.anchor(100_400)
    expect(clock.state()).toEqual(before)
  })

  it('tap tempo sets the internal tempo from the last 4 taps', () => {
    const { clock } = setup()
    clock.tap(0)
    clock.tap(500)
    clock.tap(1100)
    expect(clock.tap(1500).bpm).toBe(120)
    expect(clock.tap(2100).bpm).toBe(112.5)
    // 2 s later it starts over: one tap changes nothing.
    expect(clock.tap(4200).bpm).toBe(112.5)
    expect(clock.tap(4800).bpm).toBe(100)
  })
})

describe('PerformanceClock.nextStep', () => {
  it('is the first step strictly after a time, on the grid from beat 0', () => {
    const { clock } = setup()
    // 1/16 at 120 BPM: 125 ms steps from 100 000.
    expect(clock.nextStep('1/16', 0.5, 100_000)).toEqual({
      index: 1,
      beat: 0.25,
      timeMs: 100_125,
    })
    expect(clock.nextStep('1/16', 0.5, 100_130)?.timeMs).toBe(100_250)
    expect(clock.nextStep('1/16', 0.5, 99_999)?.timeMs).toBe(100_000)
  })

  it('delays every second step by the swing', () => {
    const { clock } = setup()
    // 1/8 at 120: pairs of 500 ms; at 75 % the off step is 375 ms into its pair.
    expect(clock.nextStep('1/8', 0.75, 100_000)?.timeMs).toBe(100_375)
    expect(clock.nextStep('1/8', 0.75, 100_375)?.timeMs).toBe(100_500)
    expect(clock.nextStep('1/8', 0.75, 100_500)?.timeMs).toBe(100_875)
  })

  it('follows the divisions: a 1/4 triplet is two thirds of a beat', () => {
    const { clock } = setup()
    expect(clock.nextStep('1/4t', 0.5, 100_000)?.timeMs).toBeCloseTo(100_000 + 1000 / 3, 9)
    expect(clock.nextStep('1/8d', 0.5, 100_000)?.timeMs).toBeCloseTo(100_375, 9)
  })

  it('walks the grid step by step without skipping or repeating', () => {
    const { clock } = setup()
    let at = 100_000
    const indices: number[] = []
    for (let i = 0; i < 9; i += 1) {
      const step = clock.nextStep('1/16t', 0.62, at)
      if (!step) throw new Error('no step')
      indices.push(step.index)
      at = step.timeMs
    }
    expect(indices).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('moves on from the step it returned at epoch-ms times and non-integer ms-per-beat tempos (#56 review)', () => {
    // Around 1.8e12 ms one ulp is ~2.4e-4 ms: timeAt -> beatAt is off by ~1e-7
    // beats, far more than a fixed beat slack. The step just returned must
    // still count as passed, or a caller walking the grid sticks on it.
    for (const bpm of [90, 110, 133, 140, 174, 100, 120]) {
      for (const division of ['1/16', '1/8', '1/8t'] as const) {
        const { clock } = setup(1.79e12)
        clock.set({ bpm })
        let at = 1.79e12
        let index = -1
        for (let i = 0; i < 200; i += 1) {
          const step = clock.nextStep(division, 0.5, at)
          if (!step) throw new Error('no step')
          expect(step.timeMs, `${bpm} BPM ${division} step ${i}`).toBeGreaterThan(at)
          expect(step.index, `${bpm} BPM ${division} step ${i}`).toBe(
            index === -1 ? step.index : index + 1,
          )
          index = step.index
          at = step.timeMs
        }
      }
    }
  })
})

describe('PerformanceClock events', () => {
  it('a change listener that throws is logged, and the listeners after it still hear the change', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const time = fakeTime()
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const heard: number[] = []
    clock.onChange(() => {
      throw new Error('boom')
    })
    clock.onChange((state) => heard.push(state.bpm))
    expect(() => clock.set({ bpm: 90 })).not.toThrow()
    expect(heard).toEqual([90])
    expect(errors).toHaveBeenCalledExactlyOnceWith('[usyn] clock listener failed: boom')
    errors.mockRestore()
    clock.dispose()
  })

  it('emits a clock event at each beat boundary while running', () => {
    const { clock, time, beats } = setup()
    time.advanceTo(101_600)
    expect(beats.map((state) => [state.beat, state.beatAtMs])).toEqual([
      [1, 100_500],
      [2, 101_000],
      [3, 101_500],
    ])
    clock.dispose()
  })

  it('emits each beat once when its timer fires a little early', () => {
    const time = fakeTime(100_000, 1)
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const beats: ClockState[] = []
    clock.onBeat((state) => beats.push(state))
    time.advanceTo(101_600)
    expect(beats.map((state) => [state.beat, state.beatAtMs])).toEqual([
      [1, 100_500],
      [2, 101_000],
      [3, 101_500],
    ])
    clock.dispose()
  })

  it('a change right after an early beat does not emit that beat again', () => {
    const time = fakeTime(100_000, 1)
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const beats: number[] = []
    clock.onBeat((state) => beats.push(state.beat))
    time.advanceTo(100_499.5) // beat 1 fired at 100_499, a ms early
    clock.set({ bpm: 121 }) // re-arms the timer while beat 1 has not quite fallen
    time.advanceTo(101_400)
    expect(beats).toEqual([1, 2])
    clock.dispose()
  })

  it('emits a change event when the tempo changes, and not when nothing does', () => {
    const { clock, changes } = setup()
    clock.set({ bpm: 120 })
    expect(changes).toHaveLength(0)
    clock.set({ bpm: 133 })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ bpm: 133, source: 'internal' })
  })

  it('re-times the beat events after a tempo change', () => {
    const { clock, time, beats } = setup()
    time.advanceTo(100_250)
    clock.set({ bpm: 60 }) // beat 0.5 now; beat 1 is 500 ms on
    time.advanceTo(101_800)
    expect(beats.map((state) => state.beatAtMs)).toEqual([100_750, 101_750])
  })

  it('stops firing once disposed', () => {
    const { clock, time, beats } = setup()
    clock.dispose()
    expect(time.pending()).toBe(0)
    time.advanceTo(110_000)
    expect(beats).toHaveLength(0)
  })

  it('an unsubscribed listener hears nothing more', () => {
    const { clock, time } = setup()
    const heard: number[] = []
    const off = clock.onBeat((state) => heard.push(state.beat))
    time.advanceTo(100_600)
    off()
    time.advanceTo(102_000)
    expect(heard).toEqual([1])
  })
})

describe('PerformanceClock: MIDI clock in', () => {
  /** The page's performance.now() runs 99 000 ms behind main's time base. */
  const PAGE_BEHIND = 99_000
  const toPage = (mainMs: number) => mainMs - PAGE_BEHIND

  function midi() {
    const ctx = setup()
    ctx.clock.set({ source: 'midi' })
    ctx.clock.handshake({ timeOrigin: 1.7e12, now: toPage(ctx.time.now()) })
    return ctx
  }

  const locked = (over: Partial<ClockFollowUpdate> = {}): ClockFollowUpdate => ({
    sync: 'locked',
    bpm: 128,
    phaseAtMs: toPage(100_000),
    running: true,
    ...over,
  })

  it('waits for ticks when switched to midi: not locked, not running, no steps', () => {
    const { clock, changes } = setup()
    clock.set({ source: 'midi' })
    expect(clock.state()).toMatchObject({
      source: 'midi',
      sync: 'waiting',
      locked: false,
      running: false,
    })
    expect(clock.nextStep('1/16', 0.5, 100_000)).toBeNull()
    expect(changes.at(-1)).toMatchObject({ source: 'midi', sync: 'waiting' })
  })

  it('ignores follower updates before the handshake', () => {
    const { clock } = setup()
    clock.set({ source: 'midi' })
    clock.follow(locked())
    expect(clock.state().sync).toBe('waiting')
  })

  it('ignores follower updates while the source is internal', () => {
    const { clock } = setup()
    clock.handshake({ timeOrigin: 1.7e12, now: toPage(100_000) })
    clock.follow(locked())
    expect(clock.state()).toMatchObject({ source: 'internal', bpm: 120, sync: 'internal' })
  })

  it('locks to the follower: its tempo, and beat 0 converted onto main’s time base', () => {
    const { clock, time, changes, beats } = midi()
    clock.follow(locked())
    expect(clock.state()).toMatchObject({ bpm: 128, locked: true, running: true, sync: 'locked' })
    expect(clock.beatAt(100_000)).toBeCloseTo(0, 9)
    expect(clock.timeAt(4)).toBeCloseTo(100_000 + 4 * (60_000 / 128), 9)
    expect(changes.at(-1)).toMatchObject({ sync: 'locked', bpm: 128 })
    // Its beat events run on the followed grid.
    time.advanceTo(100_000 + 2 * (60_000 / 128) + 1)
    expect(beats.map((state) => state.beat)).toEqual([1, 2])
    expect(beats[1]?.beatAtMs).toBeCloseTo(100_000 + 2 * (60_000 / 128), 9)
  })

  it('takes the smallest offset of several handshakes (the one with the least IPC delay)', () => {
    const { clock, time } = setup()
    clock.set({ source: 'midi' })
    // Sent 3 ms, then 0.5 ms, then 2 ms before main read its time.
    clock.handshake({ timeOrigin: 1.7e12, now: toPage(time.now()) - 3 })
    clock.handshake({ timeOrigin: 1.7e12, now: toPage(time.now()) - 0.5 })
    clock.handshake({ timeOrigin: 1.7e12, now: toPage(time.now()) - 2 })
    clock.follow(locked())
    expect(clock.beatAt(100_000.5)).toBeCloseTo(0, 9)
  })

  it('a new page (another timeOrigin) starts its handshake over', () => {
    const { clock, time } = midi()
    // The reloaded page's clock started at main's 100 000: its now() is 0 there.
    clock.handshake({ timeOrigin: 1.8e12, now: time.now() - 100_000 })
    clock.follow(locked({ phaseAtMs: 0 }))
    expect(clock.beatAt(100_000)).toBeCloseTo(0, 9)
  })

  it('waiting from the follower holds the beat and does not run', () => {
    const { clock } = midi()
    clock.follow(locked())
    clock.follow({ sync: 'waiting', bpm: null, phaseAtMs: null, running: true })
    expect(clock.state()).toMatchObject({ sync: 'waiting', locked: false, running: false })
    expect(clock.nextStep('1/4', 0.5, 100_000)).toBeNull()
  })

  it('lost holds the last tempo and keeps running (46.2), not locked', () => {
    const { clock } = midi()
    clock.follow(locked())
    clock.follow(locked({ sync: 'lost' }))
    expect(clock.state()).toMatchObject({ sync: 'lost', locked: false, running: true, bpm: 128 })
    expect(clock.nextStep('1/4', 0.5, 100_000)?.timeMs).toBeCloseTo(100_000 + 60_000 / 128, 9)
    expect(clock.source).toBe('midi')
  })

  it('Stop pauses: no steps, and the beat holds where it stopped', () => {
    const { clock, time, beats } = midi()
    clock.follow(locked())
    time.advanceTo(101_000)
    const stoppedAt = clock.beatAt(101_000)
    clock.follow(locked({ running: false }))
    expect(clock.running).toBe(false)
    expect(clock.nextStep('1/16', 0.5, 101_000)).toBeNull()
    expect(clock.beatAt(105_000)).toBeCloseTo(stoppedAt, 9)
    const heard = beats.length
    time.advanceTo(106_000)
    expect(beats).toHaveLength(heard)
  })

  it('Start / Continue resume with beat 0 where the follower puts it', () => {
    const { clock, time } = midi()
    clock.follow(locked())
    clock.follow(locked({ running: false }))
    time.advanceTo(103_000)
    clock.follow(locked({ phaseAtMs: toPage(103_010) }))
    expect(clock.running).toBe(true)
    expect(clock.beatAt(103_010)).toBeCloseTo(0, 9)
    expect(clock.nextStep('1/16', 0.5, 103_000)?.timeMs).toBeCloseTo(103_010, 9)
  })

  it('a renderer that is gone loses the clock: it holds the tempo and runs', () => {
    const { clock, changes } = midi()
    clock.follow(locked())
    clock.externalGone()
    expect(clock.state()).toMatchObject({ sync: 'lost', locked: false, running: true })
    expect(changes.at(-1)?.sync).toBe('lost')
    // The page that handshook is gone: its updates no longer convert.
    clock.follow(locked())
    expect(clock.state().sync).toBe('lost')
  })

  it('back to internal: the internal tempo, locked and running, the beat carried on', () => {
    const { clock, time } = midi()
    clock.follow(locked())
    time.advanceTo(101_000)
    const beat = clock.beatAt(101_000)
    clock.set({ source: 'internal' })
    expect(clock.state()).toMatchObject({ bpm: 120, sync: 'internal', locked: true, running: true })
    expect(clock.beatAt(101_000)).toBeCloseTo(beat, 9)
  })

  it('the internal tempo set while on midi waits for the switch back', () => {
    const { clock } = midi()
    clock.follow(locked())
    clock.set({ bpm: 95 })
    expect(clock.bpm).toBe(128)
    expect(clock.settings.bpm).toBe(95)
    clock.set({ source: 'internal' })
    expect(clock.bpm).toBe(95)
  })

  it('logs a source change, and MIDI lock and loss once each — never per follower update', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const lines = () => errors.mock.calls.map(([line]) => line)
    const { clock, time } = midi()
    expect(lines()).toEqual(['[usyn] clock: source internal -> midi'])
    clock.follow(locked())
    time.advanceTo(101_000)
    clock.follow(locked({ bpm: 128.2 }))
    clock.follow(locked({ bpm: 127.9 }))
    clock.set({ bpm: 95 })
    clock.externalGone()
    clock.set({ source: 'internal' })
    expect(lines()).toEqual([
      '[usyn] clock: source internal -> midi',
      '[usyn] MIDI clock: locked',
      '[usyn] MIDI clock: lost',
      '[usyn] clock: source midi -> internal',
    ])
    errors.mockRestore()
  })
})

describe('mainClockNow', () => {
  it('is performance.timeOrigin + performance.now()', () => {
    const before = performance.timeOrigin + performance.now()
    const now = mainClockNow()
    const after = performance.timeOrigin + performance.now()
    expect(now).toBeGreaterThanOrEqual(before)
    expect(now).toBeLessThanOrEqual(after)
  })
})

describe('one time base for the clock and the scheduler (#55 follow-up, #56)', () => {
  it("mainClockNow is the scheduler's wallClockMs itself, not a copy of it", () => {
    expect(mainClockNow).toBe(wallClockMs)
  })

  it('now() reads the time base the clock steps on', () => {
    const time = fakeTime(5_000)
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    expect(clock.now()).toBe(5_000)
    time.advanceTo(5_250)
    expect(clock.now()).toBe(5_250)
    clock.dispose()
  })
})

describe('PerformanceClock: the grid MIDI clock out reads (#134)', () => {
  it('is the internal tempo line, running, on main time', () => {
    const { clock } = setup(100_000)
    expect(clock.clockOutGrid()).toEqual({
      running: true,
      bpm: 120,
      anchorMs: 100_000,
      anchorBeat: 0,
      epoch: 0,
    })
  })

  it('keeps the beat continuous across a tempo change and does not start a new epoch', () => {
    const { clock, time } = setup(100_000)
    time.advanceTo(101_000)
    clock.set({ bpm: 60 })
    const grid = clock.clockOutGrid()
    expect(grid.bpm).toBe(60)
    expect(grid.anchorMs).toBe(101_000)
    expect(grid.anchorBeat).toBeCloseTo(2)
    expect(grid.epoch).toBe(0)
  })

  it('counts a new epoch when the first note after silence restarts beat 0', () => {
    const { clock } = setup(100_000)
    clock.anchor(100_730)
    expect(clock.clockOutGrid()).toMatchObject({ anchorMs: 100_730, anchorBeat: 0, epoch: 1 })
  })

  it('is not running unless the source is internal', () => {
    const { clock } = setup(100_000)
    clock.set({ source: 'midi' })
    expect(clock.clockOutGrid().running).toBe(false)
    clock.set({ source: 'internal' })
    expect(clock.clockOutGrid().running).toBe(true)
  })

  it('moves to the page time with the handshake offset, and is null before one', () => {
    const { clock, time } = setup(100_000)
    expect(clock.clockOutGridForPage()).toBeNull()
    // The page's clock reads 40 000 when main's reads 100 000 (IPC delay ignored here).
    clock.handshake({ timeOrigin: 1.7e12, now: 40_000 }, 100_000)
    time.advanceTo(100_500)
    expect(clock.clockOutGridForPage()).toMatchObject({ anchorMs: 40_000, bpm: 120, running: true })
  })

  it('loses the page grid when the page is gone', () => {
    const { clock } = setup(100_000)
    clock.handshake({ timeOrigin: 1.7e12, now: 40_000 }, 100_000)
    clock.externalGone()
    expect(clock.clockOutGridForPage()).toBeNull()
  })
})
