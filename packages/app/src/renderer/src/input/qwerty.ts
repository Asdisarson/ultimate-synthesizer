/**
 * Musical typing's key map (pure): a `KeyboardEvent.code` → a MIDI note. Codes
 * are physical positions, so the map is the same on every layout: the A row
 * plays the white keys, the row above (W E · T Y U · O P) the black keys, and
 * Z / X move the octave. The keyboard strip's labels read the same table.
 */
import { QWERTY_OCTAVE_MAX, QWERTY_OCTAVE_MIN } from '../../../shared/ipc-contract.js'

/** Every musical-typing note plays at this velocity (D3: velocity is MIDI's). */
export const QWERTY_VELOCITY = 100

/** The 17 playing keys in semitone order from C: A plays C of the typing octave, ; the E above. */
export const TYPING_KEYS = [
  { code: 'KeyA', label: 'A' },
  { code: 'KeyW', label: 'W' },
  { code: 'KeyS', label: 'S' },
  { code: 'KeyE', label: 'E' },
  { code: 'KeyD', label: 'D' },
  { code: 'KeyF', label: 'F' },
  { code: 'KeyT', label: 'T' },
  { code: 'KeyG', label: 'G' },
  { code: 'KeyY', label: 'Y' },
  { code: 'KeyH', label: 'H' },
  { code: 'KeyU', label: 'U' },
  { code: 'KeyJ', label: 'J' },
  { code: 'KeyK', label: 'K' },
  { code: 'KeyO', label: 'O' },
  { code: 'KeyL', label: 'L' },
  { code: 'KeyP', label: 'P' },
  { code: 'Semicolon', label: ';' },
] as const

const SEMITONE_BY_CODE: ReadonlyMap<string, number> = new Map(
  TYPING_KEYS.map(({ code }, semitone) => [code, semitone]),
)

/** The note `code` plays at `octave` (C4 = 60), or null for a key that plays none. */
export function qwertyNote(code: string, octave: number): number | null {
  const semitone = SEMITONE_BY_CODE.get(code)
  if (semitone === undefined) return null
  if (!Number.isInteger(octave) || octave < QWERTY_OCTAVE_MIN || octave > QWERTY_OCTAVE_MAX) {
    return null
  }
  return (octave + 1) * 12 + semitone
}

/** Z steps the octave down, X up; every other key leaves it (0). */
export function octaveStep(code: string): -1 | 0 | 1 {
  if (code === 'KeyZ') return -1
  if (code === 'KeyX') return 1
  return 0
}

/** `octave` moved by `delta`, held inside the typing range. */
export function stepOctave(octave: number, delta: number): number {
  return Math.min(QWERTY_OCTAVE_MAX, Math.max(QWERTY_OCTAVE_MIN, octave + delta))
}
