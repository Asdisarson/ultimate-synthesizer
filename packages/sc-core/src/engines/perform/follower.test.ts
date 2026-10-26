import { describe, expect, it } from 'vitest'
import {
  FIT_WINDOW,
  fitTicks,
  LOSS_FLOOR_MS,
  LOSS_TICKS,
  lossTimeoutMs,
  MIN_LOCK_TICKS,
  MidiClockFollower,
  TICKS_PER_BEAT,
  tickMs,
} from './follower.js'

/** A seeded normal generator (mulberry32 + Box-Muller): the jitter tests are repeatable. */
function gaussian(seed: number): () => number {
  let state = seed >>> 0
  const uniform = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform())
}

/** `count` tick stamps at `bpm` from `startMs`, each moved by N(0, sigmaMs). */
function ticks(bpm: number, count: number, startMs = 1000, sigmaMs = 0, seed = 1): number[] {
  const noise = gaussian(seed)
  return Array.from({ length: count }, (_, i) => startMs + i * tickMs(bpm) + sigmaMs * noise())
}

describe('MIDI clock constants', () => {
  it('24 ticks a beat; a tick at 120 BPM is 20.83 ms', () => {
    expect(TICKS_PER_BEAT).toBe(24)
    expect(tickMs(120)).toBeCloseTo(20.8333, 3)
  })

  it('fits over 24 ticks by default, and locks on fewer', () => {
    expect(FIT_WINDOW).toBe(24)
    expect(MIN_LOCK_TICKS).toBeGreaterThanOrEqual(2)
    expect(MIN_LOCK_TICKS).toBeLessThanOrEqual(FIT_WINDOW)
  })
})

describe('lossTimeoutMs: max(100 ms, 2.5 ticks at the last tempo)', () => {
  it('is the 100 ms floor at usual tempos', () => {
    expect(LOSS_FLOOR_MS).toBe(100)
    expect(LOSS_TICKS).toBe(2.5)
    expect(lossTimeoutMs(120)).toBe(100)
    expect(lossTimeoutMs(300)).toBe(100)
    // 2.5 ticks at 62.5 BPM is exactly 100 ms.
    expect(lossTimeoutMs(62.5)).toBeCloseTo(100, 9)
  })

  it('is 2.5 ticks when that is longer: slow tempos', () => {
    expect(lossTimeoutMs(60)).toBeCloseTo(2.5 * tickMs(60), 9)
    expect(lossTimeoutMs(20)).toBeCloseTo(312.5, 9)
  })
})

describe('fitTicks: a least-squares line of tick time against tick index', () => {
  it('is exact on clean ticks', () => {
    const stamps = ticks(127.3, 24)
    const fit = fitTicks(stamps.map((timeMs, i) => ({ index: 100 + i, timeMs })))
    expect(fit).not.toBeNull()
    expect(fit?.bpm).toBeCloseTo(127.3, 9)
    expect(fit?.timeAt(100)).toBeCloseTo(1000, 6)
    expect(fit?.timeAt(148)).toBeCloseTo(1000 + 48 * tickMs(127.3), 6)
  })

  it('needs two ticks at different times', () => {
    expect(fitTicks([])).toBeNull()
    expect(fitTicks([{ index: 0, timeMs: 5 }])).toBeNull()
    expect(
      fitTicks([
        { index: 0, timeMs: 5 },
        { index: 1, timeMs: 5 },
      ]),
    ).toBeNull()
  })

  it('stays exact far from time 0 (stamps an hour into a session)', () => {
    const stamps = ticks(120, 24, 3_600_000)
    const fit = fitTicks(stamps.map((timeMs, i) => ({ index: 172_800 + i, timeMs })))
    expect(fit?.bpm).toBeCloseTo(120, 6)
  })

  /**
   * σ 8 ms of stamp jitter (#45's figure) on 24 ticks at 120 BPM: one fit's
   * slope has σ = 8 / √(24·(24²−1)/12) ≈ 0.236 ms a tick, which is ≈ 1.36 BPM.
   * So the default window is unbiased — its fits average out within 0.5 BPM —
   * while a single fit swings by about ±1.4 BPM (σ). #59 tunes the window.
   */
  it('converges on σ 8 ms jittered ticks: unbiased within 0.5 BPM, each fit within 5σ', () => {
    for (const [bpm, seed] of [
      [120, 1],
      [90, 2],
      [174, 3],
      [60, 4],
    ] as const) {
      const stamps = ticks(bpm, 24 * 60, 1000, 8, seed)
      const sigmaBpm = (8 / Math.sqrt((24 * (24 * 24 - 1)) / 12) / tickMs(bpm)) * bpm
      const estimates: number[] = []
      for (let end = FIT_WINDOW; end <= stamps.length; end += 1) {
        const window = stamps.slice(end - FIT_WINDOW, end)
        const fit = fitTicks(window.map((timeMs, i) => ({ index: end - FIT_WINDOW + i, timeMs })))
        estimates.push(fit?.bpm as number)
      }
      const mean = estimates.reduce((sum, value) => sum + value, 0) / estimates.length
      expect(Math.abs(mean - bpm)).toBeLessThan(0.5)
      for (const estimate of estimates) expect(Math.abs(estimate - bpm)).toBeLessThan(5 * sigmaBpm)
    }
  })
})

describe('MidiClockFollower', () => {
  const feed = (follower: MidiClockFollower, stamps: readonly number[]) => {
    for (const stamp of stamps) follower.tick(stamp)
  }

  it('waits until it has MIN_LOCK_TICKS ticks, then locks at their tempo', () => {
    const follower = new MidiClockFollower()
    expect(follower.state()).toEqual({
      sync: 'waiting',
      bpm: null,
      phaseAtMs: null,
      running: false,
    })
    const stamps = ticks(120, MIN_LOCK_TICKS)
    feed(follower, stamps.slice(0, -1))
    expect(follower.state().sync).toBe('waiting')
    follower.tick(stamps.at(-1) as number)
    const state = follower.state()
    expect(state.sync).toBe('locked')
    expect(state.bpm).toBeCloseTo(120, 9)
    // No Start seen: it joined a running clock, and its first tick is beat 0.
    expect(state.running).toBe(true)
    expect(state.phaseAtMs).toBeCloseTo(1000, 6)
  })

  it('fits over the last FIT_WINDOW ticks only: it follows a tempo change', () => {
    const follower = new MidiClockFollower()
    const slow = ticks(100, 48)
    feed(follower, slow)
    const last = slow.at(-1) as number
    const fast = Array.from({ length: FIT_WINDOW }, (_, i) => last + (i + 1) * tickMs(140))
    feed(follower, fast)
    expect(follower.state().bpm).toBeCloseTo(140, 9)
  })

  it('keeps beat 0 where it was across a tempo change (the phase is the same line)', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 48)
    feed(follower, stamps)
    const { phaseAtMs, bpm } = follower.state()
    // Beat 2 (tick 48) predicted from the reported line lands on the next tick.
    const beat2 = (phaseAtMs as number) + 2 * (60_000 / (bpm as number))
    expect(beat2).toBeCloseTo(1000 + 48 * tickMs(120), 6)
  })

  it('Start sets beat 0 on the next tick, and runs', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 30)
    feed(follower, stamps.slice(0, 20))
    follower.stop(stamps[19] as number)
    expect(follower.state().running).toBe(false)
    follower.start((stamps[19] as number) + 5)
    feed(follower, stamps.slice(20))
    expect(follower.state().running).toBe(true)
    expect(follower.state().phaseAtMs).toBeCloseTo(stamps[20] as number, 6)
  })

  it('Continue does the same (no song position: beat 0 on the next tick)', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 30)
    feed(follower, stamps.slice(0, 20))
    follower.stop(stamps[19] as number)
    follower.resume((stamps[19] as number) + 5)
    feed(follower, stamps.slice(20))
    expect(follower.state()).toMatchObject({ running: true, sync: 'locked' })
    expect(follower.state().phaseAtMs).toBeCloseTo(stamps[20] as number, 6)
  })

  it('Stop stops it running but keeps the lock while ticks flow', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 40)
    feed(follower, stamps.slice(0, 20))
    follower.stop(stamps[19] as number)
    feed(follower, stamps.slice(20))
    expect(follower.state()).toMatchObject({ running: false, sync: 'locked' })
  })

  it('a Start before any lock runs from its first tick, and locks after enough', () => {
    const follower = new MidiClockFollower()
    follower.start(990)
    expect(follower.state()).toMatchObject({ sync: 'waiting', running: false })
    feed(follower, ticks(120, MIN_LOCK_TICKS))
    expect(follower.state()).toMatchObject({ sync: 'locked', running: true })
    expect(follower.state().phaseAtMs).toBeCloseTo(1000, 6)
  })

  it('Start runs only from the next tick, and that state already carries the new beat 0', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 40)
    feed(follower, stamps.slice(0, 24))
    follower.stop(stamps[23] as number)
    const epoch = follower.zeroEpoch
    follower.start((stamps[23] as number) + 5)
    // Not running on the old grid in between: nothing to step on until the tick.
    expect(follower.state().running).toBe(false)
    follower.tick(stamps[24] as number)
    expect(follower.state().running).toBe(true)
    expect(follower.state().phaseAtMs).toBeCloseTo(stamps[24] as number, 6)
    expect(follower.zeroEpoch).toBe(epoch + 1)
  })

  it('a Stop between a Start and its tick wins: it stays stopped', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 30)
    feed(follower, stamps.slice(0, 24))
    follower.stop(stamps[23] as number)
    follower.start((stamps[23] as number) + 2)
    follower.stop((stamps[23] as number) + 4)
    follower.tick(stamps[24] as number)
    expect(follower.state().running).toBe(false)
  })

  it('a Start while running moves beat 0 on the next tick (a new zero epoch)', () => {
    const follower = new MidiClockFollower()
    const stamps = ticks(120, 40)
    feed(follower, stamps.slice(0, 30))
    const epoch = follower.zeroEpoch
    follower.start((stamps[29] as number) + 3)
    expect(follower.zeroEpoch).toBe(epoch)
    follower.tick(stamps[30] as number)
    expect(follower.zeroEpoch).toBe(epoch + 1)
    expect(follower.state()).toMatchObject({ running: true })
    expect(follower.state().phaseAtMs).toBeCloseTo(stamps[30] as number, 6)
  })

  describe('loss of clock', () => {
    it('declares the clock lost after max(100 ms, 2.5 ticks) with no tick, holding tempo and running', () => {
      const follower = new MidiClockFollower()
      const stamps = ticks(120, 24)
      feed(follower, stamps)
      const last = stamps.at(-1) as number
      expect(follower.lossDeadline()).toBeCloseTo(last + 100, 9)
      expect(follower.expire(last + 99.9)).toBe(false)
      expect(follower.state().sync).toBe('locked')
      expect(follower.expire(last + 100)).toBe(true)
      expect(follower.state()).toMatchObject({ sync: 'lost', running: true })
      expect(follower.state().bpm).toBeCloseTo(120, 9)
      // Once lost, nothing more to expire.
      expect(follower.lossDeadline()).toBeNull()
      expect(follower.expire(last + 10_000)).toBe(false)
    })

    it('waits 2.5 ticks at a slow tempo', () => {
      const follower = new MidiClockFollower()
      const stamps = ticks(30, 24)
      feed(follower, stamps)
      const last = stamps.at(-1) as number
      expect(follower.expire(last + 2.4 * tickMs(30))).toBe(false)
      expect(follower.expire(last + 2.5 * tickMs(30))).toBe(true)
    })

    it('Stop then silence is a pause, not a loss (46.2: loss is tick loss without FC)', () => {
      const follower = new MidiClockFollower()
      const stamps = ticks(120, 24)
      feed(follower, stamps)
      follower.stop(stamps.at(-1) as number)
      expect(follower.lossDeadline()).toBeNull()
      expect(follower.expire((stamps.at(-1) as number) + 10_000)).toBe(false)
      expect(follower.state()).toMatchObject({ sync: 'locked', running: false })
      expect(follower.state().bpm).toBeCloseTo(120, 9)
    })

    it('Stop, a long silence, then Start: runs at once at the held tempo, beat 0 on the first tick', () => {
      const follower = new MidiClockFollower()
      const stamps = ticks(120, 24)
      feed(follower, stamps)
      follower.stop(stamps.at(-1) as number)
      const resumeAt = (stamps.at(-1) as number) + 5_007
      follower.start(resumeAt - 3)
      const after = ticks(120, MIN_LOCK_TICKS, resumeAt)
      follower.tick(after[0] as number)
      expect(follower.state()).toMatchObject({ sync: 'locked', running: true })
      expect(follower.state().bpm).toBeCloseTo(120, 9)
      expect(follower.state().phaseAtMs).toBeCloseTo(resumeAt, 6)
      // The old ticks, 5 s back, are out of the fit: once enough new ones are in, it fits them alone.
      feed(follower, after.slice(1))
      expect(follower.state().phaseAtMs).toBeCloseTo(resumeAt, 6)
      expect(follower.lossDeadline()).toBeCloseTo((after.at(-1) as number) + 100, 6)
    })

    it('Stop, silence, and Start at another tempo: the held tempo until it re-fits', () => {
      const follower = new MidiClockFollower()
      const stamps = ticks(120, 24)
      feed(follower, stamps)
      follower.stop(stamps.at(-1) as number)
      const resumeAt = (stamps.at(-1) as number) + 2_000
      follower.start(resumeAt - 1)
      const after = ticks(150, MIN_LOCK_TICKS, resumeAt)
      feed(follower, after.slice(0, -1))
      expect(follower.state().bpm).toBeCloseTo(120, 9)
      follower.tick(after.at(-1) as number)
      expect(follower.state().bpm).toBeCloseTo(150, 9)
      expect(follower.state().phaseAtMs).toBeCloseTo(resumeAt, 6)
    })

    it('has no deadline before it locks', () => {
      const follower = new MidiClockFollower()
      feed(follower, ticks(120, 3))
      expect(follower.lossDeadline()).toBeNull()
    })

    it('re-locks when ticks come back, on the grid it held', () => {
      const follower = new MidiClockFollower()
      const stamps = ticks(120, 24)
      feed(follower, stamps)
      const phase = follower.state().phaseAtMs as number
      const last = stamps.at(-1) as number
      follower.expire(last + 200)
      // Ticks resume 20 ticks later on the same grid.
      const back = Array.from({ length: MIN_LOCK_TICKS }, (_, i) => last + (20 + i) * tickMs(120))
      feed(follower, back.slice(0, -1))
      expect(follower.state().sync).toBe('lost')
      follower.tick(back.at(-1) as number)
      expect(follower.state().sync).toBe('locked')
      expect(follower.state().phaseAtMs).toBeCloseTo(phase, 6)
    })

    it('a gap seen at the next tick (no expire call in between) is a loss too: no fit across it', () => {
      const follower = new MidiClockFollower()
      const before = ticks(120, 24)
      feed(follower, before)
      // 1 s of silence, then a stream at another tempo: the old ticks must not bend the fit.
      const after = ticks(150, MIN_LOCK_TICKS, (before.at(-1) as number) + 1000)
      feed(follower, after.slice(0, -1))
      expect(follower.state().sync).toBe('lost')
      follower.tick(after.at(-1) as number)
      expect(follower.state().sync).toBe('locked')
      expect(follower.state().bpm).toBeCloseTo(150, 9)
    })
  })
})
