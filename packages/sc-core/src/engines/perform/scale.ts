/**
 * Scale lock (#48): the stage that snaps notes to a key and scale. One
 * representation underneath every scale (48.1): a 12-bit mask from the root,
 * bit i set = the semitone i above the root is in the scale. Chromatic (every
 * bit) is scale lock off; there is no separate flag. Browser-safe: zod only.
 */
import { z } from 'zod'

/** The named scales of 48.1, in the order a picker lists them. */
export const SCALE_NAMES = [
  'major',
  'naturalMinor',
  'harmonicMinor',
  'melodicMinor',
  'dorian',
  'phrygian',
  'lydian',
  'mixolydian',
  'locrian',
  'majorPentatonic',
  'minorPentatonic',
  'blues',
  'wholeTone',
  'diminished',
  'chromatic',
] as const
export type ScaleName = (typeof SCALE_NAMES)[number]

/** Every semitone: scale lock off. */
export const CHROMATIC_MASK = 0xfff

/** The mask with a bit set for each semitone (0-11) above the root. */
export function maskFromSemitones(semitones: readonly number[]): number {
  let mask = 0
  for (const semitone of semitones) mask |= 1 << semitone
  return mask
}

/** The semitones above the root that `mask` holds, ascending. */
export function scaleSemitones(mask: number): number[] {
  const semitones: number[] = []
  for (let semitone = 0; semitone < 12; semitone++) {
    if (mask & (1 << semitone)) semitones.push(semitone)
  }
  return semitones
}

/** The diminished scale is half-whole (48.1). */
export const SCALE_MASKS: Readonly<Record<ScaleName, number>> = {
  major: maskFromSemitones([0, 2, 4, 5, 7, 9, 11]),
  naturalMinor: maskFromSemitones([0, 2, 3, 5, 7, 8, 10]),
  harmonicMinor: maskFromSemitones([0, 2, 3, 5, 7, 8, 11]),
  melodicMinor: maskFromSemitones([0, 2, 3, 5, 7, 9, 11]),
  dorian: maskFromSemitones([0, 2, 3, 5, 7, 9, 10]),
  phrygian: maskFromSemitones([0, 1, 3, 5, 7, 8, 10]),
  lydian: maskFromSemitones([0, 2, 4, 6, 7, 9, 11]),
  mixolydian: maskFromSemitones([0, 2, 4, 5, 7, 9, 10]),
  locrian: maskFromSemitones([0, 1, 3, 5, 6, 8, 10]),
  majorPentatonic: maskFromSemitones([0, 2, 4, 7, 9]),
  minorPentatonic: maskFromSemitones([0, 3, 5, 7, 10]),
  blues: maskFromSemitones([0, 3, 5, 6, 7, 10]),
  wholeTone: maskFromSemitones([0, 2, 4, 6, 8, 10]),
  diminished: maskFromSemitones([0, 1, 3, 4, 6, 7, 9, 10]),
  chromatic: CHROMATIC_MASK,
}

/** Whether `mask` is chromatic: scale lock off, chords in semitones (48.3). */
export function isChromatic(mask: number): boolean {
  return (mask & CHROMATIC_MASK) === CHROMATIC_MASK
}

/** `note`'s semitone above `root`, 0-11, for any integer note (negative too). */
function semitoneAbove(note: number, root: number): number {
  return (((note - root) % 12) + 12) % 12
}

function inScale(note: number, mask: number, root: number): boolean {
  return (mask & (1 << semitoneAbove(note, root))) !== 0
}

/**
 * The nearest scale note at or below `note` (48.2): out-of-scale notes snap
 * down, scale notes stay. Identity under chromatic. The result can fall below
 * MIDI 0 at the bottom of the range; the pipeline drops such a note. `mask`
 * must hold at least one semitone.
 */
export function snapDown(note: number, mask: number, root: number): number {
  if ((mask & CHROMATIC_MASK) === 0) throw new RangeError('a scale mask needs at least one note')
  let snapped = note
  while (!inScale(snapped, mask, root)) snapped--
  return snapped
}

/**
 * The scale degree of `note`: scale notes counted from the scale's first note
 * at or above `root` in MIDI octave 0 (so C4 in C major is 35 = 5 × 7), or
 * null when `note` is not in the scale. Negative below that.
 */
export function noteDegree(note: number, mask: number, root: number): number | null {
  if (!inScale(note, mask, root)) return null
  const semitones = scaleSemitones(mask)
  const octave = Math.floor((note - root) / 12)
  return octave * semitones.length + semitones.indexOf(semitoneAbove(note, root))
}

/** The note of scale degree `degree` (the inverse of `noteDegree`). */
export function degreeNote(degree: number, mask: number, root: number): number {
  const semitones = scaleSemitones(mask)
  const size = semitones.length
  if (size === 0) throw new RangeError('a scale mask needs at least one note')
  const octave = Math.floor(degree / size)
  const index = degree - octave * size
  return root + octave * 12 + (semitones[index] as number)
}

/**
 * A scale as the preset stores it (#50: `scale{root, mask|name}`): the key, 0-11,
 * and either a named scale or the user scale's mask (twelve toggles, at least
 * one on).
 */
export const scaleSchema = z.union([
  z.object({ root: z.int().min(0).max(11), name: z.enum(SCALE_NAMES) }).strict(),
  z.object({ root: z.int().min(0).max(11), mask: z.int().min(1).max(CHROMATIC_MASK) }).strict(),
])
export type Scale = z.infer<typeof scaleSchema>

/** A stored scale's mask. */
export function scaleMask(scale: Scale): number {
  return 'name' in scale ? SCALE_MASKS[scale.name] : scale.mask
}

/** The chord pads' degrees (#164): Shift + 1 to 8, 8 the octave above 1. */
export const PAD_DEGREE_MIN = 1
export const PAD_DEGREE_MAX = 8

/**
 * The scale a chord pad reads its degrees in (#164): the Scale pill's, with
 * scale lock on or off, but C major when it is chromatic, where a degree
 * means nothing.
 */
export function padScale(scale: Scale): { readonly mask: number; readonly root: number } {
  const mask = scaleMask(scale)
  return isChromatic(mask) ? { mask: SCALE_MASKS.major, root: 0 } : { mask, root: scale.root }
}

/**
 * The note of pad `degree` (1-8) in `scale`: 1 is the root in MIDI octave
 * `octave` (the typing octave: C4 = 60 is octave 4), or the scale's first note
 * above it when a user mask leaves the root out, 2 to 7 climb the scale
 * (past the octave in a scale of fewer than seven notes), and 8 is always the
 * octave above 1 — counted in the scale's own size, so an eight-note scale's
 * eighth degree does not stand in for it.
 */
export function padDegreeNote(
  degree: number,
  octave: number,
  scale: { readonly mask: number; readonly root: number },
): number {
  const { mask, root } = scale
  const size = scaleSemitones(mask).length
  // Degrees count from the root in MIDI's lowest octave (noteDegree), so this is the first scale
  // note at or above the root in `octave`, also in a user mask without the root.
  const first = (octave + 1) * size
  const steps = degree === PAD_DEGREE_MAX ? size : degree - 1
  return degreeNote(first + steps, mask, root)
}
