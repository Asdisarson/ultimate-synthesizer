/**
 * The name of what is held (#217): the chord a set of notes spells, as the
 * keyboard's readout shows it. A recogniser of common shapes, not a theory
 * engine: triads, sixths, sevenths, suspended and power chords, any inversion.
 */
import { noteName } from './param-display.js'

const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const

/** The shapes known, as semitones above the root; the more notes, the earlier it is tried. */
const SHAPES: readonly (readonly [string, readonly number[]])[] = [
  ['major 7', [0, 4, 7, 11]],
  ['7', [0, 4, 7, 10]],
  ['minor 7', [0, 3, 7, 10]],
  ['minor major 7', [0, 3, 7, 11]],
  ['half-diminished', [0, 3, 6, 10]],
  ['diminished 7', [0, 3, 6, 9]],
  ['6', [0, 4, 7, 9]],
  ['minor 6', [0, 3, 7, 9]],
  ['major', [0, 4, 7]],
  ['minor', [0, 3, 7]],
  ['diminished', [0, 3, 6]],
  ['augmented', [0, 4, 8]],
  ['sus2', [0, 2, 7]],
  ['sus4', [0, 5, 7]],
  ['5', [0, 7]],
]

/**
 * `C major`, `A minor 7`, `G 7/B` (an inversion names its bass), `C 5`; null
 * for fewer than two pitch classes or a set that is none of the shapes. Of the
 * roots that fit, the bass note's wins (C6 over A minor 7 when C is lowest).
 */
export function chordName(notes: readonly number[]): string | null {
  if (notes.length < 2) return null
  const classes = new Set(notes.map((note) => ((Math.round(note) % 12) + 12) % 12))
  if (classes.size < 2) return null
  const bass = ((Math.round(Math.min(...notes)) % 12) + 12) % 12
  const roots = [bass, ...[...classes].filter((pc) => pc !== bass).sort((a, b) => a - b)]
  for (const root of roots) {
    for (const [name, shape] of SHAPES) {
      if (shape.length !== classes.size) continue
      if (!shape.every((step) => classes.has((root + step) % 12))) continue
      const chord = `${NAMES[root]} ${name}`
      return root === bass ? chord : `${chord}/${NAMES[bass]}`
    }
  }
  return null
}

/** How many note names the readout spells before it counts the rest. */
export const READOUT_NOTES = 6

/** `C4 E4 G4 · C major`, `C4`, or '' with nothing held. Notes ascending, each once. */
export function heldReadout(notes: readonly number[]): string {
  const sorted = [...new Set(notes.map(Math.round))].sort((a, b) => a - b)
  if (sorted.length === 0) return ''
  const spelled = sorted.slice(0, READOUT_NOTES).map(noteName).join(' ')
  const more = sorted.length > READOUT_NOTES ? ` +${sorted.length - READOUT_NOTES}` : ''
  const chord = chordName(sorted)
  return chord ? `${spelled}${more} · ${chord}` : `${spelled}${more}`
}
