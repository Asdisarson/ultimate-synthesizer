/**
 * Chord mode (#48): the stage that expands one note into a voicing. With a
 * scale set, shapes are read in scale degrees (a triad on D in C major is
 * D F A, on B it is diminished); under chromatic they fall back to fixed
 * semitone intervals (48.3). Ten named shapes plus one user shape of up to six
 * offsets (48.4), one spread control (48.5), notes lowest first (48.7).
 * Browser-safe: zod only.
 */
import { z } from 'zod'
import { degreeNote, isChromatic, noteDegree, snapDown } from './scale.js'

export const CHORD_SHAPES = [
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
] as const
export type ChordShape = (typeof CHORD_SHAPES)[number]

/** The most offsets a user shape holds: a chord stays under granular's cap of 8 with room for a second key. */
export const USER_SHAPE_MAX = 6
/** The widest user offset, in degrees or semitones either way. */
export const USER_OFFSET_MAX = 24
/** The highest spread: every other note up this many octaves. */
export const SPREAD_MAX = 3

/**
 * One chord tone above the pressed note: `degrees` (+ `octaves` × 12
 * semitones) with a scale set, `semitones` under chromatic. Octaves are kept
 * apart from degrees so an octave is twelve semitones in every scale, not
 * seven degrees (a pentatonic scale has five).
 */
interface ChordTone {
  readonly degrees: number
  readonly octaves: number
  readonly semitones: number
}

const tone = (degrees: number, semitones: number, octaves = 0): ChordTone => ({
  degrees,
  octaves,
  semitones,
})
const ROOT = tone(0, 0)

/**
 * Degree forms are stacked thirds of a seven-note scale (third = +2 degrees);
 * the chromatic fallbacks are the major-key qualities (seventh and ninth
 * dominant, as a synth's chord button usually plays them).
 */
const SHAPE_TONES: Readonly<Record<ChordShape, readonly ChordTone[]>> = {
  none: [ROOT],
  octave: [ROOT, tone(0, 12, 1)],
  fifth: [ROOT, tone(4, 7)],
  triad: [ROOT, tone(2, 4), tone(4, 7)],
  seventh: [ROOT, tone(2, 4), tone(4, 7), tone(6, 10)],
  ninth: [ROOT, tone(2, 4), tone(4, 7), tone(6, 10), tone(8, 14)],
  sus2: [ROOT, tone(1, 2), tone(4, 7)],
  sus4: [ROOT, tone(3, 5), tone(4, 7)],
  add9: [ROOT, tone(2, 4), tone(4, 7), tone(8, 14)],
  stackedFourths: [ROOT, tone(3, 5), tone(6, 10)],
}

/**
 * A chord as the preset stores it (#50: `chord{shape, spread, user}`). `user`
 * is the user shape's offsets from the pressed note — degrees with a scale
 * set, semitones under chromatic — played when `shape` is `user`. The pressed
 * note sounds only if 0 is among them, so the user shape covers inversions.
 */
export const chordSchema = z
  .object({
    shape: z.enum([...CHORD_SHAPES, 'user']),
    spread: z.int().min(0).max(SPREAD_MAX),
    user: z.array(z.int().min(-USER_OFFSET_MAX).max(USER_OFFSET_MAX)).min(1).max(USER_SHAPE_MAX),
  })
  .strict()
export type ChordVoicing = z.infer<typeof chordSchema>

/** The scale the chord reads its degrees in. */
export interface ChordScale {
  readonly mask: number
  readonly root: number
}

/**
 * The notes `note` sounds as `chord` in `scale`: lowest first, each once,
 * inside MIDI 0-127. An out-of-scale note is snapped down first. Spread
 * pushes every other note of the shape as written (the 2nd, 4th, …) up by
 * `spread` octaves.
 */
export function expandChord(note: number, chord: ChordVoicing, scale: ChordScale): number[] {
  const { mask, root } = scale
  const chromatic = isChromatic(mask)
  const base = snapDown(note, mask, root)
  const tones: readonly ChordTone[] =
    chord.shape === 'user'
      ? chord.user.map((offset) => tone(offset, offset))
      : SHAPE_TONES[chord.shape]
  const written = tones.map((t) => {
    if (chromatic) return base + t.semitones
    const degree = noteDegree(base, mask, root) as number
    return degreeNote(degree + t.degrees, mask, root) + 12 * t.octaves
  })
  const spread = written.map((n, i) => (i % 2 === 1 ? n + 12 * chord.spread : n))
  const notes = [...new Set(spread)].filter((n) => n >= 0 && n <= 127)
  return notes.sort((a, b) => a - b)
}
