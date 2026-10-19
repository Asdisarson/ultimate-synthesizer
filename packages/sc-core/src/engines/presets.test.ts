import { describe, expect, it } from 'vitest'
import { getEngine } from './catalog.js'
import {
  factoryLookalike,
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

describe('normalizePresetName: invisible characters and normal form (#41)', () => {
  /** Invisible format characters, one of each kind the store must never keep. */
  const INVISIBLE = [
    '\u200b', // zero-width space
    '\u200c', // zero-width non-joiner
    '\u200d', // zero-width joiner
    '\u200e', // left-to-right mark
    '\u200f', // right-to-left mark
    '\u202a', // left-to-right embedding
    '\u202e', // right-to-left override
    '\u2060', // word joiner
    '\u2061', // function application
    '\u2064', // invisible plus
    '\u2066', // left-to-right isolate
    '\u2069', // pop directional isolate
    '\u061c', // Arabic letter mark
    '\ufeff', // BOM / zero-width no-break space
    '\u00ad', // soft hyphen
  ]

  it.each(INVISIBLE.map((char) => [char.codePointAt(0)?.toString(16), char]))(
    'strips U+%s inside and around the name',
    (_code, char) => {
      expect(normalizePresetName(`${char}My${char}Pad${char}`)).toBe('MyPad')
      expect(normalizePresetName(`${char} My Pad ${char}`)).toBe('My Pad')
    },
  )

  it('a name of invisible characters alone is blank, and refused', () => {
    expect(() => normalizePresetName(INVISIBLE.join(''))).toThrow(/name/)
  })

  it('stores NFC: a decomposed \u00e9 is the composed one', () => {
    expect(normalizePresetName('Cafe\u0301')).toBe('Caf\u00e9')
  })

  it('counts the length after stripping, so invisible padding cannot push a name past it', () => {
    expect(normalizePresetName(`${'x'.repeat(64)}\u200b\u200b`)).toBe('x'.repeat(64))
  })
})

describe('sameName', () => {
  it('ignores case, so "warm pad" is the factory "Warm Pad"', () => {
    expect(sameName('warm pad', 'Warm Pad')).toBe(true)
    expect(sameName('Warm Pad', 'Warm Pads')).toBe(false)
  })

  it('ignores normal form and invisible characters (#41)', () => {
    expect(sameName('Cafe\u0301', 'caf\u00e9')).toBe(true)
    expect(sameName('Warm\u200bPad', 'warmpad')).toBe(true)
  })
})

describe('factoryLookalike (#41)', () => {
  it('finds the factory preset itself, in any case', () => {
    expect(factoryLookalike(subtractive, 'ACID BASS')?.name).toBe('Acid Bass')
  })

  it.each([
    ['Cyrillic \u0410 and \u0441', '\u0410\u0441id Bass'],
    ['Cyrillic \u0430 in "Bass"', 'Acid B\u0430ss'],
    ['Greek \u0391 and \u0392', '\u0391cid \u0392ass'],
    ['fullwidth letters (NFKC)', '\uff21\uff43\uff49\uff44 Bass'],
    ['a doubled space', 'Acid  Bass'],
    ['a zero-width space', 'Acid\u200b Bass'],
  ])('refuses %s: it reads as "Acid Bass"', (_why, name) => {
    expect(factoryLookalike(subtractive, name)?.name).toBe('Acid Bass')
  })

  it('leaves names that only share letters alone', () => {
    expect(factoryLookalike(subtractive, 'Acid Bassline')).toBeUndefined()
    expect(factoryLookalike(subtractive, '\u00c1cid Bass')).toBeUndefined()
    expect(
      factoryLookalike(subtractive, '\u041a\u0438\u0441\u043b\u043e\u0442\u0430'),
    ).toBeUndefined()
  })

  it('compares with this engine’s factory presets only', () => {
    expect(factoryLookalike(subtractive, '\u0392ell')).toBeUndefined()
    expect(factoryLookalike(getEngine('fm'), '\u0392ell')?.name).toBe('Bell')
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
