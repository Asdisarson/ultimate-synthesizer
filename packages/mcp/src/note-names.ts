/**
 * Note names for the `synth_*` tools: scientific pitch notation with C4 =
 * MIDI 60, the convention the app's keyboard strip and musical typing use
 * (renderer `input/qwerty.ts`). A letter A–G (any case), up to two sharps
 * (`#`, `♯`) or two flats (`b`, `♭`), then the octave −1..9: `C#3` = 49,
 * `Db3` = 49, `Cb4` = 59, `B#3` = 60, `C-1` = 0, `G9` = 127.
 */

const NOTE_NAME = /^([A-Ga-g])(#{1,2}|♯{1,2}|b{1,2}|♭{1,2})?(-?[0-9]{1,2})$/
const SEMITONE: Readonly<Record<string, number>> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

/** The MIDI note a note name names. */
export function parseNoteName(name: string): number {
  const match = NOTE_NAME.exec(name.trim())
  if (!match) {
    throw new Error(`'${name}' is not a note name (e.g. C4 = middle C, F#3, Bb2)`)
  }
  const [, letter = '', accidental = '', octave = ''] = match
  const shift = accidental.startsWith('#') || accidental.startsWith('♯') ? 1 : -1
  const note =
    (Number(octave) + 1) * 12 +
    (SEMITONE[letter.toUpperCase()] ?? 0) +
    shift * [...accidental].length
  if (note < 0 || note > 127) throw new Error(`'${name}' is outside MIDI 0–127 (C-1 to G9)`)
  return note
}

/** A note as a tool caller may give it: a name, or a MIDI note number 0–127. */
export function noteNumber(note: string | number): number {
  if (typeof note === 'string') return parseNoteName(note)
  if (!Number.isInteger(note) || note < 0 || note > 127) {
    throw new Error(`${note} is not a MIDI note (an integer 0–127)`)
  }
  return note
}
