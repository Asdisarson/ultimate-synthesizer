import { describe, expect, it } from 'vitest'
import {
  type ArpNote,
  type ArpSettings,
  DEFAULT_ARP_SETTINGS,
  type VoiceMode,
} from '../engines/index.js'
import { ARP_START_LEAD_MS, Arpeggiator, type ArpPlayer } from './arp.js'
import { type ClockTimers, PerformanceClock } from './clock.js'
import { LOOKAHEAD_MS } from './scheduler.js'

/** A hand-driven time base and timer queue (as in clock.test.ts): nothing waits on a real clock. */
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
    pending: () => timers.size,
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

type Call =
  | { op: 'on'; engine: string; key: number; note: number; velocity: number; at: number }
  | { op: 'off'; engine: string; key: number; at: number }
  | { op: 'releaseSteps' }

class FakePlayer implements ArpPlayer {
  readonly calls: Call[] = []
  active = 'subtractive'
  readonly settingsBy = new Map<string, ArpSettings>()
  readonly modes = new Map<string, VoiceMode>()
  failNext: Error | null = null
  failOffNext: Error | null = null
  failModeNext: Error | null = null
  failReleaseNext: Error | null = null
  mayAnchor?: () => boolean

  engine(): string {
    return this.active
  }
  settings(engine: string): ArpSettings {
    return this.settingsBy.get(engine) ?? { ...DEFAULT_ARP_SETTINGS, on: true }
  }
  voiceMode(engine: string): VoiceMode {
    if (this.failModeNext) {
      const err = this.failModeNext
      this.failModeNext = null
      throw err
    }
    return this.modes.get(engine) ?? 'poly'
  }
  stepOn(engine: string, key: number, note: number, velocity: number, at: number): void {
    if (this.failNext) {
      const err = this.failNext
      this.failNext = null
      throw err
    }
    this.calls.push({ op: 'on', engine, key, note, velocity, at })
  }
  stepOff(engine: string, key: number, at: number): void {
    if (this.failOffNext) {
      const err = this.failOffNext
      this.failOffNext = null
      throw err
    }
    this.calls.push({ op: 'off', engine, key, at })
  }
  releaseSteps(): void {
    if (this.failReleaseNext) {
      const err = this.failReleaseNext
      this.failReleaseNext = null
      throw err
    }
    this.calls.push({ op: 'releaseSteps' })
  }
  ons() {
    return this.calls.filter((c): c is Extract<Call, { op: 'on' }> => c.op === 'on')
  }
  set(engine: string, patch: Partial<ArpSettings>): void {
    this.settingsBy.set(engine, { ...this.settings(engine), ...patch })
  }
}

const START = 100_000
/** 120 BPM: a 1/16 step is 125 ms. */
const STEP = 125
const T0 = START + ARP_START_LEAD_MS

function setup(opts: { random?: () => number } = {}) {
  const time = fakeTime(START)
  const clock = new PerformanceClock({ now: time.now, timers: time.timers })
  const player = new FakePlayer()
  const errors: unknown[] = []
  const arp = new Arpeggiator({
    clock,
    player,
    timers: time.timers,
    onError: (err) => errors.push(err),
    ...opts,
  })
  return { time, clock, player, arp, errors }
}

const v = (note: number, velocity = 100): ArpNote[] => [{ note, velocity }]
/** Hold C E G from `source`, pressed in that order, velocities 90/91/92. */
function holdTriad(arp: Arpeggiator, source = 'kbd') {
  arp.keyDown(source, 60, v(60, 90))
  arp.keyDown(source, 64, v(64, 91))
  arp.keyDown(source, 67, v(67, 92))
}
const notes = (player: FakePlayer) => player.ons().map((c) => c.note)
const times = (player: FakePlayer) => player.ons().map((c) => c.at)

describe('Arpeggiator: stepping on the clock (46.4, 46.6)', () => {
  it('never plays a step again when the clock hands back a time it already played (#56 review)', () => {
    const { arp, player, clock, time } = setup()
    arp.keyDown('kbd', 60, v(60))
    // A clock that sticks on one step whatever it is asked (float round trip
    // at epoch-ms times): the pump must stop, not loop on it. Bounded, so a
    // regression fails here instead of hanging the run.
    let calls = 0
    const stuck = { index: 1, beat: 0.25, timeMs: T0 + STEP }
    ;(clock as { nextStep: PerformanceClock['nextStep'] }).nextStep = () =>
      ++calls > 500 ? null : stuck
    time.advanceTo(T0 + STEP)
    expect(times(player)).toEqual([T0, T0 + STEP])
    expect(calls).toBeLessThan(10)
  })

  it('the first note after silence starts a step at once, a lead ahead, and re-anchors the internal grid there', () => {
    const { arp, player, clock } = setup()
    arp.keyDown('kbd', 60, v(60))
    expect(player.ons()).toEqual([
      { op: 'on', engine: 'subtractive', key: 1, note: 60, velocity: 100, at: T0 },
    ])
    expect(clock.beatAt(T0)).toBe(0)
  })

  it('joins the grid at its next step when it may not move it: the transport is playing (#127)', () => {
    const { arp, player, clock, time } = setup()
    player.mayAnchor = () => false
    time.advanceTo(START + 130)
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(START + 3 * STEP)
    // Beat 0 stayed at START: the first step is the grid's next 1/16.
    expect(clock.beatAt(START)).toBeCloseTo(0, 9)
    expect(times(player)).toEqual([START + 2 * STEP, START + 3 * STEP])
  })

  it('schedules only the steps inside the lookahead: one or two in flight, never more', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    for (let t = START; t < START + 2_000; t += 5) {
      time.advanceTo(t)
      const ahead = player.ons().filter((c) => c.at > t)
      expect(ahead.length).toBeLessThanOrEqual(2)
      for (const call of ahead) expect(call.at - t).toBeLessThanOrEqual(LOOKAHEAD_MS)
    }
    expect(player.ons().length).toBeGreaterThanOrEqual(15)
  })

  it('steps on the 1/16 grid at 120 BPM: 125 ms apart, the times the clock gives (one time base)', () => {
    const { arp, player, time, clock } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + 7 * STEP)
    expect(times(player)).toEqual(Array.from({ length: 8 }, (_, i) => T0 + i * STEP))
    for (const [i, at] of times(player).entries()) {
      if (i > 0) expect(clock.nextStep('1/16', 0.5, at - 1)?.timeMs).toBe(at)
    }
  })

  it("plays the triad up, with each key's velocity, and two octaves when asked", () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { octaves: 2 })
    holdTriad(arp)
    time.advanceTo(T0 + 7 * STEP)
    expect(notes(player)).toEqual([60, 64, 67, 72, 76, 79, 60, 64])
    expect(player.ons().map((c) => c.velocity)).toEqual([90, 91, 92, 90, 91, 92, 90, 91])
  })

  it('ends each step by its gate: 50 % of the step, a fresh key per step', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + 2 * STEP)
    const offs = player.calls.filter((c) => c.op === 'off')
    expect(offs.slice(0, 2)).toEqual([
      { op: 'off', engine: 'subtractive', key: 1, at: T0 + STEP / 2 },
      { op: 'off', engine: 'subtractive', key: 2, at: T0 + STEP + STEP / 2 },
    ])
    expect(new Set(player.ons().map((c) => c.key)).size).toBe(player.ons().length)
  })

  it('a gate of 100 % ends the step exactly where the next starts; 5 % is short', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { gate: 1 })
    holdTriad(arp)
    time.advanceTo(T0 + STEP)
    expect(player.calls.find((c) => c.op === 'off')).toMatchObject({ key: 1, at: T0 + STEP })
    const short = setup()
    short.player.set('subtractive', { gate: 0.05 })
    holdTriad(short.arp)
    short.time.advanceTo(T0 + STEP)
    expect(short.player.calls.find((c) => c.op === 'off')).toMatchObject({ at: T0 + 6.25 })
  })

  it('sends a release only once its time is inside the lookahead', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { division: '1/1', gate: 1 })
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(T0 + 1_000)
    expect(player.calls.filter((c) => c.op === 'off')).toEqual([])
    time.advanceTo(T0 + 2_000 - LOOKAHEAD_MS)
    expect(player.calls.filter((c) => c.op === 'off')).toEqual([
      { op: 'off', engine: 'subtractive', key: 1, at: T0 + 2_000 },
    ])
  })

  it('swing delays every second step', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { swing: 0.75 })
    holdTriad(arp)
    time.advanceTo(T0 + 4 * STEP)
    expect(times(player).map((t) => t - T0)).toEqual([0, 187.5, 250, 437.5, 500])
  })

  it('a tempo change takes effect at the next unscheduled step, on the grid it keeps (#61)', () => {
    const { arp, player, time, clock } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + STEP - LOOKAHEAD_MS) // step 1 is now scheduled
    clock.set({ bpm: 240 })
    time.advanceTo(T0 + 1_000)
    const [first, second, third, fourth] = times(player) as number[]
    expect(first).toBe(T0)
    expect(second).toBe(T0 + STEP)
    // The grid keeps its phase (beat 0.5 falls 87.5 ms after the change at
    // beat 0.15), and from there a 1/16 is 62.5 ms.
    expect(third).toBeCloseTo(T0 + 162.5, 9)
    expect((fourth as number) - (third as number)).toBeCloseTo(62.5, 9)
  })

  it('slowing down never plays a grid step twice: the next step is the one after the scheduled one (#61)', () => {
    const { arp, player, time, clock } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + STEP - LOOKAHEAD_MS) // step 1 (beat 0.25) is now scheduled
    clock.set({ bpm: 60 })
    time.advanceTo(T0 + 1_000)
    const [first, second, third, fourth] = times(player) as number[]
    expect(first).toBe(T0)
    expect(second).toBe(T0 + STEP)
    // Beat 0.25 is played already, so the next step is beat 0.5: 350 ms after
    // the change at beat 0.15 — not beat 0.25 again on the slower line.
    expect(third).toBeCloseTo(T0 + 75 + 350, 9)
    expect((fourth as number) - (third as number)).toBeCloseTo(250, 9)
    // The step before the change ends by its gate on the grid it was played on.
    expect(player.calls.find((c) => c.op === 'off' && c.key === 2)).toMatchObject({
      at: T0 + STEP + STEP / 2,
    })
  })

  it('slowing down with two steps in flight still plays each grid step once (#61)', () => {
    const { arp, player, time, clock } = setup()
    player.set('subtractive', { division: '1/32' }) // 62.5 ms: two steps fit the lookahead
    holdTriad(arp)
    time.advanceTo(T0 + 25) // steps 0 and 1 played or scheduled, step 2 not yet
    expect(times(player)).toEqual([T0, T0 + 62.5])
    clock.set({ bpm: 30 })
    time.advanceTo(T0 + 2_000)
    const played = times(player)
    // After the change (beat 0.05 at T0 + 25) a 1/32 is 250 ms: beat 0.25 is next.
    expect(played[2]).toBeCloseTo(T0 + 25 + 0.2 * 2_000, 9)
    expect(new Set(played).size).toBe(played.length)
  })

  it('speeding up skips a step the new tempo puts at or before the one already scheduled (#61)', () => {
    const { arp, player, time, clock } = setup()
    clock.set({ bpm: 60 })
    player.set('subtractive', { division: '1/32' }) // 125 ms at 60 BPM
    holdTriad(arp)
    time.advanceTo(T0 + 75) // step 1 (beat 0.125, T0 + 125) is now scheduled
    expect(times(player)).toEqual([T0, T0 + 125])
    clock.set({ bpm: 300 })
    time.advanceTo(T0 + 200)
    // On the new line beat 0.25 would fall at T0 + 110, before step 1: skipped.
    // Beat 0.375 is next, 60 ms after the change at beat 0.075, then 25 ms steps.
    const [, , third, fourth] = times(player) as number[]
    expect(third).toBeCloseTo(T0 + 135, 9)
    expect(fourth).toBeCloseTo(T0 + 160, 9)
  })

  it('MIDI clock: new notes quantise to the next step of its grid, and nothing steps while it waits', () => {
    const { arp, player, time, clock } = setup()
    clock.set({ source: 'midi' })
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(START + 500)
    expect(player.ons()).toEqual([])
    clock.handshake({ timeOrigin: 1, now: 0 }, START)
    // Beat 0 at START + 0 on main's base; 120 BPM.
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    time.advanceTo(START + 1_000)
    expect(times(player)[0]).toBe(START + 625)
  })

  it('MIDI Stop pauses: the sounding step is released (at or after its start) and stepping waits for Start', () => {
    const { arp, player, time, clock } = setup()
    clock.set({ source: 'midi' })
    clock.handshake({ timeOrigin: 1, now: 0 }, START)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    holdTriad(arp)
    time.advanceTo(START + 400)
    const before = player.ons().length
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: false })
    expect(player.calls.at(-1)).toEqual({ op: 'releaseSteps' })
    time.advanceTo(START + 2_000)
    expect(player.ons()).toHaveLength(before)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 2_000, running: true })
    time.advanceTo(START + 3_000)
    expect(player.ons().length).toBeGreaterThan(before)
  })
})

describe('Arpeggiator: no wake-ups while the clock waits (#43 ship review)', () => {
  /** setup() with the arp's own timers counted: how often it woke itself up. */
  function counted() {
    const time = fakeTime(START)
    const clock = new PerformanceClock({ now: time.now, timers: time.timers })
    const player = new FakePlayer()
    let wakeups = 0
    const timers: ClockTimers = {
      setTimeout: (fn, ms) =>
        time.timers.setTimeout(() => {
          wakeups++
          fn()
        }, ms),
      clearTimeout: (handle) => time.timers.clearTimeout(handle),
    }
    const arp = new Arpeggiator({ clock, player, timers })
    return { time, clock, player, arp, wakeups: () => wakeups }
  }

  it('a held key on MIDI clock before Start keeps no timer running; Start begins the steps', () => {
    const { arp, player, time, clock, wakeups } = counted()
    clock.set({ source: 'midi' })
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(START + 1_000)
    expect(wakeups()).toBe(0)
    expect(player.ons()).toEqual([])
    clock.handshake({ timeOrigin: 1, now: 0 }, START)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    time.advanceTo(START + 2_000)
    expect(player.ons().length).toBeGreaterThan(0)
    expect(wakeups()).toBeGreaterThan(0)
  })

  it('after a MIDI Stop, a held key keeps no timer running until Start', () => {
    const { arp, player, time, clock, wakeups } = counted()
    clock.set({ source: 'midi' })
    clock.handshake({ timeOrigin: 1, now: 0 }, START)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(START + 400)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: false })
    // The paused step's pending release (if any) is gone with the pause.
    time.advanceTo(START + 450)
    const paused = wakeups()
    time.advanceTo(START + 2_000)
    expect(wakeups()).toBe(paused)
    const before = player.ons().length
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 2_000, running: true })
    time.advanceTo(START + 3_000)
    expect(player.ons().length).toBeGreaterThan(before)
  })
})

describe('Arpeggiator: the held set (47.4-47.6)', () => {
  it('a key-up removes that key; the last one up stops the arp, its sounding step ending by its gate', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + 2 * STEP)
    arp.keyUp('kbd', 64)
    time.advanceTo(T0 + 5 * STEP)
    // The step count runs on: step 3 of the cycle C G is G.
    expect(notes(player)).toEqual([60, 64, 67, 67, 60, 67])
    arp.keyUp('kbd', 60)
    arp.keyUp('kbd', 67)
    const played = player.ons().length
    time.advanceTo(T0 + 20 * STEP)
    expect(player.ons()).toHaveLength(played)
    expect(player.calls).not.toContainEqual({ op: 'releaseSteps' })
    const last = player.ons().at(-1)
    expect(player.calls.at(-1)).toEqual({
      op: 'off',
      engine: 'subtractive',
      key: last?.key,
      at: (last?.at as number) + STEP / 2,
    })
    expect(arp.holding).toBe(false)
    expect(time.pending()).toBe(1) // the clock's own beat timer only
  })

  it('one arp over every source: their keys join one set, in press order', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { mode: 'asPlayed' })
    arp.keyDown('kbd', 67, v(67))
    arp.keyDown('midi:a', 60, v(60))
    arp.keyDown('mcp', 64, v(64))
    time.advanceTo(T0 + 5 * STEP)
    expect(notes(player)).toEqual([67, 60, 64, 67, 60, 64])
  })

  it('a key re-pressed moves to the end of the press order', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { mode: 'asPlayed' })
    arp.keyDown('kbd', 60, v(60))
    arp.keyDown('kbd', 64, v(64))
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(T0 + 2 * STEP)
    // Step 0 went out with the first key alone; then the order is E, C.
    expect(notes(player)).toEqual([60, 60, 64])
  })

  it('a key carries the notes the earlier stages made of it (a chord) and its velocity', () => {
    const { arp, player, time } = setup()
    arp.keyDown('kbd', 60, [
      { note: 60, velocity: 70 },
      { note: 64, velocity: 70 },
      { note: 67, velocity: 70 },
    ])
    time.advanceTo(T0 + 2 * STEP)
    expect(notes(player)).toEqual([60, 64, 67])
    arp.keyUp('kbd', 60)
    expect(arp.holding).toBe(false)
  })

  it("releaseSource removes that source's keys, the others play on", () => {
    const { arp, player, time } = setup()
    arp.keyDown('kbd', 60, v(60))
    arp.keyDown('midi:a', 72, v(72))
    time.advanceTo(T0 + STEP)
    arp.releaseSource('kbd')
    time.advanceTo(T0 + 4 * STEP)
    expect(notes(player).slice(2)).toEqual([72, 72, 72])
  })

  it('latch: releasing every key keeps the set running', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    holdTriad(arp)
    arp.keyUp('kbd', 60)
    arp.keyUp('kbd', 64)
    arp.keyUp('kbd', 67)
    time.advanceTo(T0 + 5 * STEP)
    expect(notes(player)).toEqual([60, 64, 67, 60, 64, 67])
    expect(arp.holding).toBe(true)
  })

  it('latch: with nothing held a new key replaces the set; with keys held it adds', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    holdTriad(arp)
    for (const n of [60, 64, 67]) arp.keyUp('kbd', n)
    time.advanceTo(T0 + 2 * STEP)
    arp.keyDown('kbd', 50, v(50)) // nothing held: replaces C E G
    arp.keyDown('kbd', 52, v(52)) // 50 still held: adds
    const from = player.ons().length
    time.advanceTo(T0 + 6 * STEP)
    expect(notes(player).slice(from)).toEqual([50, 52, 50, 52])
  })

  it('latch survives blur, a hidden page and an unplug (releaseSource): latched keys belong to no source', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    arp.keyDown('kbd', 60, v(60))
    arp.releaseSource('kbd')
    time.advanceTo(T0 + 3 * STEP)
    expect(notes(player)).toEqual([60, 60, 60, 60])
  })

  it('latch off releases the latched set at once (the sounding step at or after its start) and stops', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    arp.keyDown('kbd', 60, v(60))
    arp.keyUp('kbd', 60)
    time.advanceTo(T0 + STEP)
    player.set('subtractive', { latch: false })
    arp.refresh()
    expect(player.calls.at(-1)).toEqual({ op: 'releaseSteps' })
    const played = player.ons().length
    time.advanceTo(T0 + 10 * STEP)
    expect(player.ons()).toHaveLength(played)
    expect(arp.holding).toBe(false)
  })

  it('latch off keeps the keys still held', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    arp.keyDown('kbd', 60, v(60))
    arp.keyUp('kbd', 60)
    arp.keyDown('kbd', 64, v(64)) // replaces: the set is just 64, held
    arp.keyDown('kbd', 67, v(67))
    arp.keyUp('kbd', 67) // latched, not held
    player.set('subtractive', { latch: false })
    arp.refresh()
    expect(player.calls).not.toContainEqual({ op: 'releaseSteps' })
    const from = player.ons().length
    time.advanceTo(T0 + 3 * STEP)
    expect(new Set(notes(player).slice(from))).toEqual(new Set([64]))
  })

  it('clear (allNotesOff, Panic, renderer gone) empties the set, latch and all, and stops', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    holdTriad(arp)
    time.advanceTo(T0 + STEP)
    arp.clear()
    expect(player.calls.at(-1)).toEqual({ op: 'releaseSteps' })
    const played = player.ons().length
    time.advanceTo(T0 + 10 * STEP)
    expect(player.ons()).toHaveLength(played)
    expect(arp.holding).toBe(false)
    expect(time.pending()).toBe(1) // the clock's own beat timer only
    // The next key starts afresh: a new anchor, a lead ahead.
    arp.keyDown('kbd', 72, v(72))
    expect(player.ons().at(-1)?.at).toBe(T0 + 10 * STEP + ARP_START_LEAD_MS)
  })

  it('clear without release (CmdPeriod freed every node already) sends nothing', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + STEP)
    const calls = player.calls.length
    arp.clear({ release: false })
    time.advanceTo(T0 + 10 * STEP)
    expect(player.calls).toHaveLength(calls)
  })
})

describe('Arpeggiator: engines and voice modes (47.6, 47.7)', () => {
  it('an engine switch plays the newly active engine from the next step; the old step ends by its gate there', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    time.advanceTo(T0 + STEP - LOOKAHEAD_MS - 1)
    player.active = 'fm'
    time.advanceTo(T0 + 3 * STEP)
    expect(player.ons().map((c) => c.engine)).toEqual(['subtractive', 'fm', 'fm', 'fm'])
    expect(player.calls.find((c) => c.op === 'off')).toMatchObject({
      engine: 'subtractive',
      key: 1,
    })
  })

  it('a switch to an engine whose latch is off lets the latched set go, but the sounding step ends by its gate (#62)', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    arp.keyDown('kbd', 60, v(60))
    arp.keyUp('kbd', 60)
    time.advanceTo(T0 + 10)
    expect(notes(player)).toEqual([60])
    player.active = 'fm'
    arp.engineSwitched()
    expect(player.calls).not.toContainEqual({ op: 'releaseSteps' })
    expect(arp.holding).toBe(false)
    time.advanceTo(T0 + 10 * STEP)
    expect(player.ons()).toHaveLength(1)
    expect(player.calls.at(-1)).toEqual({
      op: 'off',
      engine: 'subtractive',
      key: 1,
      at: T0 + STEP / 2,
    })
    expect(player.calls).not.toContainEqual({ op: 'releaseSteps' })
    expect(time.pending()).toBe(1) // the clock's own beat timer only
  })

  it('legato: a switch to a latch-off engine ends the line where the next step would have started (#62)', () => {
    const { arp, player, time } = setup()
    player.modes.set('subtractive', 'legato')
    player.set('subtractive', { latch: true })
    arp.keyDown('kbd', 60, v(60))
    arp.keyUp('kbd', 60)
    time.advanceTo(T0 + 10)
    player.active = 'fm'
    arp.engineSwitched()
    time.advanceTo(T0 + 10 * STEP)
    expect(player.calls).toEqual([
      { op: 'on', engine: 'subtractive', key: 1, note: 60, velocity: 100, at: T0 },
      { op: 'off', engine: 'subtractive', key: 1, at: T0 + STEP },
    ])
  })

  it('a switch keeps every key still held, and a latched set on a latch-on engine', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { latch: true })
    player.set('fm', { latch: true })
    arp.keyDown('kbd', 60, v(60))
    arp.keyUp('kbd', 60)
    arp.keyDown('kbd', 64, v(64)) // nothing held: replaces (step 0 went out with 60)
    time.advanceTo(T0 + 10)
    player.active = 'fm'
    arp.engineSwitched()
    time.advanceTo(T0 + 3 * STEP)
    expect(notes(player)).toEqual([60, 64, 64, 64])
    expect(player.ons().map((c) => c.engine)).toEqual(['subtractive', 'fm', 'fm', 'fm'])
    expect(arp.holding).toBe(true)
  })

  it('an active engine with its arp off rests; the set waits for an engine whose arp is on', () => {
    const { arp, player, time } = setup()
    player.set('fm', { on: false })
    holdTriad(arp)
    time.advanceTo(T0 + STEP - LOOKAHEAD_MS - 1)
    player.active = 'fm'
    time.advanceTo(T0 + 4 * STEP)
    expect(player.ons()).toHaveLength(1)
    player.active = 'subtractive'
    time.advanceTo(T0 + 6 * STEP)
    expect(player.ons().length).toBeGreaterThan(1)
  })

  it('poly: chord mode plays every held note on each step, each its own voice and gate', () => {
    const { arp, player, time } = setup()
    player.set('subtractive', { mode: 'chord' })
    holdTriad(arp)
    // The first step goes out with the first key (46.4: at once); the next has the chord.
    time.advanceTo(T0 + STEP)
    expect(player.ons().map((c) => [c.note, c.at])).toEqual([
      [60, T0],
      [60, T0 + STEP],
      [64, T0 + STEP],
      [67, T0 + STEP],
    ])
    time.advanceTo(T0 + 2 * STEP)
    expect(player.calls.filter((c) => c.op === 'off')).toHaveLength(4)
  })

  it('mono: one voice per step with the gate; a chord step sounds its top note', () => {
    const { arp, player, time } = setup()
    player.modes.set('subtractive', 'mono')
    player.set('subtractive', { mode: 'chord' })
    holdTriad(arp)
    time.advanceTo(T0 + STEP)
    expect(notes(player)).toEqual([60, 67])
    expect(player.calls.filter((c) => c.op === 'off')[0]).toMatchObject({ at: T0 + STEP / 2 })
  })

  it('legato: a new key per step and the last one let go at the same time, the gate ignored', () => {
    const { arp, player, time } = setup()
    player.modes.set('subtractive', 'legato')
    holdTriad(arp)
    time.advanceTo(T0 + 2 * STEP)
    expect(player.calls).toEqual([
      { op: 'on', engine: 'subtractive', key: 1, note: 60, velocity: 90, at: T0 },
      { op: 'on', engine: 'subtractive', key: 2, note: 64, velocity: 91, at: T0 + STEP },
      { op: 'off', engine: 'subtractive', key: 1, at: T0 + STEP },
      { op: 'on', engine: 'subtractive', key: 3, note: 67, velocity: 92, at: T0 + 2 * STEP },
      { op: 'off', engine: 'subtractive', key: 2, at: T0 + 2 * STEP },
    ])
  })

  it('legato: when the set empties, the line ends where the next step would have started', () => {
    const { arp, player, time } = setup()
    player.modes.set('subtractive', 'legato')
    arp.keyDown('kbd', 60, v(60))
    time.advanceTo(T0 + 10)
    arp.keyUp('kbd', 60)
    time.advanceTo(T0 + 5 * STEP)
    expect(player.calls.slice(1)).toEqual([
      { op: 'off', engine: 'subtractive', key: 1, at: T0 + STEP },
    ])
  })

  it('random draws from the injected RNG', () => {
    const { arp, player, time } = setup({ random: () => 0.99 })
    player.set('subtractive', { mode: 'random' })
    holdTriad(arp)
    time.advanceTo(T0 + 2 * STEP)
    expect(notes(player)).toEqual([60, 67, 67])
  })
})

describe('Arpeggiator: robustness', () => {
  it('a step that cannot be scheduled is reported, and the arp steps on', () => {
    const { arp, player, time, errors } = setup()
    player.failNext = new Error('scsynth queue full')
    holdTriad(arp)
    expect(errors).toEqual([new Error('scsynth queue full')])
    time.advanceTo(T0 + 2 * STEP)
    expect(notes(player)).toEqual([64, 67])
  })

  it('a release that cannot be scheduled (from the timer) is reported, and the arp steps on', () => {
    const { arp, player, time, errors } = setup()
    holdTriad(arp)
    player.failOffNext = new Error('scsynth queue full')
    expect(() => time.advanceTo(T0 + 3 * STEP)).not.toThrow()
    expect(errors).toEqual([new Error('scsynth queue full')])
    expect(notes(player)).toEqual([60, 64, 67, 60])
    expect(time.pending()).toBe(2) // the clock's beat timer and the arp's tick: still armed
  })

  it('a legato release that cannot be scheduled is reported, and the line steps on', () => {
    const { arp, player, time, errors } = setup()
    player.modes.set('subtractive', 'legato')
    holdTriad(arp)
    player.failOffNext = new Error('packet too large')
    expect(() => time.advanceTo(T0 + 3 * STEP)).not.toThrow()
    expect(errors).toEqual([new Error('packet too large')])
    expect(notes(player)).toEqual([60, 64, 67, 60])
  })

  it('a release that cannot be scheduled on a key-down is reported, not thrown to the caller', () => {
    const { arp, player, time, errors } = setup()
    arp.keyDown('kbd', 60, v(60))
    // The first step's release (T0 + STEP / 2) is inside the lookahead now, but no tick has sent it yet.
    time.advanceTo(T0 + STEP / 2 - LOOKAHEAD_MS + 1)
    expect(player.calls.filter((c) => c.op === 'off')).toEqual([])
    player.failOffNext = new Error('scsynth queue full')
    expect(() => arp.keyDown('kbd', 64, v(64))).not.toThrow()
    expect(errors).toEqual([new Error('scsynth queue full')])
    time.advanceTo(T0 + 2 * STEP)
    expect(notes(player)).toEqual([60, 64, 60])
  })

  it('whatever else throws inside a look-ahead, the arp is still armed and steps on', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    player.failModeNext = new Error('engine gone')
    expect(() => time.advanceTo(T0 + STEP)).toThrow('engine gone')
    time.advanceTo(T0 + 3 * STEP)
    // The step at T0 + STEP is lost; the ones after it play in order.
    expect(times(player)).toEqual([T0, T0 + 2 * STEP, T0 + 3 * STEP])
    expect(notes(player)).toEqual([60, 64, 67])
  })

  it('MIDI Stop: a releaseSteps that throws is reported, never thrown out of the clock listener; Start steps on (#62)', () => {
    const { arp, player, time, clock, errors } = setup()
    clock.set({ source: 'midi' })
    clock.handshake({ timeOrigin: 1, now: 0 }, START)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    holdTriad(arp)
    time.advanceTo(START + 400)
    const before = player.ons().length
    player.failReleaseNext = new Error('scsynth queue full')
    expect(() =>
      clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: false }),
    ).not.toThrow()
    expect(errors).toEqual([new Error('scsynth queue full')])
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 2_000, running: true })
    time.advanceTo(START + 3_000)
    expect(player.ons().length).toBeGreaterThan(before)
  })

  it('a releaseSteps that throws on a halt (clear, latch off) is reported, not thrown, and the arp still stops (#62)', () => {
    const { arp, player, time, errors } = setup()
    player.set('subtractive', { latch: true })
    holdTriad(arp)
    time.advanceTo(T0 + STEP)
    player.failReleaseNext = new Error('packet too large')
    expect(() => arp.clear()).not.toThrow()
    expect(errors).toEqual([new Error('packet too large')])
    expect(arp.holding).toBe(false)
    expect(time.pending()).toBe(1) // the clock's own beat timer only
    arp.keyDown('kbd', 60, v(60))
    arp.keyUp('kbd', 60)
    player.set('subtractive', { latch: false })
    player.failReleaseNext = new Error('packet too large')
    expect(() => arp.refresh()).not.toThrow()
    expect(errors).toHaveLength(2)
    expect(time.pending()).toBe(1)
  })

  it('dispose stops every timer and ignores later keys', () => {
    const { arp, player, time } = setup()
    holdTriad(arp)
    arp.dispose()
    expect(time.pending()).toBe(1) // the clock's own beat timer only
    arp.keyDown('kbd', 72, v(72))
    time.advanceTo(T0 + 5 * STEP)
    expect(notes(player)).toEqual([60])
  })
})
