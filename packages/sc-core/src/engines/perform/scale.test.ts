import { describe, expect, it } from 'vitest'
import {
  CHROMATIC_MASK,
  degreeNote,
  isChromatic,
  maskFromSemitones,
  noteDegree,
  padDegreeNote,
  padScale,
  SCALE_MASKS,
  SCALE_NAMES,
  type ScaleName,
  scaleSchema,
  scaleSemitones,
  snapDown,
} from './scale.js'

const C = 0
const D = 2

describe('scale masks (48.1)', () => {
  it('names the fifteen scales of 48.1, chromatic last', () => {
    expect(SCALE_NAMES).toEqual([
      'major',
      'naturalMinor',
      'harmonicMinor',
      'melodicMinor',
      'dorian',
      'phrygian',
      'lydian',
      'mixolydian',
      'locrian',
      'majorPentatonic',
      'minorPentatonic',
      'blues',
      'wholeTone',
      'diminished',
      'chromatic',
    ])
  })

  it.each<[ScaleName, number[]]>([
    ['major', [0, 2, 4, 5, 7, 9, 11]],
    ['naturalMinor', [0, 2, 3, 5, 7, 8, 10]],
    ['harmonicMinor', [0, 2, 3, 5, 7, 8, 11]],
    ['melodicMinor', [0, 2, 3, 5, 7, 9, 11]],
    ['dorian', [0, 2, 3, 5, 7, 9, 10]],
    ['phrygian', [0, 1, 3, 5, 7, 8, 10]],
    ['lydian', [0, 2, 4, 6, 7, 9, 11]],
    ['mixolydian', [0, 2, 4, 5, 7, 9, 10]],
    ['locrian', [0, 1, 3, 5, 6, 8, 10]],
    ['majorPentatonic', [0, 2, 4, 7, 9]],
    ['minorPentatonic', [0, 3, 5, 7, 10]],
    ['blues', [0, 3, 5, 6, 7, 10]],
    ['wholeTone', [0, 2, 4, 6, 8, 10]],
    ['diminished', [0, 1, 3, 4, 6, 7, 9, 10]],
    ['chromatic', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
  ])('%s is the 12-bit mask of %j above the root', (name, semitones) => {
    expect(scaleSemitones(SCALE_MASKS[name])).toEqual(semitones)
    expect(SCALE_MASKS[name]).toBe(maskFromSemitones(semitones))
  })

  it('bit i is the semitone i above the root; chromatic is every bit', () => {
    expect(maskFromSemitones([0])).toBe(1)
    expect(maskFromSemitones([11])).toBe(1 << 11)
    expect(CHROMATIC_MASK).toBe(0xfff)
    expect(isChromatic(CHROMATIC_MASK)).toBe(true)
    expect(isChromatic(SCALE_MASKS.major)).toBe(false)
  })
})

describe('snapDown (48.2)', () => {
  it('leaves a scale note alone', () => {
    for (const note of [60, 62, 64, 65, 67, 69, 71, 72]) {
      expect(snapDown(note, SCALE_MASKS.major, C)).toBe(note)
    }
  })

  it('moves an out-of-scale note down to the nearest scale note', () => {
    expect(snapDown(61, SCALE_MASKS.major, C)).toBe(60) // C# → C
    expect(snapDown(66, SCALE_MASKS.major, C)).toBe(65) // F# → F
    expect(snapDown(70, SCALE_MASKS.major, C)).toBe(69) // Bb → A
  })

  it("crosses the scale's largest gap all the way down", () => {
    // Minor pentatonic on C: 0 3 5 7 10. The gaps are 3 (0→3) and 3 (7→10).
    expect(snapDown(62, SCALE_MASKS.minorPentatonic, C)).toBe(60)
    expect(snapDown(61, SCALE_MASKS.minorPentatonic, C)).toBe(60)
    expect(snapDown(69, SCALE_MASKS.minorPentatonic, C)).toBe(67)
    expect(snapDown(70, SCALE_MASKS.minorPentatonic, C)).toBe(70)
  })

  it('snaps across the octave below the root', () => {
    // D major (D E F# G A B C#): C natural snaps to the B below.
    expect(snapDown(60, SCALE_MASKS.major, D)).toBe(59)
    // A scale that leaves the root out still snaps: {2, 7} on C.
    const sparse = maskFromSemitones([2, 7])
    expect(snapDown(60, sparse, C)).toBe(55)
    expect(snapDown(62, sparse, C)).toBe(62)
  })

  it('is the identity under chromatic', () => {
    for (let note = 0; note < 128; note++) {
      expect(snapDown(note, CHROMATIC_MASK, 5)).toBe(note)
    }
  })

  it('may go below MIDI 0 (the pipeline drops it)', () => {
    expect(snapDown(0, SCALE_MASKS.major, D)).toBe(-1) // C natural in D major → the B below
  })
})

describe('scale degrees (48.3)', () => {
  it('numbers the scale notes from the root, octaves included', () => {
    expect(noteDegree(60, SCALE_MASKS.major, C)).toBe(35) // C4 = 5 octaves × 7
    expect(noteDegree(62, SCALE_MASKS.major, C)).toBe(36)
    expect(noteDegree(59, SCALE_MASKS.major, C)).toBe(34)
    expect(noteDegree(61, SCALE_MASKS.major, C)).toBeNull()
    expect(degreeNote(35, SCALE_MASKS.major, C)).toBe(60)
    expect(degreeNote(41, SCALE_MASKS.major, C)).toBe(71)
    expect(degreeNote(42, SCALE_MASKS.major, C)).toBe(72)
  })

  it('round-trips every scale note of every scale and root', () => {
    for (const name of SCALE_NAMES) {
      for (let root = 0; root < 12; root++) {
        const mask = SCALE_MASKS[name]
        for (let note = 0; note < 128; note++) {
          const degree = noteDegree(note, mask, root)
          if (degree === null) continue
          expect(degreeNote(degree, mask, root)).toBe(note)
        }
      }
    }
  })

  it('handles negative degrees (below the root of octave 0)', () => {
    expect(degreeNote(-1, SCALE_MASKS.major, C)).toBe(-1)
    expect(noteDegree(-1, SCALE_MASKS.major, C)).toBe(-1)
  })
})

describe('scaleSchema (48.1)', () => {
  it('takes a root 0-11 and a named scale or a mask', () => {
    expect(scaleSchema.parse({ root: 2, name: 'dorian' })).toEqual({ root: 2, name: 'dorian' })
    expect(scaleSchema.parse({ root: 0, mask: 0b101 })).toEqual({ root: 0, mask: 0b101 })
  })

  it('refuses a root outside 0-11, an empty or too-wide mask, an unknown name, both or neither', () => {
    for (const bad of [
      { root: 12, name: 'major' },
      { root: -1, name: 'major' },
      { root: 0.5, name: 'major' },
      { root: 0, mask: 0 },
      { root: 0, mask: 0x1000 },
      { root: 0, mask: 1.5 },
      { root: 0, name: 'ionian' },
      { root: 0, name: 'major', mask: 5 },
      { root: 0 },
      { root: 0, name: 'major', extra: 1 },
    ]) {
      expect(scaleSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('chord pads: the pad scale and a pad degree’s note (#164)', () => {
  it('is the Scale pill’s scale and root, or C major when it is chromatic', () => {
    expect(padScale({ root: 2, name: 'dorian' })).toEqual({ mask: SCALE_MASKS.dorian, root: 2 })
    expect(padScale({ root: 4, mask: 0b1000_1001 })).toEqual({ mask: 0b1000_1001, root: 4 })
    expect(padScale({ root: 7, name: 'chromatic' })).toEqual({ mask: SCALE_MASKS.major, root: 0 })
    expect(padScale({ root: 0, mask: CHROMATIC_MASK })).toEqual({
      mask: SCALE_MASKS.major,
      root: 0,
    })
  })

  it('degree 1 is the root in the typing octave (C4 = octave 4), 2 to 7 climb the scale', () => {
    const cMajor = { mask: SCALE_MASKS.major, root: C }
    expect([1, 2, 3, 4, 5, 6, 7].map((degree) => padDegreeNote(degree, 4, cMajor))).toEqual([
      60, 62, 64, 65, 67, 69, 71,
    ])
    const dMajor = { mask: SCALE_MASKS.major, root: D }
    expect(padDegreeNote(1, 4, dMajor)).toBe(62)
    expect(padDegreeNote(7, 4, dMajor)).toBe(73)
    expect(padDegreeNote(1, -1, cMajor)).toBe(0)
  })

  it('degree 8 is the octave above 1 in every scale, an eight-note one too', () => {
    expect(padDegreeNote(8, 4, { mask: SCALE_MASKS.major, root: C })).toBe(72)
    expect(padDegreeNote(8, 4, { mask: SCALE_MASKS.minorPentatonic, root: 9 })).toBe(81)
    // Diminished holds eight notes: its eighth degree is A♯, not the octave.
    expect(padDegreeNote(8, 4, { mask: SCALE_MASKS.diminished, root: C })).toBe(72)
  })

  it('wraps into the next octave in a scale of fewer than seven notes', () => {
    const pentatonic = { mask: SCALE_MASKS.majorPentatonic, root: C }
    expect([1, 2, 3, 4, 5, 6, 7].map((degree) => padDegreeNote(degree, 4, pentatonic))).toEqual([
      60, 62, 64, 67, 69, 72, 74,
    ])
  })

  it('in a user mask without the root, starts on its first note above the root, in the typing octave', () => {
    // C major without C: pad 1 is D4, never D0.
    const noRoot = { mask: SCALE_MASKS.major & ~1, root: C }
    expect([1, 2, 7, 8].map((degree) => padDegreeNote(degree, 4, noRoot))).toEqual([62, 64, 74, 74])
    expect(padDegreeNote(1, 4, { mask: 0b10, root: C })).toBe(61)
    expect(padDegreeNote(1, 3, { mask: 0b1_0001_0000, root: D })).toBe(54)
  })
})
