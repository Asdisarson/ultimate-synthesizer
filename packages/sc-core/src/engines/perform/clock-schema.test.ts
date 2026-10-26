import { describe, expect, it } from 'vitest'
import {
  CLOCK_SOURCES,
  clockFollowSchema,
  clockHandshakeSchema,
  clockSettingsPatchSchema,
  DEFAULT_CLOCK_SETTINGS,
  FOLLOW_BPM_MAX,
  FOLLOW_BPM_MIN,
} from './clock-schema.js'

describe('clock settings', () => {
  it('default to the internal clock at 120 BPM', () => {
    expect(DEFAULT_CLOCK_SETTINGS).toEqual({ bpm: 120, source: 'internal' })
    expect(CLOCK_SOURCES).toEqual(['internal', 'midi'])
  })

  it('a patch takes a tempo in 20-300 and a source, each optional', () => {
    expect(clockSettingsPatchSchema.parse({})).toEqual({})
    expect(clockSettingsPatchSchema.parse({ bpm: 87.5 })).toEqual({ bpm: 87.5 })
    expect(clockSettingsPatchSchema.parse({ source: 'midi' })).toEqual({ source: 'midi' })
  })

  it('a patch refuses anything else', () => {
    for (const bad of [
      null,
      'midi',
      { bpm: 19.9 },
      { bpm: 300.1 },
      { bpm: Number.NaN },
      { bpm: '120' },
      { source: 'link' },
      { source: 'midi', extra: 1 },
      { bpm: undefined },
    ]) {
      expect(clockSettingsPatchSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('the follower update the renderer sends', () => {
  const locked = { sync: 'locked', bpm: 120.3, phaseAtMs: 1234.5, running: true }

  it('takes the follower state as it reports it', () => {
    expect(clockFollowSchema.parse(locked)).toEqual(locked)
    const waiting = { sync: 'waiting', bpm: null, phaseAtMs: null, running: false }
    expect(clockFollowSchema.parse(waiting)).toEqual(waiting)
    expect(clockFollowSchema.parse({ ...locked, sync: 'lost' }).sync).toBe('lost')
  })

  it('accepts tempos Logic can send (5-990), wider than the internal range', () => {
    expect(FOLLOW_BPM_MIN).toBe(5)
    expect(FOLLOW_BPM_MAX).toBe(990)
    expect(clockFollowSchema.safeParse({ ...locked, bpm: 5 }).success).toBe(true)
    expect(clockFollowSchema.safeParse({ ...locked, bpm: 990 }).success).toBe(true)
  })

  it('refuses a malformed update', () => {
    for (const bad of [
      undefined,
      [],
      { ...locked, bpm: 4.9 },
      { ...locked, bpm: 991 },
      { ...locked, bpm: Number.POSITIVE_INFINITY },
      { ...locked, phaseAtMs: Number.NaN },
      { ...locked, running: 'yes' },
      { ...locked, sync: 'synced' },
      { ...locked, extra: true },
      { sync: 'locked', bpm: 120, running: true },
      // Locked or lost carries a tempo and a phase.
      { ...locked, bpm: null },
      { ...locked, sync: 'lost', phaseAtMs: null },
    ]) {
      expect(clockFollowSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('the clock-offset handshake', () => {
  it('takes the page’s timeOrigin and its performance.now() at sending', () => {
    const handshake = { timeOrigin: 1_761_400_000_000.25, now: 5321.5 }
    expect(clockHandshakeSchema.parse(handshake)).toEqual(handshake)
  })

  it('refuses anything else', () => {
    for (const bad of [
      null,
      { timeOrigin: 1 },
      { timeOrigin: -1, now: 3 },
      { timeOrigin: 1e12, now: -1 },
      { timeOrigin: Number.NaN, now: 3 },
      { timeOrigin: 1e12, now: 3, extra: 0 },
    ]) {
      expect(clockHandshakeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })
})
