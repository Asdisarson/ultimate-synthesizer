/**
 * Layout for the keyboard strip: which keys are black, where each key sits,
 * which computer key plays which note in musical typing, and how hard a mouse
 * press on a key plays (#167).
 */
import { isChromatic, noteDegree, type Scale, scaleMask } from '@usyn/sc-core/engines'
import { TYPING_LAYOUT_DEFAULT, type TypingLayout } from '../../../shared/ipc-contract.js'
import type { KeyboardLayout } from '../input/keyboard-layout.js'
import { ALL_TYPING_KEYS, TYPING_LAYOUT_KEYS } from '../input/qwerty.js'
import type { KeyboardNotes } from '../state/instrument.js'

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

/** The US label of each code the strip names (the fallback when the layout is unknown). */
const US_LABELS: ReadonlyMap<string, string> = new Map([
  ...ALL_TYPING_KEYS.map(({ code, label }): [string, string] => [code, label]),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n): [string, string] => [`Digit${n}`, String(n)]),
  ['KeyZ', 'Z'],
  ['KeyX', 'X'],
  ['KeyC', 'C'],
  ['KeyV', 'V'],
  ['Backslash', '\\'],
  ['Backquote', '`'],
])

/**
 * The label for the key at `code`: what `layout` types there, upper-cased —
 * else its US label. A value that is not one visible character (empty, a
 * space, a dead key's name) falls back too.
 */
export function keyLabel(code: string, layout: KeyboardLayout | null): string {
  const typed = layout?.[code]
  if (typed !== undefined && [...typed].length === 1 && typed.trim() !== '') {
    return typed.toLocaleUpperCase()
  }
  return US_LABELS.get(code) ?? code
}

/**
 * MIDI note → computer-key label for the typing octave (C4 = 60, so octave 4 puts A
 * on 60) — the table musical typing plays from (input/qwerty.ts), so they can't drift.
 * Labels follow `layout` (the user's keyboard), US without one, and `typingLayout`'s
 * table (#166): where two keys play one note, the first listed (the lower row's) names it.
 */
export function typingLabels(
  octave: number,
  layout: KeyboardLayout | null = null,
  typingLayout: TypingLayout = TYPING_LAYOUT_DEFAULT,
): Map<number, string> {
  const base = (octave + 1) * 12
  const labels = new Map<number, string>()
  for (const { code, semitone } of TYPING_LAYOUT_KEYS[typingLayout]) {
    if (!labels.has(base + semitone)) labels.set(base + semitone, keyLabel(code, layout))
  }
  return labels
}

/**
 * What the strip lights: main's voices plus the notes the window's own typing
 * holds — lit the moment the key goes down, SC up or not. A note held either
 * way is held (filled), over sustained. Main's own value comes back while the
 * window adds nothing, so the strip keeps its reference.
 */
export function litNotes(main: KeyboardNotes, local: readonly number[]): KeyboardNotes {
  const added = local.filter((note) => !main.held.includes(note))
  if (added.length === 0) return main
  const held = [...main.held, ...added].sort((a, b) => a - b)
  return { held, sustained: main.sustained.filter((note) => !held.includes(note)) }
}

/** How a strip key is lit: kept by Hold (#165), held, sustained, or not at all. */
export type KeyState = 'hold' | 'held' | 'sustained'

/**
 * A key's state: a note Hold keeps shows its own state over held and sustained, so the
 * player sees which notes a second press would end.
 */
export function keyState(
  midi: number,
  lit: KeyboardNotes,
  hold: readonly number[],
): KeyState | undefined {
  if (hold.includes(midi)) return 'hold'
  if (lit.held.includes(midi)) return 'held'
  if (lit.sustained.includes(midi)) return 'sustained'
  return undefined
}

/** Lit notes past one end of the strip: held if any of them is held. */
export interface EdgeNotes {
  readonly state: 'held' | 'sustained'
  readonly notes: readonly number[]
}

/** The lit notes below `lo` and above `hi` — the strip's edge arrows. */
export function edgeNotes(
  lit: KeyboardNotes,
  lo: number,
  hi: number,
): { below: EdgeNotes | null; above: EdgeNotes | null } {
  const side = (outside: (note: number) => boolean): EdgeNotes | null => {
    const held = lit.held.filter(outside)
    const notes = [...held, ...lit.sustained.filter(outside)].sort((a, b) => a - b)
    if (notes.length === 0) return null
    return { state: held.length > 0 ? 'held' : 'sustained', notes }
  }
  return { below: side((note) => note < lo), above: side((note) => note > hi) }
}

/** How a strip key reads under a scale (48.8): shaded when out of it, marked when it is the root. */
export interface ScaleKeyMark {
  readonly inScale: boolean
  readonly root: boolean
}

/**
 * A key's place in the active scale, or null under chromatic (scale lock off,
 * named or a full user mask), where the strip looks as it does without one.
 * The root is marked even when a user mask leaves it out.
 */
export function scaleKeyMark(midi: number, scale: Scale): ScaleKeyMark | null {
  const mask = scaleMask(scale)
  if (isChromatic(mask)) return null
  return {
    inScale: noteDegree(midi, mask, scale.root) !== null,
    root: (((midi - scale.root) % 12) + 12) % 12 === 0,
  }
}

/** A mouse press's velocity at the bottom of a key, and at its top (#167). */
export const PRESS_VELOCITY_MAX = 127
export const PRESS_VELOCITY_MIN = 20

/**
 * How hard a press at `y` (client px) on a key in `box` plays: low on the key is
 * loud, like striking a real key near its front edge; linear, rounded. `box` is the
 * pressed key's own, so a shorter black key spans the whole range too. Clamped: a
 * captured drag can report a point past the key.
 */
export function pressVelocity(y: number, box: { top: number; height: number }): number {
  if (!(box.height > 0)) return PRESS_VELOCITY_MAX
  const depth = Math.min(1, Math.max(0, (y - box.top) / box.height))
  return Math.round(PRESS_VELOCITY_MIN + depth * (PRESS_VELOCITY_MAX - PRESS_VELOCITY_MIN))
}
