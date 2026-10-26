import { describe, expect, it } from 'vitest'
import {
  CHORD_SHAPES,
  type ChordShape,
  type ChordVoicing,
  chordSchema,
  expandChord,
  SPREAD_MAX,
  USER_SHAPE_MAX,
} from './chord.js'
import { CHROMATIC_MASK, SCALE_MASKS } from './scale.js'

const C_MAJOR = { mask: SCALE_MASKS.major, root: 0 }
const CHROMATIC = { mask: CHROMATIC_MASK, root: 0 }

const voicing = (shape: ChordShape | 'user', extra: Partial<ChordVoicing> = {}): ChordVoicing => ({
  shape,
  spread: 0,
  user: [0],
  ...extra,
})

const C4 = 60
const D4 = 62
const B4 = 71

describe('chord shapes (48.4)', () => {
  it('names the ten shapes of 48.4', () => {
    expect(CHORD_SHAPES).toEqual([
      'none',
      'octave',
      'fifth',
      'triad',
      'seventh',
      'ninth',
      'sus2',
      'sus4',
      'add9',
      'stackedFourths',
    ])
    expect(USER_SHAPE_MAX).toBe(6)
  })

  it.each<[ChordShape, number[]]>([
    ['none', [62]],
    ['octave', [62, 74]],
    ['fifth', [62, 69]],
    ['triad', [62, 65, 69]], // D F A
    ['seventh', [62, 65, 69, 72]], // Dm7
    ['ninth', [62, 65, 69, 72, 76]],
    ['sus2', [62, 64, 69]],
    ['sus4', [62, 67, 69]],
    ['add9', [62, 65, 69, 76]],
    ['stackedFourths', [62, 67, 72]], // D G C
  ])('%s on D in C major reads scale degrees: %j', (shape, notes) => {
    expect(expandChord(D4, voicing(shape), C_MAJOR)).toEqual(notes)
  })

  it.each<[ChordShape, number[]]>([
    ['none', [60]],
    ['octave', [60, 72]],
    ['fifth', [60, 67]],
    ['triad', [60, 64, 67]],
    ['seventh', [60, 64, 67, 70]],
    ['ninth', [60, 64, 67, 70, 74]],
    ['sus2', [60, 62, 67]],
    ['sus4', [60, 65, 67]],
    ['add9', [60, 64, 67, 74]],
    ['stackedFourths', [60, 65, 70]],
  ])('%s under chromatic falls back to semitones: %j', (shape, notes) => {
    expect(expandChord(C4, voicing(shape), CHROMATIC)).toEqual(notes)
  })

  it('a triad on B in C major is diminished (B D F), across the octave', () => {
    expect(expandChord(B4, voicing('triad'), C_MAJOR)).toEqual([71, 74, 77])
  })

  it('degree stacking wraps the octave in a pentatonic scale', () => {
    // A minor pentatonic (A C D E G): a triad on G stacks G, C, E (degrees +2, +4).
    const aMinorPent = { mask: SCALE_MASKS.minorPentatonic, root: 9 }
    expect(expandChord(67, voicing('triad'), aMinorPent)).toEqual([67, 72, 76])
  })

  it('an octave is twelve semitones in every scale, not seven degrees', () => {
    for (const mask of [
      SCALE_MASKS.majorPentatonic,
      SCALE_MASKS.wholeTone,
      SCALE_MASKS.diminished,
      SCALE_MASKS.major,
    ]) {
      expect(expandChord(C4, voicing('octave'), { mask, root: 0 })).toEqual([60, 72])
    }
  })

  it('snaps an out-of-scale note first, so a chord is always built on a scale note', () => {
    expect(expandChord(63, voicing('triad'), C_MAJOR)).toEqual([62, 65, 69])
  })
})

describe('the user shape (48.4)', () => {
  it('reads its offsets in degrees with a scale set', () => {
    expect(expandChord(D4, voicing('user', { user: [0, 2, 4] }), C_MAJOR)).toEqual([62, 65, 69])
  })

  it('reads its offsets in semitones under chromatic', () => {
    expect(expandChord(C4, voicing('user', { user: [0, 3, 7] }), CHROMATIC)).toEqual([60, 63, 67])
  })

  it('covers inversions: offsets may leave out the pressed note and go below it', () => {
    // First inversion of C major: E G C.
    expect(expandChord(C4, voicing('user', { user: [2, 4, 7] }), C_MAJOR)).toEqual([64, 67, 72])
    expect(expandChord(C4, voicing('user', { user: [-3, 0] }), C_MAJOR)).toEqual([55, 60])
  })
})

describe('spread (48.5)', () => {
  it('0 plays the shape as written', () => {
    expect(expandChord(C4, voicing('seventh', { spread: 0 }), C_MAJOR)).toEqual([60, 64, 67, 71])
  })

  it('pushes every other written note up by spread octaves, then sorts lowest first', () => {
    // C E G B → C (E+12) G (B+12)
    expect(expandChord(C4, voicing('seventh', { spread: 1 }), C_MAJOR)).toEqual([60, 67, 76, 83])
    expect(expandChord(C4, voicing('triad', { spread: 2 }), C_MAJOR)).toEqual([60, 67, 88])
    expect(SPREAD_MAX).toBe(3)
  })
})

describe('the chord out of range (48.7)', () => {
  it('drops notes above 127 and below 0, and merges duplicates', () => {
    expect(expandChord(120, voicing('ninth'), CHROMATIC)).toEqual([120, 124, 127])
    expect(expandChord(2, voicing('user', { user: [-5, 0] }), CHROMATIC)).toEqual([2])
    expect(expandChord(C4, voicing('user', { user: [0, 0, 7] }), CHROMATIC)).toEqual([60, 67])
  })
})

describe('chordSchema', () => {
  it('takes a shape (or user), a spread 0-3 and one to six user offsets', () => {
    const chord = { shape: 'triad', spread: 1, user: [0, 2, 4] }
    expect(chordSchema.parse(chord)).toEqual(chord)
    expect(
      chordSchema.parse({ shape: 'user', spread: 0, user: [0, 1, 2, 3, 4, 5] }).user,
    ).toHaveLength(6)
  })

  it('refuses anything else', () => {
    for (const bad of [
      { shape: 'eleventh', spread: 0, user: [0] },
      { shape: 'triad', spread: 4, user: [0] },
      { shape: 'triad', spread: 0.5, user: [0] },
      { shape: 'triad', spread: 0, user: [] },
      { shape: 'triad', spread: 0, user: [0, 1, 2, 3, 4, 5, 6] },
      { shape: 'triad', spread: 0, user: [25] },
      { shape: 'triad', spread: 0, user: [0.5] },
      { shape: 'triad', spread: 0 },
      { shape: 'triad', spread: 0, user: [0], extra: true },
    ]) {
      expect(chordSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })
})
