/**
 * The note pipeline's first stages for a live note (#48, map D4): transpose →
 * scale lock → chord. #52's slice of the performance state: one
 * `ScaleChordSettings` per engine, which the store ticket (#57) persists in
 * the preset's `performance` block, and one global transpose, which it keeps
 * in `state.json` (48.6, D5). Phrases (`playNotes`) never pass through here
 * (D3). Browser-safe: zod only.
 */
import { z } from 'zod'
import { type ChordVoicing, chordSchema, expandChord } from './chord.js'
import { padDegreeNote, padScale, type Scale, scaleMask, scaleSchema, snapDown } from './scale.js'

/** Transpose reaches two octaves either way (48.6). */
export const TRANSPOSE_MAX = 24

/** Global transpose in whole semitones, ±24; live notes only. */
export const transposeSchema = z.int().min(-TRANSPOSE_MAX).max(TRANSPOSE_MAX)

export interface ScaleChordSettings {
  readonly scale: Scale
  /** The scale-stepped wheel (#170, wheel-steps.ts): only while scale lock is on. */
  readonly stepWheel: boolean
  readonly chord: ChordVoicing
}

/** Scale lock off (chromatic: 48.1) and no chord. */
export const DEFAULT_SCALE_CHORD_SETTINGS: ScaleChordSettings = {
  scale: { root: 0, name: 'chromatic' },
  stepWheel: false,
  chord: { shape: 'none', spread: 0, user: [0] },
}

/**
 * A change to the settings: a scale is replaced whole (a name and a mask are
 * alternatives), a chord field by field; omit a field to keep it (one sent as
 * `undefined` is refused).
 */
export const scaleChordSettingsPatchSchema = z
  .object({
    scale: scaleSchema.exactOptional(),
    stepWheel: z.boolean().exactOptional(),
    chord: z
      .object({
        shape: chordSchema.shape.shape.exactOptional(),
        spread: chordSchema.shape.spread.exactOptional(),
        user: chordSchema.shape.user.exactOptional(),
      })
      .strict()
      .exactOptional(),
  })
  .strict()
export type ScaleChordSettingsPatch = z.infer<typeof scaleChordSettingsPatchSchema>

/** `settings` with `patch` applied (already validated by the schema). */
export function applyScaleChordPatch(
  settings: ScaleChordSettings,
  patch: ScaleChordSettingsPatch,
): ScaleChordSettings {
  return {
    scale: patch.scale ?? settings.scale,
    stepWheel: patch.stepWheel ?? settings.stepWheel,
    chord: { ...settings.chord, ...patch.chord },
  }
}

export interface LiveNoteOptions {
  /** False skips chord mode: mono and legato play the pressed note alone (49.6). Default true. */
  readonly chord?: boolean
}

/**
 * The notes a pressed key sounds, lowest first: `note` + `transpose`, snapped
 * down into the scale, then expanded into the chord. Notes outside MIDI 0-127
 * are dropped, so a key at the edge of the range can sound nothing.
 */
export function liveNotes(
  note: number,
  transpose: number,
  settings: ScaleChordSettings,
  opts: LiveNoteOptions = {},
): number[] {
  const transposed = note + transpose
  if (transposed < 0 || transposed > 127) return []
  const scale = { mask: scaleMask(settings.scale), root: settings.scale.root }
  if (opts.chord === false) {
    const snapped = snapDown(transposed, scale.mask, scale.root)
    return snapped >= 0 ? [snapped] : []
  }
  if (snapDown(transposed, scale.mask, scale.root) < 0) return []
  return expandChord(transposed, settings.chord, scale)
}

/**
 * The notes chord pad `degree` (1-8, #164) sounds, lowest first: the Chord
 * pill's voicing built once on that degree of the pad scale (`padScale`), its
 * root in `octave`, then moved by `transpose` semitones. The voicing is
 * already in the scale, so scale lock never moves it, and it is never
 * expanded again (no chord of chords); a transpose that is not a whole number
 * of octaves therefore takes it out of the key, where a played key is snapped
 * back in. Notes outside MIDI 0-127 (after the transpose) are dropped;
 * `chord: false` (mono, legato) keeps the lowest alone, as a played key does.
 */
export function padNotes(
  degree: number,
  octave: number,
  transpose: number,
  settings: Pick<ScaleChordSettings, 'scale' | 'chord'>,
  opts: LiveNoteOptions = {},
): number[] {
  const scale = padScale(settings.scale)
  // Voiced in the scale moved by `transpose`: the same intervals, and expandChord's MIDI range
  // check sees the final pitches, so a tone the transpose brings back into range still sounds.
  const moved = { mask: scale.mask, root: (((scale.root + transpose) % 12) + 12) % 12 }
  const notes = expandChord(padDegreeNote(degree, octave, scale) + transpose, settings.chord, moved)
  return opts.chord === false ? notes.slice(0, 1) : notes
}
