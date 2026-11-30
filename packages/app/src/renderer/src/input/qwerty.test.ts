import { describe, expect, it } from 'vitest'
import {
  bendKeyValue,
  modKeyValue,
  octaveStep,
  padDegree,
  qwertyNote,
  stepOctave,
  stepVelocity,
  TYPING_KEYS,
  TYPING_LAYOUT_KEYS,
  typingRange,
  typingSpan,
  velocityStep,
} from './qwerty.js'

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

describe('velocityStep / stepVelocity (#163)', () => {
  it('C steps the velocity down, V up; every other key leaves it', () => {
    expect(velocityStep('KeyC')).toBe(-1)
    expect(velocityStep('KeyV')).toBe(1)
    expect(velocityStep('KeyZ')).toBe(0)
    expect(velocityStep('KeyB')).toBe(0)
  })

  it('walks the ladder 20 40 60 80 100 127 and stops at either end', () => {
    expect(stepVelocity(100, -1)).toBe(80)
    expect(stepVelocity(100, 1)).toBe(127)
    expect(stepVelocity(20, -1)).toBe(20)
    expect(stepVelocity(127, 1)).toBe(127)
    expect(stepVelocity(40, 1)).toBe(60)
  })

  it('a velocity off the ladder steps to the next rung that way', () => {
    expect(stepVelocity(90, 1)).toBe(100)
    expect(stepVelocity(90, -1)).toBe(80)
    expect(stepVelocity(5, -1)).toBe(20)
    expect(stepVelocity(127.5, 1)).toBe(127)
  })
})

describe('bendKeyValue / modKeyValue (#163, Logic’s layout)', () => {
  it('1 bends fully down, 2 fully up; no other key bends', () => {
    expect(bendKeyValue('Digit1')).toBe(-1)
    expect(bendKeyValue('Digit2')).toBe(1)
    expect(bendKeyValue('Digit3')).toBeNull()
    expect(bendKeyValue('Numpad1')).toBeNull()
  })

  it('3 to 8 set the mod wheel in six even steps; no other key does', () => {
    expect(['Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8'].map(modKeyValue)).toEqual([
      0, 0.2, 0.4, 0.6, 0.8, 1,
    ])
    expect(modKeyValue('Digit2')).toBeNull()
    expect(modKeyValue('Digit9')).toBeNull()
    expect(modKeyValue('Digit0')).toBeNull()
  })
})

describe('padDegree (#164, the chord pads)', () => {
  it('1 to 8 are pads 1 to 8, by position; no other key is one', () => {
    expect(['Digit1', 'Digit2', 'Digit5', 'Digit8'].map(padDegree)).toEqual([1, 2, 5, 8])
    for (const code of ['Digit9', 'Digit0', 'Numpad1', 'KeyA', 'Minus']) {
      expect(padDegree(code)).toBeNull()
    }
  })
})

describe('typing layouts (#166)', () => {
  // Hand-derived at octave 4 (A plays C4 = 60).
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
  ])('Piano, given by name, is today’s map: %s plays %i', (code, note) => {
    expect(qwertyNote(code, 4, 'piano')).toBe(note)
    expect(qwertyNote(code, 4)).toBe(note)
  })

  it.each(['KeyQ', 'KeyR', 'KeyI', 'Quote', 'BracketLeft', 'BracketRight'])(
    'Piano plays nothing for %s, as before',
    (code) => {
      expect(qwertyNote(code, 4, 'piano')).toBeNull()
    },
  )

  // A whole tone along a row; KeyQ a fourth above KeyA, so KeyW is a fifth above it.
  it.each([
    ['KeyA', 60],
    ['KeyS', 62],
    ['KeyD', 64],
    ['KeyF', 66],
    ['KeyG', 68],
    ['KeyH', 70],
    ['KeyJ', 72],
    ['KeyK', 74],
    ['KeyL', 76],
    ['Semicolon', 78],
    ['Quote', 80],
    ['KeyQ', 65],
    ['KeyW', 67],
    ['KeyE', 69],
    ['KeyR', 71],
    ['KeyT', 73],
    ['KeyY', 75],
    ['KeyU', 77],
    ['KeyI', 79],
    ['KeyO', 81],
    ['KeyP', 83],
    ['BracketLeft', 85],
    ['BracketRight', 87],
  ])('Wicki-Hayden: %s plays %i', (code, note) => {
    expect(qwertyNote(code, 4, 'wicki')).toBe(note)
  })

  // A semitone along a row; KeyQ a fourth above KeyA, like two adjacent guitar strings.
  it.each([
    ['KeyA', 60],
    ['KeyS', 61],
    ['KeyD', 62],
    ['KeyF', 63],
    ['KeyG', 64],
    ['KeyH', 65],
    ['KeyJ', 66],
    ['KeyK', 67],
    ['KeyL', 68],
    ['Semicolon', 69],
    ['Quote', 70],
    ['KeyQ', 65],
    ['KeyW', 66],
    ['KeyE', 67],
    ['KeyR', 68],
    ['KeyT', 69],
    ['KeyY', 70],
    ['KeyU', 71],
    ['KeyI', 72],
    ['KeyO', 73],
    ['KeyP', 74],
    ['BracketLeft', 75],
    ['BracketRight', 76],
  ])('fourths: %s plays %i', (code, note) => {
    expect(qwertyNote(code, 4, 'fourths')).toBe(note)
  })

  it.each([['wicki' as const], ['fourths' as const]])(
    '%s plays nothing off the two rows: Z X C V, the digits, backslash, backquote, the Z row',
    (layout) => {
      for (const code of [
        'KeyZ',
        'KeyX',
        'KeyC',
        'KeyV',
        'KeyB',
        'KeyN',
        'KeyM',
        'Digit1',
        'Digit8',
        'Backslash',
        'Backquote',
        'Tab',
        'Space',
        'Comma',
      ]) {
        expect(qwertyNote(code, 4, layout)).toBeNull()
      }
    },
  )

  it('every layout moves by twelve per octave', () => {
    expect(qwertyNote('KeyW', 3, 'wicki')).toBe(55)
    expect(qwertyNote('KeyS', 5, 'fourths')).toBe(73)
  })

  it('never plays a note above MIDI 127: at octave 8 Wicki-Hayden’s top keys play nothing', () => {
    expect(qwertyNote('Semicolon', 8, 'wicki')).toBe(126)
    expect(qwertyNote('Quote', 8, 'wicki')).toBeNull()
    expect(qwertyNote('KeyU', 8, 'wicki')).toBe(125)
    expect(qwertyNote('KeyI', 8, 'wicki')).toBe(127)
    expect(qwertyNote('KeyO', 8, 'wicki')).toBeNull()
    expect(qwertyNote('BracketRight', 8, 'fourths')).toBe(124)
    expect(qwertyNote('KeyA', -1, 'wicki')).toBe(0)
  })

  it('two keys play one note only in fourths (the rows overlap by six notes)', () => {
    const notes = (layout: 'piano' | 'wicki' | 'fourths') =>
      TYPING_LAYOUT_KEYS[layout].map((key) => key.semitone)
    expect(new Set(notes('piano')).size).toBe(17)
    expect(new Set(notes('wicki')).size).toBe(23)
    expect(new Set(notes('fourths')).size).toBe(17)
    expect(qwertyNote('KeyH', 4, 'fourths')).toBe(qwertyNote('KeyQ', 4, 'fourths'))
  })

  it('lists the lower row first in each grid layout, so a note’s first key is its A-row key', () => {
    expect(
      TYPING_LAYOUT_KEYS.fourths
        .slice(0, 11)
        .map((key) => key.label)
        .join(''),
    ).toBe("ASDFGHJKL;'")
    expect(
      TYPING_LAYOUT_KEYS.wicki
        .slice(11)
        .map((key) => key.label)
        .join(''),
    ).toBe('QWERTYUIOP[]')
    expect(TYPING_LAYOUT_KEYS.piano.map((key) => key.code)).toEqual(
      TYPING_KEYS.map((key) => key.code),
    )
  })

  it('spans 16 semitones in Piano and fourths, 27 in Wicki-Hayden', () => {
    expect(typingSpan('piano')).toBe(16)
    expect(typingSpan('fourths')).toBe(16)
    expect(typingSpan('wicki')).toBe(27)
  })
})

describe('typingRange', () => {
  // Hand-derived: the A key's C is (octave + 1) * 12; the top is that plus the span.
  it.each([
    [4, 'piano', 60, 76],
    [4, 'fourths', 60, 76],
    [4, 'wicki', 60, 87],
    [0, 'wicki', 12, 39],
    [8, 'piano', 108, 124],
    [8, 'fourths', 108, 124],
  ] as const)('octave %i in %s runs %i to %i', (octave, layout, low, high) => {
    expect(typingRange(octave, layout)).toStrictEqual({ low, high })
  })

  it('stops at note 127, as the keys past it play nothing (Wicki-Hayden at octave 8)', () => {
    expect(typingRange(8, 'wicki')).toStrictEqual({ low: 108, high: 127 })
  })
})
