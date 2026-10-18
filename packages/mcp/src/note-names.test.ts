import { describe, expect, it } from 'vitest'
import { noteNumber, parseNoteName } from './note-names.js'

describe('parseNoteName', () => {
  it('reads C4 as middle C, MIDI 60 (the keyboard strip and musical typing agree)', () => {
    expect(parseNoteName('C4')).toBe(60)
    expect(parseNoteName('A4')).toBe(69)
  })

  it('reads sharps and flats, ASCII and Unicode', () => {
    expect(parseNoteName('C#3')).toBe(49)
    expect(parseNoteName('Db3')).toBe(49)
    expect(parseNoteName('C♯3')).toBe(49)
    expect(parseNoteName('D♭3')).toBe(49)
    expect(parseNoteName('F##4')).toBe(67)
    expect(parseNoteName('Bbb3')).toBe(57)
  })

  it('carries accidentals across the octave line', () => {
    expect(parseNoteName('Cb4')).toBe(59)
    expect(parseNoteName('B#3')).toBe(60)
  })

  it('covers the whole MIDI range, C-1 to G9', () => {
    expect(parseNoteName('C-1')).toBe(0)
    expect(parseNoteName('G9')).toBe(127)
  })

  it('ignores letter case and surrounding space', () => {
    expect(parseNoteName(' c4 ')).toBe(60)
    expect(parseNoteName('eb2')).toBe(39)
  })

  it('refuses notes outside MIDI 0–127', () => {
    expect(() => parseNoteName('Cb-1')).toThrow(/outside MIDI 0–127/)
    expect(() => parseNoteName('G#9')).toThrow(/outside MIDI 0–127/)
    expect(() => parseNoteName('C10')).toThrow(/outside MIDI 0–127/)
  })

  it('refuses anything that is not a note name', () => {
    for (const bad of ['', 'H4', 'C', '4', 'C#', 'C4.5', 'C#b4', 'C###4', 'middle C', 'C 4']) {
      expect(() => parseNoteName(bad), bad).toThrow(/not a note name/)
    }
  })
})

describe('noteNumber', () => {
  it('passes MIDI note numbers through', () => {
    expect(noteNumber(0)).toBe(0)
    expect(noteNumber(60)).toBe(60)
    expect(noteNumber(127)).toBe(127)
  })

  it('refuses a number that is not a MIDI note', () => {
    for (const bad of [-1, 128, 60.5, Number.NaN]) {
      expect(() => noteNumber(bad), String(bad)).toThrow(/MIDI note/)
    }
  })

  it('parses names', () => {
    expect(noteNumber('C#3')).toBe(49)
  })
})
