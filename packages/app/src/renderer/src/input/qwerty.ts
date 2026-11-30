/**
 * Musical typing's key map (pure): a `KeyboardEvent.code` → a MIDI note. Codes
 * are physical positions, so the map is the same on every keyboard. There is one
 * table per typing layout (#166): in Piano the A row plays the white keys and the
 * row above (W E · T Y U · O P) the black keys; Wicki-Hayden and fourths are grids
 * on the A and Q rows. In every layout A plays C of the typing octave, and
 * Z / X move the octave. In Logic's layout (#163), C / V step the velocity,
 * 1 / 2 bend and 3 to 8 set the mod wheel; with Shift, 1 to 8 are the chord
 * pads (#164). The keyboard strip's labels read the same table.
 */
import {
  QWERTY_OCTAVE_MAX,
  QWERTY_OCTAVE_MIN,
  TYPING_LAYOUT_DEFAULT,
  TYPING_VELOCITIES,
  type TypingLayout,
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

/** A playing key of a layout: its code, its US label, and its semitones above the A key's C. */
export interface TypingKey {
  readonly code: string
  readonly label: string
  readonly semitone: number
}

/** The grid layouts' two rows, left to right: the A row and the Q row above it. */
const A_ROW = [
  { code: 'KeyA', label: 'A' },
  { code: 'KeyS', label: 'S' },
  { code: 'KeyD', label: 'D' },
  { code: 'KeyF', label: 'F' },
  { code: 'KeyG', label: 'G' },
  { code: 'KeyH', label: 'H' },
  { code: 'KeyJ', label: 'J' },
  { code: 'KeyK', label: 'K' },
  { code: 'KeyL', label: 'L' },
  { code: 'Semicolon', label: ';' },
  { code: 'Quote', label: "'" },
] as const
const Q_ROW = [
  { code: 'KeyQ', label: 'Q' },
  { code: 'KeyW', label: 'W' },
  { code: 'KeyE', label: 'E' },
  { code: 'KeyR', label: 'R' },
  { code: 'KeyT', label: 'T' },
  { code: 'KeyY', label: 'Y' },
  { code: 'KeyU', label: 'U' },
  { code: 'KeyI', label: 'I' },
  { code: 'KeyO', label: 'O' },
  { code: 'KeyP', label: 'P' },
  { code: 'BracketLeft', label: '[' },
  { code: 'BracketRight', label: ']' },
] as const

/**
 * KeyQ sits a fourth above KeyA in both grids. The ticket's "upper row a fifth above" is
 * Wicki-Hayden's A to W (up-right): its real geometry, with Q up-left a fourth.
 */
const Q_ROW_OFFSET = 5

/** A grid: `step` semitones per key along a row, the Q row starting a fourth above the A row. */
function grid(step: number): readonly TypingKey[] {
  return [
    ...A_ROW.map((key, i) => ({ ...key, semitone: i * step })),
    ...Q_ROW.map((key, i) => ({ ...key, semitone: Q_ROW_OFFSET + i * step })),
  ]
}

/**
 * Each layout's playing keys. A grid lists the A row first: where two keys play one note
 * (fourths), the strip labels it with the first, the lower row's.
 */
export const TYPING_LAYOUT_KEYS: Readonly<Record<TypingLayout, readonly TypingKey[]>> = {
  piano: TYPING_KEYS.map((key, semitone) => ({ ...key, semitone })),
  wicki: grid(2),
  fourths: grid(1),
}

const SEMITONE_BY_CODE: Readonly<Record<TypingLayout, ReadonlyMap<string, number>>> = {
  piano: new Map(TYPING_LAYOUT_KEYS.piano.map(({ code, semitone }) => [code, semitone])),
  wicki: new Map(TYPING_LAYOUT_KEYS.wicki.map(({ code, semitone }) => [code, semitone])),
  fourths: new Map(TYPING_LAYOUT_KEYS.fourths.map(({ code, semitone }) => [code, semitone])),
}

/** Every code some layout plays, Piano's first, each once (the strip's labels need them all). */
export const ALL_TYPING_KEYS: readonly { code: string; label: string }[] = [
  ...new Map(
    Object.values(TYPING_LAYOUT_KEYS)
      .flat()
      .map(({ code, label }) => [code, { code, label }]),
  ).values(),
]

/** The highest key's semitones above the A key's C: the typing range's width. */
export function typingSpan(layout: TypingLayout): number {
  return Math.max(...TYPING_LAYOUT_KEYS[layout].map((key) => key.semitone))
}

/**
 * The notes the keys play at `octave`: the A key's C up to the highest key, stopped at 127
 * like the notes themselves, so the strip's range bar never claims a key that is silent.
 */
export function typingRange(octave: number, layout: TypingLayout): { low: number; high: number } {
  const low = (octave + 1) * 12
  return { low, high: Math.min(127, low + typingSpan(layout)) }
}

/**
 * The note `code` plays at `octave` (C4 = 60) in `layout`, or null for a key that plays
 * none — and for one above MIDI 127 (Wicki-Hayden's top keys at octave 8).
 */
export function qwertyNote(
  code: string,
  octave: number,
  layout: TypingLayout = TYPING_LAYOUT_DEFAULT,
): number | null {
  const semitone = SEMITONE_BY_CODE[layout].get(code)
  if (semitone === undefined) return null
  if (!Number.isInteger(octave) || octave < QWERTY_OCTAVE_MIN || octave > QWERTY_OCTAVE_MAX) {
    return null
  }
  const note = (octave + 1) * 12 + semitone
  return note > 127 ? null : note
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
