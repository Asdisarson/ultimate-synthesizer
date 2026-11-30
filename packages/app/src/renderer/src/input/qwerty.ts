/**
 * Musical typing's key map (pure): a `KeyboardEvent.code` → a MIDI note. Codes
 * are physical positions, so the map is the same on every layout: the A row
 * plays the white keys, the row above (W E · T Y U · O P) the black keys, and
 * Z / X move the octave. In Logic's layout (#163), C / V step the velocity,
 * 1 / 2 bend and 3 to 8 set the mod wheel; with Shift, 1 to 8 are the chord
 * pads (#164). The keyboard strip's labels read the same table.
 */
import {
  QWERTY_OCTAVE_MAX,
  QWERTY_OCTAVE_MIN,
  TYPING_VELOCITIES,
} from '../../../shared/ipc-contract.js'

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

/** C steps the typing velocity down, V up; every other key leaves it (0). */
export function velocityStep(code: string): -1 | 0 | 1 {
  if (code === 'KeyC') return -1
  if (code === 'KeyV') return 1
  return 0
}

/**
 * The rung after `velocity` going `delta`'s way, held at the ladder's ends. A value
 * off the ladder steps to the next rung that way, so a step always moves it onto one.
 */
export function stepVelocity(velocity: number, delta: -1 | 1): number {
  const rungs = delta > 0 ? TYPING_VELOCITIES : [...TYPING_VELOCITIES].reverse()
  const next = rungs.find((rung) => (delta > 0 ? rung > velocity : rung < velocity))
  return next ?? (rungs.at(-1) as number)
}

/** Where a held bend key puts the wheel: 1 fully down, 2 fully up; null for any other key. */
export function bendKeyValue(code: string): -1 | 1 | null {
  if (code === 'Digit1') return -1
  if (code === 'Digit2') return 1
  return null
}

/** The mod wheel 3 to 8 set, in six even steps from 0 to 1; null for any other key. */
const MOD_BY_CODE: ReadonlyMap<string, number> = new Map(
  [3, 4, 5, 6, 7, 8].map((digit, step) => [`Digit${digit}`, step / 5]),
)

export function modKeyValue(code: string): number | null {
  return MOD_BY_CODE.get(code) ?? null
}

/** The chord pad Shift + `code` plays (#164): 1 to 8 are pads 1 to 8; null for any other key. */
export function padDegree(code: string): number | null {
  const digit = /^Digit([1-8])$/.exec(code)?.[1]
  return digit === undefined ? null : Number(digit)
}
