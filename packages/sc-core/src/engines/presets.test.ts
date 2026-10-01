import { describe, expect, it } from 'vitest'
import { getEngine } from './catalog.js'
import {
  factoryPreset,
  normalizeParams,
  normalizePresetName,
  sameName,
  sameParams,
} from './presets.js'

/**
 * The browser-safe preset rules the store, the rack and (later) the preset bar
 * share. Expectations are hand-read from the catalog's ranges and defaults.
 */

const subtractive = getEngine('subtractive')

/** The subtractive engine's catalog defaults, read off catalog.ts by hand. */
const SUBTRACTIVE_DEFAULTS = {
  shape: 0,
  pw: 0.5,
  detune: 7,
  sub: 0.3,
  noise: 0,
  cutoff: 2000,
  res: 0.2,
  envAmt: 0.3,
  keyTrack: 0.5,
  attack: 0.01,
  decay: 0.3,
  sustain: 0.7,
  release: 0.4,
  level: 0,
}

describe('normalizeParams', () => {
  it('keeps in-range values and fills every missing param with its default', () => {
    expect(normalizeParams(subtractive, { cutoff: 800, detune: 7.5 })).toEqual({
      ...SUBTRACTIVE_DEFAULTS,
      cutoff: 800,
      detune: 7.5,
    })
  })

  it('drops ids the engine does not have', () => {
    const params = normalizeParams(subtractive, { cutoff: 800, wobble: 3, index: 2 })
    expect(params).not.toHaveProperty('wobble')
    expect(params).not.toHaveProperty('index')
    expect(Object.keys(params).sort()).toEqual(Object.keys(SUBTRACTIVE_DEFAULTS).sort())
  })

  it('clamps out-of-range values into the param range', () => {
    expect(normalizeParams(subtractive, { cutoff: 50_000, res: -1, envAmt: -3 })).toMatchObject({
      cutoff: 18_000,
      res: 0,
      envAmt: -1,
    })
  })

  it('rounds int and choice params to whole steps', () => {
    expect(normalizeParams(getEngine('additive'), { partials: 7.6 }).partials).toBe(8)
    expect(normalizeParams(getEngine('physical'), { model: 1.4 }).model).toBe(1)
    expect(normalizeParams(getEngine('physical'), { model: 9 }).model).toBe(2)
  })

  it('falls back to the default for a value that is not a finite number', () => {
    expect(
      normalizeParams(subtractive, {
        cutoff: '800',
        res: null,
        detune: Number.NaN,
        sub: Number.POSITIVE_INFINITY,
        noise: { value: 1 },
      }),
    ).toEqual(SUBTRACTIVE_DEFAULTS)
  })
})

describe('sameParams', () => {
  it('compares only the engine’s own params', () => {
    const a = { ...SUBTRACTIVE_DEFAULTS, stray: 1 }
    expect(sameParams(subtractive, a, SUBTRACTIVE_DEFAULTS)).toBe(true)
    expect(sameParams(subtractive, { ...SUBTRACTIVE_DEFAULTS, cutoff: 2001 }, a)).toBe(false)
  })

  it('treats a missing param as different', () => {
    const { level: _level, ...missing } = SUBTRACTIVE_DEFAULTS
    expect(sameParams(subtractive, missing, SUBTRACTIVE_DEFAULTS)).toBe(false)
  })
})

describe('normalizePresetName', () => {
  it('trims surrounding whitespace', () => {
    expect(normalizePresetName('  My Pad \t')).toBe('My Pad')
  })

  it('accepts 64 characters and refuses 65', () => {
    expect(normalizePresetName('x'.repeat(64))).toBe('x'.repeat(64))
    expect(() => normalizePresetName('x'.repeat(65))).toThrow(/64/)
  })

  it('refuses an empty or blank name', () => {
    expect(() => normalizePresetName('')).toThrow(/name/)
    expect(() => normalizePresetName('   ')).toThrow(/name/)
  })

  it('refuses control characters and line breaks inside the name', () => {
    for (const bad of [
      'a\nb',
      'a\u0000b',
      'a\u001bb',
      `a${String.fromCharCode(0x2028)}b`,
      `a${String.fromCharCode(0x2029)}b`,
    ]) {
      expect(() => normalizePresetName(bad), JSON.stringify(bad)).toThrow(/character/)
    }
  })
})

describe('sameName', () => {
  it('ignores case, so "warm pad" is the factory "Warm Pad"', () => {
    expect(sameName('warm pad', 'Warm Pad')).toBe(true)
    expect(sameName('Warm Pad', 'Warm Pads')).toBe(false)
  })
})

describe('factoryPreset', () => {
  it('finds an engine’s factory preset by name, ignoring case', () => {
    expect(factoryPreset(subtractive, 'acid bass')?.name).toBe('Acid Bass')
  })

  it('does not find another engine’s factory preset', () => {
    expect(factoryPreset(subtractive, 'Bell')).toBeUndefined()
    expect(factoryPreset(getEngine('fm'), 'Bell')?.name).toBe('Bell')
  })
})
