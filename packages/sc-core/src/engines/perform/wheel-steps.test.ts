import { describe, expect, it } from 'vitest'
import { maskFromSemitones, SCALE_MASKS } from './scale.js'
import { steppedBend, steppedNote, steppingScale, wheelSteps } from './wheel-steps.js'

const C = 0
const A = 9

describe('wheelSteps (#170): the wheel in whole scale degrees', () => {
  it('is 0 under a quarter either way, 1 to under three quarters, 2 from there', () => {
    expect(wheelSteps(0)).toBe(0)
    expect(wheelSteps(0.2499)).toBe(0)
    expect(wheelSteps(0.25)).toBe(1)
    expect(wheelSteps(0.7499)).toBe(1)
    expect(wheelSteps(0.75)).toBe(2)
    expect(wheelSteps(1)).toBe(2)
    expect(wheelSteps(-0.2499)).toBe(0)
    expect(wheelSteps(-0.25)).toBe(-1)
    expect(wheelSteps(-0.7499)).toBe(-1)
    expect(wheelSteps(-0.75)).toBe(-2)
    expect(wheelSteps(-1)).toBe(-2)
  })

  it('never answers -0', () => {
    expect(Object.is(wheelSteps(-0.1), 0)).toBe(true)
  })
})

describe('steppedNote (#170): a note moved by whole scale degrees', () => {
  const major = SCALE_MASKS.major

  it('steps a C major triad to the next in-key triads, each note its own way', () => {
    // C E G: up one is D F A (2, 1, 2 semitones), up two is E G B.
    expect([60, 64, 67].map((n) => steppedNote(n, 1, major, C))).toEqual([62, 65, 69])
    expect([60, 64, 67].map((n) => steppedNote(n, 2, major, C))).toEqual([64, 67, 71])
    expect([60, 64, 67].map((n) => steppedNote(n, -1, major, C))).toEqual([59, 62, 65])
    expect([60, 64, 67].map((n) => steppedNote(n, -2, major, C))).toEqual([57, 60, 64])
  })

  it('is the note itself at 0 steps', () => {
    expect(steppedNote(61, 0, major, C)).toBe(61)
  })

  it('crosses the octave', () => {
    expect(steppedNote(71, 1, major, C)).toBe(72)
    expect(steppedNote(72, -1, major, C)).toBe(71)
  })

  it('takes wide steps in a pentatonic scale (A minor pentatonic: A C D E G)', () => {
    const minorPentatonic = SCALE_MASKS.minorPentatonic
    // G up two: A then C, 5 semitones.
    expect(steppedNote(67, 1, minorPentatonic, A)).toBe(69)
    expect(steppedNote(67, 2, minorPentatonic, A)).toBe(72)
    expect(steppedNote(69, -2, minorPentatonic, A)).toBe(64)
  })

  it('steps whole tones in the whole-tone scale', () => {
    expect(steppedNote(60, 2, SCALE_MASKS.wholeTone, C)).toBe(64)
    expect(steppedNote(60, -1, SCALE_MASKS.wholeTone, C)).toBe(58)
  })

  it('steps a user scale', () => {
    const user = maskFromSemitones([0, 7])
    expect(steppedNote(60, 1, user, C)).toBe(67)
    expect(steppedNote(60, 2, user, C)).toBe(72)
    expect(steppedNote(60, -1, user, C)).toBe(55)
  })

  it('an out-of-scale note (a phrase plays as written) steps from where it lies between degrees', () => {
    // C# in C major: up one is D, up two is E; down one is C, down two is B.
    expect(steppedNote(61, 1, major, C)).toBe(62)
    expect(steppedNote(61, 2, major, C)).toBe(64)
    expect(steppedNote(61, -1, major, C)).toBe(60)
    expect(steppedNote(61, -2, major, C)).toBe(59)
  })

  it('works on a root other than C (D major: F# up one is G)', () => {
    expect(steppedNote(66, 1, major, 2)).toBe(67)
    expect(steppedNote(66, -1, major, 2)).toBe(64)
  })
})

describe('steppedBend (#170): the per-voice bend that sounds the stepped note', () => {
  const major = { root: C, name: 'major' } as const

  it('is the semitones to the target over the bend range, beyond ±1 when it must be', () => {
    expect(steppedBend(60, 0.5, major, 2)).toBe(1)
    expect(steppedBend(64, 0.5, major, 2)).toBe(0.5)
    expect(steppedBend(60, 1, major, 2)).toBe(2)
    expect(steppedBend(60, -1, major, 2)).toBe(-1.5)
    expect(steppedBend(67, 1, { root: A, name: 'minorPentatonic' }, 2)).toBe(2.5)
  })

  it('is 0 inside the dead zone', () => {
    expect(steppedBend(60, 0.2, major, 2)).toBe(0)
    expect(steppedBend(60, -0.2, major, 2)).toBe(0)
  })

  it('reads a user mask', () => {
    expect(steppedBend(60, 0.3, { root: C, mask: maskFromSemitones([0, 7]) }, 2)).toBe(3.5)
  })
})

describe('steppingScale (#170): the switch works only under scale lock', () => {
  it('is the scale with the switch on and a scale set, else null', () => {
    const major = { root: 2, name: 'major' } as const
    expect(steppingScale({ scale: major, stepWheel: true })).toEqual(major)
    expect(steppingScale({ scale: major, stepWheel: false })).toBeNull()
    expect(steppingScale({ scale: { root: 0, name: 'chromatic' }, stepWheel: true })).toBeNull()
    // A user mask with every note is chromatic too.
    expect(steppingScale({ scale: { root: 0, mask: 0xfff }, stepWheel: true })).toBeNull()
  })
})
