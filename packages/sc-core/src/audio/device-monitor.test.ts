import { describe, expect, it } from 'vitest'
import { AudioDeviceMonitor, STALL_MISSED_POLLS } from './device-monitor.js'

/** A /status.reply's rates; the rest of ServerStatus is irrelevant here. */
const sample = (sampleRate: number, actualSampleRate = sampleRate) => ({
  sampleRate,
  actualSampleRate,
})

const started = (nominal = 48_000) => {
  const monitor = new AudioDeviceMonitor()
  monitor.start(sample(nominal))
  return monitor
}

describe('AudioDeviceMonitor', () => {
  it('records the boot’s nominal rate and stays quiet while the device runs at it', () => {
    const monitor = started()
    expect(monitor.nominal).toBe(48_000)
    for (let i = 0; i < 10; i++) {
      expect(monitor.status(sample(48_000, 48_000.0021))).toEqual([])
      expect(monitor.tick()).toBeNull()
    }
  })

  it('reports nothing before start', () => {
    const monitor = new AudioDeviceMonitor()
    expect(monitor.nominal).toBeNull()
    expect(monitor.status(sample(24_000, 0))).toEqual([])
    for (let i = 0; i < 5; i++) expect(monitor.tick()).toBeNull()
  })

  it('reports a stall once when the actual rate drops to about zero, and again only after it recovered', () => {
    const monitor = started()
    expect(monitor.status(sample(48_000, 0))).toEqual([
      { kind: 'stalled', nominal: 48_000, actual: 0 },
    ])
    expect(monitor.status(sample(48_000, 0.2))).toEqual([])
    expect(monitor.status(sample(48_000, 47_999.9))).toEqual([])
    expect(monitor.status(sample(48_000, 0))).toEqual([
      { kind: 'stalled', nominal: 48_000, actual: 0 },
    ])
  })

  it(`reports a stall after ${STALL_MISSED_POLLS} polls in a row with no status, once`, () => {
    expect(STALL_MISSED_POLLS).toBe(3)
    const monitor = started()
    expect(monitor.tick()).toBeNull()
    expect(monitor.tick()).toBeNull()
    expect(monitor.tick()).toEqual({ kind: 'stalled', nominal: 48_000, actual: 0 })
    expect(monitor.tick()).toBeNull()
    expect(monitor.tick()).toBeNull()
  })

  it('counts only consecutive missing polls: a status in between starts over', () => {
    const monitor = started()
    monitor.tick()
    monitor.tick()
    expect(monitor.status(sample(48_000))).toEqual([])
    expect(monitor.tick()).toBeNull()
    expect(monitor.tick()).toBeNull()
    expect(monitor.tick()).toEqual({ kind: 'stalled', nominal: 48_000, actual: 0 })
    // Recovered, then gone again: a new stall.
    expect(monitor.status(sample(48_000))).toEqual([])
    monitor.tick()
    monitor.tick()
    expect(monitor.tick()).toEqual({ kind: 'stalled', nominal: 48_000, actual: 0 })
  })

  it('reports a nominal rate that moved off the boot’s once per new rate, and re-arms when it comes back', () => {
    const monitor = started()
    // A Bluetooth headset dropping to call mode.
    expect(monitor.status(sample(24_000))).toEqual([
      { kind: 'rateChanged', nominal: 48_000, actual: 24_000 },
    ])
    expect(monitor.status(sample(24_000))).toEqual([])
    expect(monitor.status(sample(16_000))).toEqual([
      { kind: 'rateChanged', nominal: 48_000, actual: 16_000 },
    ])
    expect(monitor.status(sample(48_000))).toEqual([])
    expect(monitor.status(sample(24_000))).toEqual([
      { kind: 'rateChanged', nominal: 48_000, actual: 24_000 },
    ])
  })

  it('reports a rate change and a stall in the same status', () => {
    const monitor = started()
    expect(monitor.status(sample(24_000, 0))).toEqual([
      { kind: 'rateChanged', nominal: 48_000, actual: 24_000 },
      { kind: 'stalled', nominal: 48_000, actual: 0 },
    ])
  })

  it('starts over on every boot: a new nominal rate, no stall carried over', () => {
    const monitor = started()
    monitor.tick()
    monitor.tick()
    monitor.tick()
    monitor.start(sample(44_100))
    expect(monitor.nominal).toBe(44_100)
    expect(monitor.status(sample(44_100))).toEqual([])
    monitor.tick()
    monitor.tick()
    expect(monitor.tick()).toEqual({ kind: 'stalled', nominal: 44_100, actual: 0 })
  })

  it('stops reporting once stopped', () => {
    const monitor = started()
    monitor.stop()
    expect(monitor.nominal).toBeNull()
    for (let i = 0; i < 5; i++) expect(monitor.tick()).toBeNull()
    expect(monitor.status(sample(24_000, 0))).toEqual([])
  })
})
