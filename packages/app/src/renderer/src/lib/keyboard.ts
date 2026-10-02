/**
 * Layout for the display-only keyboard strip: which keys are black, where each
 * key sits, and which computer key plays which note in musical typing.
 */
import { TYPING_KEYS } from '../input/qwerty.js'

const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10])

export function isBlackKey(midi: number): boolean {
  return BLACK_PITCH_CLASSES.has(((midi % 12) + 12) % 12)
}

export interface PianoKey {
  readonly midi: number
  readonly black: boolean
  /**
   * In white-key widths from the left edge: a white key's index, or — for a
   * black key — the boundary it is centred on.
   */
  readonly x: number
}

/** Every key from `lo` to `hi` inclusive (both expected to be white keys). */
export function pianoKeys(lo: number, hi: number): PianoKey[] {
  const keys: PianoKey[] = []
  let whites = 0
  for (let midi = lo; midi <= hi; midi++) {
    if (isBlackKey(midi)) {
      keys.push({ midi, black: true, x: whites })
    } else {
      keys.push({ midi, black: false, x: whites })
      whites += 1
    }
  }
  return keys
}

/**
 * MIDI note → computer-key label for the typing octave (C4 = 60, so octave 4 puts A
 * on 60) — the table musical typing plays from (input/qwerty.ts), so they can't drift.
 */
export function typingLabels(octave: number): Map<number, string> {
  const base = (octave + 1) * 12
  return new Map(TYPING_KEYS.map(({ label }, i) => [base + i, label]))
}
