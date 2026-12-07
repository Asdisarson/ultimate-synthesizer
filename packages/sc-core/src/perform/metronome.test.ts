import { describe, expect, it } from 'vitest'
import {
  DEFAULT_METRONOME,
  EMPTY_STEP,
  type EngineId,
  emptyPattern,
  type MetronomeSettings,
  type Pattern,
  type Step,
  type Track,
} from '../engines/index.js'
import { type ClockTimers, PerformanceClock } from './clock.js'
import { Metronome, type MetronomeClick } from './metronome.js'
import { LOOKAHEAD_MS } from './scheduler.js'
import {
  COUNT_IN_BEATS,
  SEQUENCER_START_LEAD_MS,
  Sequencer,
  type SequencerNote,
  type SequencerPlayer,
} from './sequencer.js'

/** A hand-driven time base and timer queue (as in sequencer.test.ts): nothing waits on a real clock. */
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
    stallTo(to: number) {
      now = to
    },
  }
}

interface Played {
  readonly at: number
  readonly note: number
}

class FakePlayer implements SequencerPlayer {
  readonly steps: Played[] = []
  releases = 0
  stepOn(_engine: EngineId, notes: readonly SequencerNote[], at: number): void {
    this.steps.push({ at, note: notes[0]?.note ?? -1 })
  }
  stepOff(): void {}
  releaseTracks(): void {
    this.releases++
  }
}

interface Sent extends MetronomeClick {
  readonly sentAt: number
}

const START = 100_000
/** 120 BPM: a beat is 500 ms. */
const BEAT = 500
const T0 = START + SEQUENCER_START_LEAD_MS

const n = (note: number) => ({ note, velocity: 100, gate: 0.5 })
function onePattern(): Pattern {
  const steps: Step[] = [{ ...EMPTY_STEP, notes: [n(60)] }]
  const t: Track = { length: 1, division: '1/4', steps }
  return { tracks: { ...emptyPattern().tracks, subtractive: t } }
}

function setup(
  opts: { on?: boolean; level?: number; armed?: boolean; mayAnchor?: () => boolean } = {},
) {
  const time = fakeTime(START)
  const clock = new PerformanceClock({ now: time.now, timers: time.timers })
  const player = new FakePlayer()
  const clicks: Sent[] = []
  const errors: unknown[] = []
  const state = {
    settings: { ...DEFAULT_METRONOME, on: opts.on ?? true, level: opts.level ?? -12 } as {
      on: boolean
      level: number
    },
    armed: opts.armed ?? false,
    failNext: false,
  }
  const metro: { current: Metronome | null } = { current: null }
  const seq = new Sequencer({
    clock,
    player,
    timers: time.timers,
    onError: (err) => errors.push(err),
    countIn: () => state.armed,
    onTransport: () => metro.current?.refresh(),
    ...(opts.mayAnchor && { mayAnchor: opts.mayAnchor }),
  })
  seq.setPattern(onePattern())
  metro.current = new Metronome({
    clock,
    source: seq,
    settings: (): MetronomeSettings => state.settings,
    timers: time.timers,
    onError: (err) => errors.push(err),
    player: {
      click: (click) => {
        if (state.failNext) {
          state.failNext = false
          throw new Error('scsynth queue full')
        }
        clicks.push({ ...click, sentAt: time.now() })
      },
    },
  })
  return { time, clock, player, seq, metro: metro.current, clicks, errors, state }
}

const times = (clicks: readonly Sent[]) => clicks.map((c) => c.atMs)
const near = (actual: readonly number[], expected: readonly number[]) => {
  expect(actual).toHaveLength(expected.length)
  actual.forEach((at, i) => {
    expect(at).toBeCloseTo(expected[i] as number, 6)
  })
}

describe('Metronome', () => {
  it('never clicks while the transport is stopped, on or off', () => {
    const { clicks, time } = setup({ on: true })
    time.advanceTo(START + 5000)
    expect(clicks).toEqual([])
  })

  it('clicks on each beat from the first beat of the run, the first of each bar accented', () => {
    const { seq, clicks, time } = setup()
    seq.play()
    time.advanceTo(T0 + 8 * BEAT)
    near(
      times(clicks).slice(0, 9),
      Array.from({ length: 9 }, (_, i) => T0 + i * BEAT),
    )
    expect(clicks.slice(0, 9).map((c) => c.accent)).toEqual([
      true,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
    ])
    expect(clicks[0]?.freq).toBeGreaterThan(clicks[1]?.freq as number)
    expect(clicks[0]?.amp).toBeGreaterThan(clicks[1]?.amp as number)
  })

  it('never sends a click further ahead than the lookahead, nor twice', () => {
    const { seq, clicks, time } = setup()
    seq.play()
    time.advanceTo(T0 + 40 * BEAT)
    expect(clicks.length).toBeGreaterThanOrEqual(40)
    for (const click of clicks) expect(click.atMs - click.sentAt).toBeLessThanOrEqual(LOOKAHEAD_MS)
    expect(new Set(times(clicks).map((t) => Math.round(t))).size).toBe(clicks.length)
  })

  it('is quiet while it is switched off, and the pattern plays on', () => {
    const { seq, clicks, player, time } = setup({ on: false })
    seq.play()
    time.advanceTo(T0 + 4 * BEAT)
    expect(clicks).toEqual([])
    expect(player.steps.length).toBeGreaterThanOrEqual(4)
  })

  it('clicks at the level it is given, the accent at the level and the others 4 dB under', () => {
    const { seq, clicks, state, time, metro } = setup({ level: -12 })
    seq.play()
    time.advanceTo(T0 + 2 * BEAT)
    expect(clicks[0]?.amp).toBeCloseTo(0.5 * 10 ** (-12 / 20), 9)
    expect(clicks[1]?.amp).toBeCloseTo(0.5 * 10 ** (-16 / 20), 9)
    state.settings.level = -24
    metro.refresh()
    time.advanceTo(T0 + 4 * BEAT)
    const last = clicks.at(-1) as Sent
    expect(last.amp).toBeCloseTo(0.5 * 10 ** ((last.accent ? -24 : -28) / 20), 9)
    // Never above full scale, whatever the level says.
    state.settings.level = 6
    metro.refresh()
    time.advanceTo(T0 + 8 * BEAT)
    expect(Math.max(...clicks.map((c) => c.amp))).toBeLessThanOrEqual(0.5)
  })

  it('switched on while playing, it clicks from the next beat on, with the bar kept', () => {
    const { seq, clicks, state, time, metro } = setup({ on: false })
    seq.play()
    time.advanceTo(T0 + 5 * BEAT + 100)
    state.settings.on = true
    metro.refresh()
    time.advanceTo(T0 + 9 * BEAT)
    near(
      times(clicks).slice(0, 4),
      [6, 7, 8, 9].map((i) => T0 + i * BEAT),
    )
    // Beat 8 is the bar's first: the accent follows the run, not the moment it was switched on.
    expect(clicks.slice(0, 4).map((c) => c.accent)).toEqual([false, false, true, false])
  })

  it('stops with the transport', () => {
    const { seq, clicks, time } = setup()
    seq.play()
    time.advanceTo(T0 + 2 * BEAT + 10)
    seq.stop()
    const sent = clicks.length
    time.advanceTo(T0 + 10 * BEAT)
    expect(clicks).toHaveLength(sent)
  })

  it('stop() leaves nothing to click until the transport asks again', () => {
    const { seq, clicks, time, metro } = setup()
    seq.play()
    time.advanceTo(T0 + BEAT + 10)
    metro.stop()
    const sent = clicks.length
    time.advanceTo(T0 + 6 * BEAT)
    expect(clicks).toHaveLength(sent)
    metro.refresh()
    time.advanceTo(T0 + 9 * BEAT)
    expect(clicks.length).toBeGreaterThan(sent)
  })

  it('keeps the beat through a tempo change: the next clicks fall on the new grid, none twice', () => {
    const { seq, clicks, clock, time } = setup()
    seq.play()
    time.advanceTo(T0 + 2 * BEAT + 100)
    const changedAt = time.now()
    clock.set({ bpm: 240 })
    time.advanceTo(changedAt + 8 * 250)
    const after = times(clicks).filter((at) => at > changedAt + LOOKAHEAD_MS)
    expect(after.length).toBeGreaterThanOrEqual(6)
    after.slice(1).forEach((at, i) => {
      expect(at - (after[i] as number)).toBeCloseTo(250, 6)
    })
    // Every click is a whole beat of the grid it was sent on: none was sent twice.
    const all = times(clicks)
    expect(new Set(all.map((t) => Math.round(t))).size).toBe(all.length)
    for (let i = 1; i < all.length; i++) expect(all[i]).toBeGreaterThan(all[i - 1] as number)
  })

  it('a click the player refuses is reported and the next one still goes', () => {
    const { seq, clicks, errors, state, time } = setup()
    seq.play()
    state.failNext = true
    time.advanceTo(T0 + 3 * BEAT)
    expect(errors).toHaveLength(1)
    expect(clicks.length).toBeGreaterThanOrEqual(2)
  })

  it('skips beats a stalled loop missed instead of clicking them in a burst', () => {
    const { seq, clicks, time } = setup()
    seq.play()
    time.advanceTo(T0 + BEAT + 10)
    const sent = clicks.length
    time.stallTo(T0 + 6 * BEAT + 10)
    time.advanceTo(T0 + 6 * BEAT + 60)
    const late = clicks.slice(sent)
    expect(late.length).toBeLessThanOrEqual(2)
    for (const click of late) expect(click.atMs).toBeGreaterThanOrEqual(T0 + 6 * BEAT)
  })

  it('accents the beat the run joined the grid on when the arp holds it', () => {
    const { seq, clicks, time } = setup({ mayAnchor: () => false })
    time.advanceTo(START + 1200)
    seq.play()
    time.advanceTo(START + 3500)
    // The next whole beat on the clock's own grid (beat 0 at construction).
    const first = clicks[0] as Sent
    expect(first.accent).toBe(true)
    expect(first.atMs).toBeGreaterThanOrEqual(START + 1200 - LOOKAHEAD_MS)
    expect((first.atMs - START) % BEAT).toBeCloseTo(0, 6)
    expect(clicks.slice(0, 5).map((c) => c.accent)).toEqual([true, false, false, false, true])
  })

  it('disposed, it clicks no more', () => {
    const { seq, clicks, time, metro } = setup()
    seq.play()
    time.advanceTo(T0 + 10)
    metro.dispose()
    const sent = clicks.length
    time.advanceTo(T0 + 5 * BEAT)
    expect(clicks).toHaveLength(sent)
  })
})

describe('Metronome on a MIDI clock', () => {
  function midi(opts: Parameters<typeof setup>[0] = {}) {
    const made = setup(opts)
    made.clock.set({ source: 'midi' })
    made.clock.handshake({ timeOrigin: 1, now: 0 }, START)
    return made
  }

  it('waits for the clock to run, clicks on its beats, and is quiet when it stops', () => {
    const { seq, clicks, clock, time } = midi()
    seq.play()
    time.advanceTo(START + 300)
    expect(clicks).toEqual([])
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 310, running: true })
    time.advanceTo(START + 310 + 2 * BEAT)
    near(
      times(clicks).slice(0, 3),
      [310, 310 + BEAT, 310 + 2 * BEAT].map((t) => START + t),
    )
    expect(clicks[0]?.accent).toBe(true)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 310, running: false })
    const sent = clicks.length
    time.advanceTo(START + 310 + 8 * BEAT)
    expect(clicks).toHaveLength(sent)
  })
})

describe('The count-in', () => {
  it('is one bar', () => {
    expect(COUNT_IN_BEATS).toBe(4)
  })

  it('four clicks, the first accented, then the first step exactly one bar after the first click', () => {
    const { seq, clicks, player, clock, time } = setup({ on: false, armed: true })
    seq.play()
    expect(seq.playing).toBe(true)
    expect(seq.countingIn).toBe(true)
    expect(seq.countIn).toEqual({ startBeat: 0, endBeat: 4 })
    // The grid is anchored at the first click.
    expect(clock.beatAt(T0)).toBeCloseTo(0, 9)
    time.advanceTo(T0 + 3 * BEAT + 10)
    expect(player.steps).toEqual([])
    time.advanceTo(T0 + 4 * BEAT + 10)
    near(
      times(clicks),
      [0, 1, 2, 3].map((i) => T0 + i * BEAT),
    )
    expect(clicks.map((c) => c.accent)).toEqual([true, false, false, false])
    near(
      player.steps.slice(0, 1).map((s) => s.at),
      [T0 + 4 * BEAT],
    )
    expect(seq.countingIn).toBe(false)
    expect(seq.countIn).toBeNull()
    // The metronome is off: no fifth click, and nothing after the bar.
    time.advanceTo(T0 + 12 * BEAT)
    expect(clicks).toHaveLength(4)
    expect(player.steps.length).toBeGreaterThan(4)
  })

  it('goes on clicking after the bar when the metronome is on, the bar line on the transport’s beat 0', () => {
    const { seq, clicks, player, time } = setup({ on: true, armed: true })
    seq.play()
    time.advanceTo(T0 + 9 * BEAT)
    expect(clicks.length).toBeGreaterThanOrEqual(9)
    near(
      times(clicks).slice(0, 9),
      Array.from({ length: 9 }, (_, i) => T0 + i * BEAT),
    )
    expect(clicks.slice(0, 9).map((c) => c.accent)).toEqual([
      true,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
    ])
    expect(player.steps[0]?.at).toBeCloseTo(T0 + 4 * BEAT, 6)
  })

  it('does not count in when record is not armed: the pattern starts at once, with no click while off', () => {
    const { seq, clicks, player, time } = setup({ on: false, armed: false })
    seq.play()
    expect(seq.countingIn).toBe(false)
    time.advanceTo(T0 + 3 * BEAT)
    expect(clicks).toEqual([])
    near(
      player.steps.slice(0, 1).map((s) => s.at),
      [T0],
    )
  })

  it('does not count in when play is pressed while already playing', () => {
    const { seq, clicks, state, time } = setup({ on: true, armed: false })
    seq.play()
    time.advanceTo(T0 + BEAT + 10)
    state.armed = true
    seq.play()
    expect(seq.countingIn).toBe(false)
    time.advanceTo(T0 + 6 * BEAT)
    expect(clicks.slice(0, 6).map((c) => c.accent)).toEqual([
      true,
      false,
      false,
      false,
      true,
      false,
    ])
  })

  it('stop during the count-in cancels it: no more clicks, no pattern', () => {
    const { seq, clicks, player, time } = setup({ on: false, armed: true })
    seq.play()
    time.advanceTo(T0 + BEAT + 10)
    const sent = clicks.length
    seq.stop()
    expect(seq.playing).toBe(false)
    expect(seq.countingIn).toBe(false)
    expect(seq.countIn).toBeNull()
    time.advanceTo(T0 + 10 * BEAT)
    expect(clicks).toHaveLength(sent)
    expect(player.steps).toEqual([])
  })

  it('a stopped transport counts in again on the next play', () => {
    const { seq, clicks, state, time } = setup({ on: false, armed: true })
    seq.play()
    time.advanceTo(T0 + 6 * BEAT)
    seq.stop()
    const before = clicks.length
    state.armed = true
    time.advanceTo(START + 20_000)
    seq.play()
    time.advanceTo(START + 20_000 + SEQUENCER_START_LEAD_MS + 4 * BEAT)
    expect(clicks.length - before).toBe(4)
  })

  it('the keys played during it are not written: the track grid is not live until the pattern starts', () => {
    const { seq, time } = setup({ on: false, armed: true })
    seq.play()
    time.advanceTo(T0 + 2 * BEAT)
    expect(seq.trackGrid('subtractive').live).toBe(false)
    time.advanceTo(T0 + 4 * BEAT + 10)
    expect(seq.trackGrid('subtractive').live).toBe(true)
  })

  it('the arp may not take the grid while it counts in (the transport plays)', () => {
    const { seq } = setup({ armed: true })
    seq.play()
    expect(seq.playing).toBe(true)
  })

  it('counts in from the next whole beat when something else holds the grid', () => {
    const { seq, clicks, player, time } = setup({ on: false, armed: true, mayAnchor: () => false })
    time.advanceTo(START + 1200)
    seq.play()
    time.advanceTo(START + 1200 + 4 * BEAT + 600)
    expect(clicks).toHaveLength(4)
    expect(clicks[0]?.accent).toBe(true)
    // The grid is beat 0 at START: the first click is a whole beat of it.
    expect((clicks[0]?.atMs as number) % BEAT).toBeCloseTo(START % BEAT, 6)
    near(
      player.steps.slice(0, 1).map((s) => s.at),
      [(clicks[0]?.atMs as number) + 4 * BEAT],
    )
  })

  it('a CmdPeriod’s stop (no release) ends it too, and the metronome with it', () => {
    const { seq, clicks, player, time } = setup({ on: true, armed: true })
    seq.play()
    time.advanceTo(T0 + 2 * BEAT + 10)
    seq.stop({ release: false })
    const sent = clicks.length
    time.advanceTo(T0 + 10 * BEAT)
    expect(clicks).toHaveLength(sent)
    expect(player.releases).toBe(0)
  })
})

describe('The count-in on a MIDI clock', () => {
  function midi(opts: Parameters<typeof setup>[0] = {}) {
    const made = setup(opts)
    made.clock.set({ source: 'midi' })
    made.clock.handshake({ timeOrigin: 1, now: 0 }, START)
    return made
  }

  it('waits for the clock like play does, then counts in from its next whole beat', () => {
    const { seq, clicks, player, clock, time } = midi({ on: false, armed: true })
    seq.play()
    time.advanceTo(START + 300)
    expect(seq.countingIn).toBe(true)
    expect(clicks).toEqual([])
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 310, running: true })
    time.advanceTo(START + 310 + 4 * BEAT + 50)
    near(
      times(clicks),
      [0, 1, 2, 3].map((i) => START + 310 + i * BEAT),
    )
    near(
      player.steps.slice(0, 1).map((s) => s.at),
      [START + 310 + 4 * BEAT],
    )
  })

  it('starts the bar over when the clock stops and runs again mid count-in', () => {
    const { seq, clicks, player, clock, time } = midi({ on: false, armed: true })
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: true })
    seq.play()
    time.advanceTo(START + 2 * BEAT + 10)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 0, running: false })
    const before = clicks.length
    expect(seq.countingIn).toBe(true)
    time.advanceTo(START + 3000)
    expect(clicks).toHaveLength(before)
    clock.follow({ sync: 'locked', bpm: 120, phaseAtMs: 3010, running: true })
    time.advanceTo(START + 3010 + 4 * BEAT + 50)
    expect(clicks.length - before).toBe(4)
    expect(clicks.at(-4)?.accent).toBe(true)
    near(
      player.steps.slice(0, 1).map((s) => s.at),
      [START + 3010 + 4 * BEAT],
    )
  })
})
