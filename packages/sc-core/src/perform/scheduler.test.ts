import { describe, expect, it } from 'vitest'
import { ntpTimetag, ntpToUnixMs } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { nSetMessage, sNewMessage } from '../server/sc-server.js'
import {
  type BundlePort,
  LOOKAHEAD_MS,
  MAX_SCHEDULED_BUNDLES,
  Scheduler,
  wallClockMs,
} from './scheduler.js'

/** Records every bundle; each costs `datagrams` datagrams (as a split would). */
class FakeBundlePort implements BundlePort {
  readonly sent: { timetag: bigint; messages: readonly OscMessage[] }[] = []
  datagrams = 1
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    this.sent.push({ timetag, messages })
    return this.datagrams
  }
}

describe('Scheduler', () => {
  it('looks 50 ms ahead (#46, decision 46.6)', () => {
    expect(LOOKAHEAD_MS).toBe(50)
  })

  it('reads wall-clock time at sub-millisecond resolution: performance.timeOrigin + performance.now()', () => {
    const before = performance.timeOrigin + performance.now()
    const now = wallClockMs()
    const after = performance.timeOrigin + performance.now()
    expect(now).toBeGreaterThanOrEqual(before)
    expect(now).toBeLessThanOrEqual(after)
    expect(Math.abs(now - Date.now())).toBeLessThan(50)
    expect(new Scheduler(new FakeBundlePort()).now()).toBeCloseTo(wallClockMs(), -1)
  })

  it('sends the messages as one bundle with the NTP timetag of the time, in order', () => {
    const port = new FakeBundlePort()
    const scheduler = new Scheduler(port, { now: () => 1_000 })
    const messages = [
      sNewMessage('usyn-fm', 1001, 1, 7, { freq: 440 }),
      nSetMessage(1001, { gate: 0 }),
    ]
    const handle = scheduler.at(1_700_000_000_050.375, messages)
    expect(port.sent).toEqual([{ timetag: ntpTimetag(1_700_000_000_050.375), messages }])
    expect(handle).toEqual({
      timeMs: 1_700_000_000_050.375,
      timetag: ntpTimetag(1_700_000_000_050.375),
      datagrams: 1,
    })
    // Sub-millisecond time survives the timetag (a whole-ms clock costs up to 48 samples).
    expect(ntpToUnixMs(handle.timetag)).toBeCloseTo(1_700_000_000_050.375, 3)
  })

  it('a past time still goes out (scsynth plays it at once) — lateness is not observable over OSC', () => {
    const port = new FakeBundlePort()
    const scheduler = new Scheduler(port, { now: () => 5_000 })
    scheduler.at(4_000, [nSetMessage(1, { gate: 0 })])
    expect(port.sent).toHaveLength(1)
  })

  it('sends nothing for no messages', () => {
    const port = new FakeBundlePort()
    const handle = new Scheduler(port, { now: () => 0 }).at(10, [])
    expect(port.sent).toEqual([])
    expect(handle.datagrams).toBe(0)
  })

  it('refuses a time that is not finite', () => {
    const scheduler = new Scheduler(new FakeBundlePort(), { now: () => 0 })
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => scheduler.at(bad, [nSetMessage(1, { gate: 0 })])).toThrow(/finite/)
    }
  })

  it('counts the datagrams still queued in scsynth and forgets them once their time has passed', () => {
    let now = 0
    const port = new FakeBundlePort()
    const scheduler = new Scheduler(port, { now: () => now })
    port.datagrams = 2
    scheduler.at(100, [nSetMessage(1, { gate: 0 })])
    port.datagrams = 1
    scheduler.at(200, [nSetMessage(2, { gate: 0 })])
    expect(scheduler.inFlight).toBe(3)
    now = 150
    expect(scheduler.inFlight).toBe(1)
    now = 200
    expect(scheduler.inFlight).toBe(0)
  })

  it(`refuses to queue more than ${MAX_SCHEDULED_BUNDLES} datagrams ahead: scsynth's queue holds 2048 and drops the rest silently`, () => {
    expect(MAX_SCHEDULED_BUNDLES).toBeLessThan(2048)
    const port = new FakeBundlePort()
    const scheduler = new Scheduler(port, { now: () => 0 })
    for (let i = 0; i < MAX_SCHEDULED_BUNDLES; i++)
      scheduler.at(1000, [nSetMessage(i, { gate: 0 })])
    expect(() => scheduler.at(1000, [nSetMessage(1, { gate: 0 })])).toThrow(/queued/)
    expect(port.sent).toHaveLength(MAX_SCHEDULED_BUNDLES)
  })
})
