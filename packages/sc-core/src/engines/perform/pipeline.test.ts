import { describe, expect, it } from 'vitest'
import {
  applyScaleChordPatch,
  DEFAULT_SCALE_CHORD_SETTINGS,
  liveNotes,
  padNotes,
  type ScaleChordSettings,
  scaleChordSettingsPatchSchema,
  TRANSPOSE_MAX,
  transposeSchema,
} from './pipeline.js'

const C_MAJOR_TRIAD: ScaleChordSettings = {
  scale: { root: 0, name: 'major' },
  stepWheel: false,
  chord: { shape: 'triad', spread: 0, user: [0] },
}

describe('scale + chord settings', () => {
  it('default to scale lock off (chromatic on C) and no chord', () => {
    expect(DEFAULT_SCALE_CHORD_SETTINGS).toEqual({
      scale: { root: 0, name: 'chromatic' },
      stepWheel: false,
      chord: { shape: 'none', spread: 0, user: [0] },
    })
  })

  it('a patch takes a whole scale and any part of the chord, each optional', () => {
    expect(scaleChordSettingsPatchSchema.parse({})).toEqual({})
    expect(scaleChordSettingsPatchSchema.parse({ scale: { root: 2, mask: 5 } })).toEqual({
      scale: { root: 2, mask: 5 },
    })
    expect(scaleChordSettingsPatchSchema.parse({ chord: { spread: 1 } })).toEqual({
      chord: { spread: 1 },
    })
  })

  it('a patch refuses anything else', () => {
    for (const bad of [
      { scale: { root: 2 } },
      { chord: { shape: 'eleventh' } },
      { chord: { spread: undefined } },
      { chord: { user: [] } },
      { transpose: 3 },
    ]) {
      expect(scaleChordSettingsPatchSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })

  it('applying a patch replaces the scale whole and merges the chord', () => {
    const after = applyScaleChordPatch(C_MAJOR_TRIAD, {
      scale: { root: 9, mask: 5 },
      chord: { spread: 2 },
    })
    expect(after).toEqual({
      scale: { root: 9, mask: 5 },
      stepWheel: false,
      chord: { shape: 'triad', spread: 2, user: [0] },
    })
    expect(applyScaleChordPatch(C_MAJOR_TRIAD, {})).toEqual(C_MAJOR_TRIAD)
    // The stepped wheel switch (#170) rides with the scale but patches on its own.
    expect(applyScaleChordPatch(C_MAJOR_TRIAD, { stepWheel: true })).toEqual({
      ...C_MAJOR_TRIAD,
      stepWheel: true,
    })
  })

  it('transpose is a whole number of semitones within ±24 (48.6)', () => {
    expect(TRANSPOSE_MAX).toBe(24)
    for (const ok of [-24, 0, 7, 24]) expect(transposeSchema.parse(ok)).toBe(ok)
    for (const bad of [-25, 25, 0.5, Number.NaN]) {
      expect(transposeSchema.safeParse(bad).success).toBe(false)
    }
  })
})

describe('liveNotes: transpose → scale lock → chord (D4, 48.6)', () => {
  it('plays a key as pressed with the defaults', () => {
    expect(liveNotes(61, 0, DEFAULT_SCALE_CHORD_SETTINGS)).toEqual([61])
  })

  it('a one-finger triad in C major on D is D F A', () => {
    expect(liveNotes(62, 0, C_MAJOR_TRIAD)).toEqual([62, 65, 69])
  })

  it('transposes first, then snaps, then expands', () => {
    // 60 + 1 = C#, snapped down to C, a C major triad.
    expect(liveNotes(60, 1, C_MAJOR_TRIAD)).toEqual([60, 64, 67])
    // 60 + 2 = D: D F A.
    expect(liveNotes(60, 2, C_MAJOR_TRIAD)).toEqual([62, 65, 69])
  })

  it('without the chord stage plays the processed pressed note alone (mono/legato, 49.6)', () => {
    expect(liveNotes(63, 0, C_MAJOR_TRIAD, { chord: false })).toEqual([62])
    expect(liveNotes(60, 2, C_MAJOR_TRIAD, { chord: false })).toEqual([62])
  })

  it('a key transposed or snapped out of MIDI 0-127 sounds nothing', () => {
    expect(liveNotes(120, 24, DEFAULT_SCALE_CHORD_SETTINGS)).toEqual([])
    expect(liveNotes(3, -5, DEFAULT_SCALE_CHORD_SETTINGS)).toEqual([])
    const dMajor: ScaleChordSettings = {
      ...DEFAULT_SCALE_CHORD_SETTINGS,
      scale: { root: 2, name: 'major' },
    }
    expect(liveNotes(0, 0, dMajor)).toEqual([])
    expect(liveNotes(0, 0, dMajor, { chord: false })).toEqual([])
  })

  it('a user scale mask snaps like a named one', () => {
    const fifths: ScaleChordSettings = {
      ...DEFAULT_SCALE_CHORD_SETTINGS,
      scale: { root: 0, mask: 0b10000001 },
    }
    expect(liveNotes(66, 0, fifths)).toEqual([60])
    expect(liveNotes(71, 0, fifths)).toEqual([67])
  })
})

// C major's mask without C (bit 0).
const SCALE_MASKS_MAJOR_NO_ROOT = 0b1010_1011_0100

describe('padNotes: a chord pad (#164)', () => {
  const settings = (
    scale: ScaleChordSettings['scale'],
    chord: Partial<ScaleChordSettings['chord']> = {},
  ) => ({
    scale,
    chord: { shape: 'triad' as const, spread: 0, user: [0], ...chord },
  })

  it('plays the Chord pill’s voicing on each degree of C major, in key', () => {
    const cMajor = settings({ root: 0, name: 'major' })
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((degree) => padNotes(degree, 4, 0, cMajor))).toEqual([
      [60, 64, 67],
      [62, 65, 69],
      [64, 67, 71],
      [65, 69, 72],
      [67, 71, 74],
      [69, 72, 76],
      [71, 74, 77],
      [72, 76, 79],
    ])
  })

  it('reads the degrees in D dorian and A natural minor', () => {
    const dDorian = settings({ root: 2, name: 'dorian' })
    expect(padNotes(1, 4, 0, dDorian)).toEqual([62, 65, 69])
    expect(padNotes(4, 4, 0, dDorian)).toEqual([67, 71, 74])
    const aMinor = settings({ root: 9, name: 'naturalMinor' }, { shape: 'seventh' })
    expect(padNotes(1, 3, 0, aMinor)).toEqual([57, 60, 64, 67])
    expect(padNotes(5, 3, 0, aMinor)).toEqual([64, 67, 71, 74])
  })

  it('in a user mask, its own degrees', () => {
    // E G B on E: a triad of every other note.
    const user = settings({ root: 4, mask: 0b1000_1001 })
    expect(padNotes(1, 4, 0, user)).toEqual([64, 71, 79])
    expect(padNotes(2, 4, 0, user)).toEqual([67, 76, 83])
  })

  it('with scale lock off (chromatic) the pads are C major’s', () => {
    const chromatic = settings({ root: 5, name: 'chromatic' })
    expect(padNotes(2, 4, 0, chromatic)).toEqual([62, 65, 69])
  })

  it('is one voicing, never a chord of chords; spread and the user shape apply', () => {
    const cMajor = { root: 0, name: 'major' } as const
    expect(padNotes(1, 4, 0, settings(cMajor, { spread: 1 }))).toEqual([60, 67, 76])
    expect(padNotes(5, 4, 0, settings(cMajor, { shape: 'user', user: [0, 4] }))).toEqual([67, 74])
    // No shape: the degree's note alone.
    expect(padNotes(3, 4, 0, settings(cMajor, { shape: 'none' }))).toEqual([64])
  })

  it('transpose moves the whole voicing by semitones, never snapped back into the scale', () => {
    const cMajor = settings({ root: 0, name: 'major' })
    expect(padNotes(1, 4, 1, cMajor)).toEqual([61, 65, 68])
    expect(padNotes(2, 4, -2, cMajor)).toEqual([60, 63, 67])
  })

  it('drops notes outside MIDI 0-127; chord false (mono, legato) keeps the lowest alone', () => {
    const cMajor = settings({ root: 0, name: 'major' })
    expect(padNotes(8, 8, 24, cMajor)).toEqual([])
    expect(padNotes(1, 8, 12, cMajor)).toEqual([120, 124, 127])
    expect(padNotes(4, 4, 0, cMajor, { chord: false })).toEqual([65])
  })

  it('keeps a tone a negative transpose brings back into MIDI 0-127', () => {
    // B major pad 8 at octave 8 voices B9 up; down an octave it is B8 D♯9 F♯9.
    expect(padNotes(8, 8, -12, settings({ root: 11, name: 'major' }))).toEqual([119, 123, 126])
    const spread = settings({ root: 0, name: 'major' }, { spread: 3 })
    expect(padNotes(5, 7, -24, spread)).toEqual([79, 86, 119])
  })

  it('a user mask without the root plays its pads in the typing octave', () => {
    const noRoot = settings({ root: 0, mask: SCALE_MASKS_MAJOR_NO_ROOT })
    expect(padNotes(1, 4, 0, noRoot)).toEqual([62, 65, 69])
  })
})
