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
