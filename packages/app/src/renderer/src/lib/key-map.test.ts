import { describe, expect, it } from 'vitest'
import { TYPING_LAYOUT_KEYS } from '../input/qwerty.js'
import { keyMap } from './key-map.js'

describe('the key map (#222)', () => {
  it('lists the playing keys of the layout in use, and the keys around them', () => {
    const sections = keyMap('piano', null)
    expect(sections.map((section) => section.title)).toEqual(['Notes', 'Expression', 'The window'])
    const notes = sections[0]?.rows[0]
    expect(notes?.keys.split(' ')).toHaveLength(TYPING_LAYOUT_KEYS.piano.length)
    expect(notes?.does).toContain('Piano layout')
    const all = sections.flatMap((section) => section.rows.map((row) => row.keys)).join(' | ')
    for (const key of ['Tab', '⌘ K', '⌘ Z', 'Esc']) expect(all).toContain(key)
  })

  it("follows the typing layout and the keyboard's own labels", () => {
    expect(keyMap('fourths', null)[0]?.rows[0]?.does).toContain('Fourths layout')
    // A keyboard whose Z key is labelled Y (QWERTZ): the octave keys read as it prints them.
    const qwertz = keyMap('piano', { KeyZ: 'y', KeyY: 'z' })
    expect(qwertz[0]?.rows[1]?.keys.toLowerCase()).toContain('y')
  })

  it('names the digit keys as digits, not as their codes', () => {
    for (const layout of [null, {}]) {
      const keys = keyMap('piano', layout)
        .flatMap((section) => section.rows.map((row) => row.keys))
        .join(' | ')
      expect(keys).not.toContain('Digit')
      expect(keys).toContain('Shift + 1…8')
      expect(keys).toContain('1 2')
      expect(keys).toContain('3…8')
    }
  })

  it("no two rows of a section say the same thing (they are the list's keys)", () => {
    for (const section of keyMap('wicki', null)) {
      const does = section.rows.map((row) => row.does)
      expect(new Set(does).size).toBe(does.length)
    }
  })
})
