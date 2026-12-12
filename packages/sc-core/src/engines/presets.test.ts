import { describe, expect, it } from 'vitest'
import { getEngine } from './catalog.js'
import {
  factoryLookalike,
  factoryPreset,
  looksAlike,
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
  unison: 2,
  spread: 0,
  sub: 0.3,
  noise: 0,
  sync: 0,
  syncRatio: 2,
  syncEnv: 0.5,
  cutoff: 2000,
  res: 0.2,
  envAmt: 0.3,
  keyTrack: 0.5,
  attack: 0.01,
  decay: 0.3,
  sustain: 0.7,
  release: 0.4,
  level: 0,
  slew: 0.03,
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
    '\u{034f}', // combining grapheme joiner (#41 review)
    '\u{fe00}', // variation selector 1
    '\u{fe0f}', // variation selector 16 (emoji presentation)
    '\u{e0001}', // language tag
    '\u{e0067}', // a tag character outside a flag sequence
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

describe('invisible fillers and the text they must not break (#41 review)', () => {
  it.each([
    ['a braille blank (U+2800) between the words', 'Acid\u{2800}Bass'],
    ['a Hangul filler (U+3164) between the words', 'Acid\u{3164}Bass'],
    ['a halfwidth Hangul filler (U+FFA0) between the words', 'Acid\u{ffa0}Bass'],
    ['a braille blank after the name', 'Acid Bass\u{2800}'],
    ['a combining grapheme joiner (U+034F) inside a word', 'Acid Ba\u{034f}ss'],
    ['a variation selector (U+FE0F) after the name', 'Acid Bass\u{fe0f}'],
  ])('%s still reads as the factory "Acid Bass"', (_why, name) => {
    expect(factoryLookalike(subtractive, normalizePresetName(name))?.name).toBe('Acid Bass')
    expect(factoryLookalike(subtractive, name)?.name).toBe('Acid Bass')
  })

  it('a blank filler is stored as a space, and a trailing one is trimmed', () => {
    expect(normalizePresetName('My\u{2800}Pad')).toBe('My Pad')
    expect(normalizePresetName('My\u{3164}Pad\u{2800}')).toBe('My Pad')
    expect(normalizePresetName('\u{115f}\u{1160}My Pad')).toBe('My Pad')
  })

  it('keeps the zero-width joiner of an emoji sequence: a family stays a family', () => {
    const family = '\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467} Pad'
    expect(normalizePresetName(family)).toBe(family)
  })

  it("keeps a flag's tag sequence: Scotland's flag stays Scotland's", () => {
    const scotland = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} Strings'
    expect(normalizePresetName(scotland)).toBe(scotland)
    const england = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} Strings'
    expect(sameName(scotland, england)).toBe(false)
  })

  it('keeps the zero-width non-joiner a Persian word is spelled with', () => {
    const persian = '\u{0645}\u{06cc}\u{200c}\u{062e}\u{0648}\u{0627}\u{0647}\u{0645}'
    expect(normalizePresetName(persian)).toBe(persian)
  })
})

describe('factoryLookalike: Cherokee letters and vertical strokes (#41 review)', () => {
  it.each([
    ['a Cherokee \u{13aa} for A', '\u{13aa}cid Bass', subtractive, 'Acid Bass'],
    [
      'Cherokee \u{13aa}\u{13df}\u{13a0} for A, C, D',
      '\u{13aa}\u{13df}I\u{13a0} BASS',
      subtractive,
      'Acid Bass',
    ],
    ['capital Is for ls', 'DigitaI PIuck', getEngine('wavetable'), 'Digital Pluck'],
    ['capital Is for both ls', 'BeII', getEngine('fm'), 'Bell'],
    ['the digit 1 for l', 'Be11', getEngine('fm'), 'Bell'],
    ['a bar for l', 'Bel|', getEngine('fm'), 'Bell'],
  ])('refuses %s', (_why, name, engine, factory) => {
    expect(factoryLookalike(engine, name)?.name).toBe(factory)
  })

  it('every listed Cherokee capital folds onto its Latin letter', () => {
    const cherokee =
      '\u{13aa}\u{13f4}\u{13df}\u{13a0}\u{13ac}\u{13c0}\u{13bb}\u{13ab}\u{13e6}\u{13de}\u{13b7}\u{13e2}\u{13da}\u{13a2}\u{13d9}\u{13b3}\u{13c3}'
    expect(looksAlike(cherokee, 'ABCDEGHJKLMPSTVWZ')).toBe(true)
  })
})
