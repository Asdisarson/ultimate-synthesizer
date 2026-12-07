import { describe, expect, it } from 'vitest'
import {
  CLOCK_OUT_HORIZON_MS,
  CLOCK_OUT_MIN_GAP_MS,
  CLOCK_OUT_PPQN,
  CLOCK_OUT_RESYNC_MS,
  type ClockOutGrid,
  type ClockOutMessage,
  ClockOutPlanner,
  clockOutGridToPageTime,
  pulseTimeMs,
} from './clock-out.js'

const CLOCK = 0xf8
const START = 0xfa
const STOP = 0xfc

/** A grid at 120 BPM (500 ms a beat, 20.8333 ms a pulse) with beat 0 at `anchorMs`. */
function grid(over: Partial<ClockOutGrid> = {}): ClockOutGrid {
  return { running: true, bpm: 120, anchorMs: 1_000, anchorBeat: 0, epoch: 0, ...over }
}

/** Walk the planner from `from` to `to` in `step` ms pumps, collecting what it queues. */
function pump(planner: ClockOutPlanner, from: number, to: number, step = 10): ClockOutMessage[] {
  const out: ClockOutMessage[] = []
  for (let now = from; now <= to; now += step) out.push(...planner.take(now))
  return out
}

const pulses = (messages: readonly ClockOutMessage[]) => messages.filter((m) => m.status === CLOCK)

describe('pulseTimeMs', () => {
  it('puts 24 pulses in a beat from the grid', () => {
    const g = grid({ anchorMs: 1_000 })
    expect(CLOCK_OUT_PPQN).toBe(24)
    expect(pulseTimeMs(g, 0)).toBeCloseTo(1_000)
    expect(pulseTimeMs(g, 24)).toBeCloseTo(1_500)
    expect(pulseTimeMs(g, 1)).toBeCloseTo(1_000 + 500 / 24)
  })

  it('reads the phase from an anchor that is not at beat 0 (a rebased tempo)', () => {
    const g = grid({ anchorMs: 2_000, anchorBeat: 3.5, bpm: 60 })
    // Beat 3.5 is pulse 84; beat 4 (pulse 96) is half a beat of 1000 ms on.
    expect(pulseTimeMs(g, 84)).toBeCloseTo(2_000)
    expect(pulseTimeMs(g, 96)).toBeCloseTo(2_500)
  })
})

describe('clockOutGridToPageTime', () => {
  it('moves the phase to the page by the offset and keeps the rest', () => {
    const page = clockOutGridToPageTime(grid({ anchorMs: 1_700_000_001_000 }), 1_700_000_000_000)
    expect(page.anchorMs).toBe(1_000)
    expect(page.bpm).toBe(120)
    expect(page.epoch).toBe(0)
  })
})

describe('ClockOutPlanner', () => {
  it('sends nothing while no output is enabled or no grid is known', () => {
    const planner = new ClockOutPlanner()
    expect(pump(planner, 0, 2_000)).toEqual([])
    planner.setGrid(grid())
    expect(pump(planner, 0, 2_000)).toEqual([])
    planner.setEnabled(true)
    planner.setGrid(null)
    expect(pump(planner, 0, 2_000)).toEqual([])
  })

  it('starts on the next whole beat with a Start and its first pulse at the same time', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 1_000 }))
    // Now is 1_120: beat 0.24, so beat 1 (1_500) is the first whole beat.
    const messages = pump(planner, 1_120, 1_600)
    expect(messages[0]).toEqual({ status: START, atMs: expect.closeTo(1_500, 6) })
    expect(messages[1]).toEqual({ status: CLOCK, atMs: expect.closeTo(1_500, 6) })
    expect(messages.filter((m) => m.status === START)).toHaveLength(1)
  })

  it('does not queue a Start further ahead than the horizon', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 1_000 }))
    expect(planner.take(1_120)).toEqual([])
    expect(planner.take(1_500 - CLOCK_OUT_HORIZON_MS + 1)).not.toEqual([])
  })

  it('queues 24 evenly spaced pulses a beat, never past the horizon, none twice or missed', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    const queued: ClockOutMessage[] = []
    for (let now = 0; now <= 4_000; now += 7) {
      const batch = planner.take(now)
      for (const m of batch) expect(m.atMs).toBeLessThanOrEqual(now + CLOCK_OUT_HORIZON_MS)
      queued.push(...batch)
    }
    const ticks = pulses(queued)
    // Start at beat 0 (t = 0), then pulses to the horizon past 4 000 ms.
    for (let i = 0; i < ticks.length; i += 1) {
      expect(ticks[i]?.atMs).toBeCloseTo(i * (500 / 24), 6)
    }
    expect(ticks.length).toBeGreaterThanOrEqual(24 * 8)
  })

  it('does not repeat or drop a pulse whatever the pump period is', () => {
    for (const step of [1, 3, 10, 16, 33, 99]) {
      const planner = new ClockOutPlanner()
      planner.setEnabled(true)
      planner.setGrid(grid({ anchorMs: 0 }))
      const ticks = pulses(pump(planner, 0, 3_000, step))
      ticks.forEach((tick, i) => {
        expect(tick.atMs).toBeCloseTo(i * (500 / 24), 6)
      })
    }
  })

  it('keeps pulse phase continuous across a tempo change and follows the new tempo from it', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0, bpm: 120 }))
    const before = pump(planner, 0, 1_000)
    const queuedBefore = pulses(before).length
    // The clock rebases at 1_000 ms, beat 2 (continuous), and goes on at 60 BPM.
    planner.setGrid(grid({ anchorMs: 1_000, anchorBeat: 2, bpm: 60 }))
    const after = pump(planner, 1_010, 3_000)
    const all = [...pulses(before), ...pulses(after)]
    // Pulses already queued stay as they were (120 BPM spacing up to the change)...
    for (let i = 0; i < queuedBefore; i += 1) {
      expect(all[i]?.atMs).toBeCloseTo(i * (500 / 24), 6)
    }
    // ...and the next pulse index carries on: no pulse repeated, none skipped.
    const asBeats = all.map((m, i) => ({ i, beat: i / 24, m }))
    for (const { i, m } of asBeats.slice(queuedBefore)) {
      // Pulse i lies at beat i/24 on the new line: 2 + (i/24 - 2) * 1000 ms.
      expect(m.atMs).toBeCloseTo(1_000 + (i / 24 - 2) * 1_000, 6)
    }
    // Spacing after the change is the 60 BPM one.
    const last = all.slice(-3).map((m) => m.atMs)
    expect((last[2] ?? 0) - (last[1] ?? 0)).toBeCloseTo(1_000 / 24, 6)
  })

  it('never lets a faster tempo put a pulse before one already queued', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0, bpm: 60 }))
    const first = pump(planner, 0, 500)
    const lastQueued = pulses(first).at(-1)?.atMs ?? 0
    expect(lastQueued).toBeGreaterThan(500)
    // 300 BPM from beat 0.5 at 500 ms: the new line would place the next pulse sooner.
    planner.setGrid(grid({ anchorMs: 500, anchorBeat: 0.5, bpm: 300 }))
    const next = planner.take(500)
    const times = [lastQueued, ...pulses(next).map((m) => m.atMs)]
    for (let i = 1; i < times.length; i += 1) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(CLOCK_OUT_MIN_GAP_MS)
    }
  })

  it('sends Stop after the last queued pulse when the clock stops, and no pulse after it', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    const before = pump(planner, 0, 1_000)
    const lastPulse = pulses(before).at(-1)?.atMs ?? 0
    planner.setGrid(grid({ anchorMs: 0, running: false }))
    const stop = planner.take(1_000)
    expect(stop).toHaveLength(1)
    expect(stop[0]?.status).toBe(STOP)
    expect(stop[0]?.atMs).toBeGreaterThan(lastPulse)
    expect(stop[0]?.atMs).toBeLessThanOrEqual(1_000 + CLOCK_OUT_HORIZON_MS + CLOCK_OUT_MIN_GAP_MS)
    expect(pump(planner, 1_010, 3_000)).toEqual([])
    expect(planner.sounding).toBe(false)
  })

  it('sends Stop at once when nothing is queued ahead of now', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    pump(planner, 0, 100)
    // A long pause in the pump: now is well past the last queued pulse.
    planner.setGrid(grid({ running: false }))
    expect(planner.take(500)).toEqual([{ status: STOP, atMs: 500 }])
  })

  it('starts again on a whole beat after a stop and a restart', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    pump(planner, 0, 600)
    planner.setGrid(grid({ running: false }))
    planner.take(600)
    planner.setGrid(grid({ anchorMs: 700, anchorBeat: 0, epoch: 1 }))
    const messages = pump(planner, 710, 1_300)
    const start = messages.find((m) => m.status === START)
    expect(start?.atMs).toBeCloseTo(700 + 500, 6)
  })

  it('sends Stop when the output goes (disabled) and Start again when it returns', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    pump(planner, 0, 600)
    planner.setEnabled(false)
    expect(planner.take(600).map((m) => m.status)).toEqual([STOP])
    expect(planner.take(610)).toEqual([])
    planner.setEnabled(true)
    const back = pump(planner, 700, 1_200)
    expect(back[0]?.status).toBe(START)
    expect(back[0]?.atMs).toBeCloseTo(1_000, 6)
  })

  it('restarts with a new Start when the grid restarts at beat 0 (a new epoch)', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    pump(planner, 0, 600)
    // The first note after silence put beat 0 at 700 ms.
    planner.setGrid(grid({ anchorMs: 700, epoch: 1 }))
    const messages = pump(planner, 610, 1_400)
    const starts = messages.filter((m) => m.status === START)
    expect(starts).toHaveLength(1)
    expect(starts[0]?.atMs).toBeGreaterThanOrEqual(700)
    expect(messages.some((m) => m.status === STOP)).toBe(false)
    // Whole beats from the new beat 0: 700 + n * 500.
    expect(((starts[0]?.atMs ?? 0) - 700) % 500).toBeCloseTo(0, 6)
  })

  it('starts at beat 0 when the grid begins in the future', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 1_050 }))
    const messages = pump(planner, 1_000, 1_100)
    expect(messages[0]).toEqual({ status: START, atMs: expect.closeTo(1_050, 6) })
  })

  it('restarts on a whole beat when the pump stalls past the resync limit', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    pump(planner, 0, 600)
    // The page was throttled for two seconds: the old pulses are far behind.
    const messages = pump(planner, 600 + 2_000, 2_000 + 600 + 600)
    expect(messages.some((m) => m.status === STOP)).toBe(false)
    const start = messages.find((m) => m.status === START)
    expect(start).toBeDefined()
    expect((start?.atMs ?? 0) % 500).toBeCloseTo(0, 6)
    expect(start?.atMs).toBeGreaterThan(2_600 - CLOCK_OUT_RESYNC_MS)
  })

  it('does not stall on a late pump inside the resync limit: it sends the late pulses once', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    const early = pulses(pump(planner, 0, 300))
    const late = pulses(pump(planner, 300 + 120, 1_000))
    const all = [...early, ...late]
    all.forEach((tick, i) => {
      expect(tick.atMs).toBeCloseTo(i * (500 / 24), 6)
    })
  })

  it('goes on after an unchanged grid is set again (a handshake refined the offset)', () => {
    const planner = new ClockOutPlanner()
    planner.setEnabled(true)
    planner.setGrid(grid({ anchorMs: 0 }))
    const a = pump(planner, 0, 500)
    planner.setGrid(grid({ anchorMs: 0 }))
    const b = pump(planner, 510, 1_000)
    const ticks = [...pulses(a), ...pulses(b)]
    ticks.forEach((tick, i) => {
      expect(tick.atMs).toBeCloseTo(i * (500 / 24), 6)
    })
    expect([...a, ...b].filter((m) => m.status === START)).toHaveLength(1)
  })
})
