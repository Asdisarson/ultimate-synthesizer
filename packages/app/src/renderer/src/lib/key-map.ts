/**
 * What every key does, for the key-map sheet (#222): the playing keys of the
 * active typing layout as this keyboard labels them, then the keys around
 * them. One table, read from the same key tables musical typing plays from,
 * so the sheet can't drift from the keys.
 */
import type { TypingLayout } from '../../../shared/ipc-contract.js'
import type { KeyboardLayout } from '../input/keyboard-layout.js'
import { TYPING_LAYOUT_KEYS } from '../input/qwerty.js'
import { keyLabel } from './keyboard.js'

export interface KeyMapRow {
  readonly keys: string
  readonly does: string
}

export interface KeyMapSection {
  readonly title: string
  readonly rows: readonly KeyMapRow[]
}

const LAYOUT_NAMES: Readonly<Record<TypingLayout, string>> = {
  piano: 'Piano',
  wicki: 'Wicki-Hayden',
  fourths: 'Fourths',
}

export function keyMap(typing: TypingLayout, layout: KeyboardLayout | null): KeyMapSection[] {
  const label = (code: string) => keyLabel(code, layout)
  const playing = TYPING_LAYOUT_KEYS[typing]
  const low = playing.reduce((a, b) => (b.semitone < a.semitone ? b : a))
  const high = playing.reduce((a, b) => (b.semitone > a.semitone ? b : a))
  return [
    {
      title: 'Notes',
      rows: [
        {
          keys: playing.map((key) => label(key.code)).join(' '),
          does: `Play notes (${LAYOUT_NAMES[typing]} layout): ${label(low.code)} is the lowest, ${label(high.code)} the highest, ${high.semitone - low.semitone} semitones apart`,
        },
        { keys: `${label('KeyZ')} ${label('KeyX')}`, does: 'Octave down and up' },
        { keys: `${label('KeyC')} ${label('KeyV')}`, does: 'Velocity down and up' },
        {
          keys: `Shift + ${label('Digit1')}…${label('Digit8')}`,
          does: 'Chord pads, by scale degree',
        },
      ],
    },
    {
      title: 'Expression',
      rows: [
        { keys: 'Tab', does: 'Sustain pedal, while held' },
        {
          keys: `${label('Digit1')} ${label('Digit2')}`,
          does: 'Pitch bend down and up, while held',
        },
        { keys: `${label('Digit3')}…${label('Digit8')}`, does: 'Mod wheel, from none to full' },
        { keys: label('Backslash'), does: 'Hold: a key stays on until pressed again' },
        { keys: label('Backquote'), does: 'Tap the tempo' },
      ],
    },
    {
      title: 'The window',
      rows: [
        { keys: '⌥ Tab, ⇧⌥ Tab', does: 'Move focus forward and back' },
        { keys: '⌘ Z, ⇧⌘ Z', does: 'Undo and redo a change to the engine' },
        { keys: '⌘ K', does: 'Search every action' },
        { keys: '⌘ /', does: 'This key map' },
        { keys: 'Esc', does: 'Close the topmost sheet, menu or drawer' },
      ],
    },
  ]
}
