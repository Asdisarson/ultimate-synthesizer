import { describe, expect, it } from 'vitest'
import { octaveStep, qwertyNote, stepOctave, TYPING_KEYS } from './qwerty.js'

describe('qwertyNote', () => {
  // Hand-derived: C4 = 60, so octave 4 puts A on 60; the row climbs a semitone per key.
  it.each([
    ['KeyA', 60],
    ['KeyW', 61],
    ['KeyS', 62],
    ['KeyE', 63],
    ['KeyD', 64],
    ['KeyF', 65],
    ['KeyT', 66],
    ['KeyG', 67],
    ['KeyY', 68],
    ['KeyH', 69],
    ['KeyU', 70],
    ['KeyJ', 71],
    ['KeyK', 72],
    ['KeyO', 73],
    ['KeyL', 74],
    ['KeyP', 75],
    ['Semicolon', 76],
  ])('maps %s to %i at octave 4', (code, note) => {
    expect(qwertyNote(code, 4)).toBe(note)
  })

  it('moves the whole row by twelve per octave', () => {
    expect(qwertyNote('KeyA', 3)).toBe(48)
    expect(qwertyNote('KeyK', 5)).toBe(84)
  })

  it('reaches MIDI 0 at the lowest octave and stays in range at the highest', () => {
    expect(qwertyNote('KeyA', -1)).toBe(0)
    expect(qwertyNote('Semicolon', 8)).toBe(124)
  })

  it.each(['KeyQ', 'KeyR', 'KeyI', 'KeyZ', 'KeyX', 'Quote', 'Space', 'Escape', 'Digit1'])(
    'plays nothing for %s',
    (code) => {
      expect(qwertyNote(code, 4)).toBeNull()
    },
  )

  it('plays nothing at an octave outside −1..8 (never a note outside MIDI)', () => {
    expect(qwertyNote('KeyA', -2)).toBeNull()
    expect(qwertyNote('Semicolon', 9)).toBeNull()
  })
})

describe('octaveStep / stepOctave', () => {
  it('Z steps down and X steps up; other keys do not move the octave', () => {
    expect(octaveStep('KeyZ')).toBe(-1)
    expect(octaveStep('KeyX')).toBe(1)
    expect(octaveStep('KeyA')).toBe(0)
    expect(octaveStep('KeyC')).toBe(0)
  })

  it('clamps to −1..8', () => {
    expect(stepOctave(4, -1)).toBe(3)
    expect(stepOctave(4, 1)).toBe(5)
    expect(stepOctave(-1, -1)).toBe(-1)
    expect(stepOctave(8, 1)).toBe(8)
  })
})

describe('TYPING_KEYS', () => {
  it('labels each key by the letter printed on a US keyboard, in semitone order', () => {
    expect(TYPING_KEYS.map((key) => key.label).join('')).toBe('AWSEDFTGYHUJKOLP;')
  })
})
