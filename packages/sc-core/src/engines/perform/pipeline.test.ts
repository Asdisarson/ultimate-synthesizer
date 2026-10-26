import { describe, expect, it } from 'vitest'
import {
  applyScaleChordPatch,
  DEFAULT_SCALE_CHORD_SETTINGS,
  liveNotes,
  type ScaleChordSettings,
  scaleChordSettingsPatchSchema,
  TRANSPOSE_MAX,
  transposeSchema,
} from './pipeline.js'

const C_MAJOR_TRIAD: ScaleChordSettings = {
  scale: { root: 0, name: 'major' },
  chord: { shape: 'triad', spread: 0, user: [0] },
}

describe('scale + chord settings', () => {
  it('default to scale lock off (chromatic on C) and no chord', () => {
    expect(DEFAULT_SCALE_CHORD_SETTINGS).toEqual({
      scale: { root: 0, name: 'chromatic' },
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
      chord: { shape: 'triad', spread: 2, user: [0] },
    })
    expect(applyScaleChordPatch(C_MAJOR_TRIAD, {})).toEqual(C_MAJOR_TRIAD)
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
