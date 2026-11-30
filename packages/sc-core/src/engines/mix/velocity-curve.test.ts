import { describe, expect, it } from 'vitest'
import {
  applyVelocityCurve,
  DEFAULT_VELOCITY_CURVE,
  isDefaultVelocityCurve,
  isMidiNoteSource,
  normalizeVelocityCurve,
  VELOCITY_CURVES,
  type VelocityCurveSetting,
} from './velocity-curve.js'

const setting = (curve: VelocityCurveSetting['curve'], fixed = 100): VelocityCurveSetting => ({
  curve,
  fixed,
})

describe('applyVelocityCurve (#168)', () => {
  it('linear passes every velocity through', () => {
    for (let v = 1; v <= 127; v++) expect(applyVelocityCurve(v, setting('linear'))).toBe(v)
  })

  it('soft and hard keep the ends: 127 stays 127, the bottom stays a sounding 1 or more', () => {
    for (const curve of ['soft', 'hard'] as const) {
      expect(applyVelocityCurve(127, setting(curve))).toBe(127)
      expect(applyVelocityCurve(1, setting(curve))).toBeGreaterThanOrEqual(1)
    }
    expect(applyVelocityCurve(1, setting('hard'))).toBe(1)
  })

  it('in the middle, soft plays louder than linear and hard plays quieter', () => {
    const soft = applyVelocityCurve(64, setting('soft'))
    const hard = applyVelocityCurve(64, setting('hard'))
    expect(soft).toBeGreaterThan(64)
    expect(hard).toBeLessThan(64)
    expect(soft).toBe(90)
    expect(hard).toBe(32)
  })

  it('every curve is a whole velocity in 1–127 that never falls as the key is struck harder', () => {
    for (const curve of VELOCITY_CURVES) {
      let last = 0
      for (let v = 1; v <= 127; v++) {
        const out = applyVelocityCurve(v, setting(curve, 77))
        expect(Number.isInteger(out)).toBe(true)
        expect(out).toBeGreaterThanOrEqual(Math.max(1, last))
        expect(out).toBeLessThanOrEqual(127)
        last = out
      }
    }
  })

  it('every curve, at every fixed velocity it can hold, plays what the rack takes from a key it takes', () => {
    // What the rack's noteOn asserts once, on the raw velocity: a whole 1–127 in gives a whole 1–127 out.
    const bad: string[] = []
    for (const curve of VELOCITY_CURVES) {
      for (let fixed = 1; fixed <= 127; fixed++) {
        for (let v = 1; v <= 127; v++) {
          const out = applyVelocityCurve(v, setting(curve, fixed))
          if (!Number.isInteger(out) || out < 1 || out > 127)
            bad.push(`${curve}/${fixed}/${v}→${out}`)
        }
      }
    }
    expect(bad).toEqual([])
  })

  it('fixed plays its own velocity whatever the key sends', () => {
    for (const v of [1, 64, 127]) expect(applyVelocityCurve(v, setting('fixed', 42))).toBe(42)
  })
})

describe('normalizeVelocityCurve (#168)', () => {
  it('nothing, or junk, is the default (linear), which reads as default', () => {
    expect(normalizeVelocityCurve(undefined)).toEqual(DEFAULT_VELOCITY_CURVE)
    expect(normalizeVelocityCurve([])).toEqual(DEFAULT_VELOCITY_CURVE)
    expect(normalizeVelocityCurve('hard')).toEqual(DEFAULT_VELOCITY_CURVE)
    expect(DEFAULT_VELOCITY_CURVE.curve).toBe('linear')
    expect(isDefaultVelocityCurve(DEFAULT_VELOCITY_CURVE)).toBe(true)
  })

  it('each field falls back on its own; the fixed velocity is rounded and clamped into 1–127', () => {
    expect(normalizeVelocityCurve({ curve: 'steep', fixed: 50 })).toEqual(setting('linear', 50))
    expect(normalizeVelocityCurve({ curve: 'fixed', fixed: 'loud' })).toEqual(
      setting('fixed', DEFAULT_VELOCITY_CURVE.fixed),
    )
    expect(normalizeVelocityCurve({ curve: 'fixed', fixed: 0 })).toEqual(setting('fixed', 1))
    expect(normalizeVelocityCurve({ curve: 'fixed', fixed: 300 })).toEqual(setting('fixed', 127))
    expect(normalizeVelocityCurve({ curve: 'soft', fixed: 63.6 })).toEqual(setting('soft', 64))
  })

  it('a kept fixed velocity on another curve is not the default', () => {
    expect(isDefaultVelocityCurve(setting('linear', 50))).toBe(false)
    expect(isDefaultVelocityCurve(setting('soft'))).toBe(false)
  })
})

describe('isMidiNoteSource (#168)', () => {
  it('is a MIDI input’s source, and nothing else', () => {
    expect(isMidiNoteSource('midi')).toBe(true)
    expect(isMidiNoteSource('midi:1')).toBe(true)
    expect(isMidiNoteSource('midi:12')).toBe(true)
    for (const source of ['typing', 'mcp', 'surface', 'mouse', 'arp', 'play:3', 'midikey']) {
      expect(isMidiNoteSource(source)).toBe(false)
    }
  })
})
