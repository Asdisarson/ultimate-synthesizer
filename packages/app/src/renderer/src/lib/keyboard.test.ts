import { SCALE_NAMES, type Scale, type ScaleName } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  edgeNotes,
  isBlackKey,
  keyLabel,
  keyState,
  litNotes,
  PRESS_VELOCITY_MAX,
  PRESS_VELOCITY_MIN,
  pianoKeys,
  pressVelocity,
  scaleKeyMark,
  typingLabels,
} from './keyboard.js'

describe('isBlackKey', () => {
  it('knows the five black keys of an octave', () => {
    const blacks = Array.from({ length: 12 }, (_, i) => 60 + i).filter(isBlackKey)
    expect(blacks).toEqual([61, 63, 66, 68, 70])
  })
})

describe('pianoKeys', () => {
  const keys = pianoKeys(48, 84) // C3..C6

  it('lists every note in the range', () => {
    expect(keys).toHaveLength(37)
    expect(keys.filter((k) => !k.black)).toHaveLength(22)
    expect(keys.filter((k) => k.black)).toHaveLength(15)
  })

  it('numbers white keys left to right', () => {
    const whites = keys.filter((k) => !k.black)
    expect(whites.map((k) => k.x)).toEqual(whites.map((_, i) => i))
  })

  it('centres each black key on the boundary after its white neighbour', () => {
    const cSharp = keys.find((k) => k.midi === 49)
    const dSharp = keys.find((k) => k.midi === 51)
    expect(cSharp?.x).toBe(1)
    expect(dSharp?.x).toBe(2)
    expect(keys.find((k) => k.midi === 54)?.x).toBe(4) // F♯ sits after F (index 3)
  })

  it('reports the white-key count for layout', () => {
    expect(pianoKeys(60, 60)).toEqual([{ midi: 60, black: false, x: 0 }])
  })
})

describe('typingLabels', () => {
  it('puts A on C of the typing octave (C4 = 60) and ; seventeen keys up', () => {
    const labels = typingLabels(4)
    expect(labels.get(60)).toBe('A')
    expect(labels.get(61)).toBe('W')
    expect(labels.get(62)).toBe('S')
    expect(labels.get(72)).toBe('K')
    expect(labels.get(76)).toBe(';')
    expect(labels.size).toBe(17)
  })

  it('moves with the octave', () => {
    expect(typingLabels(3).get(48)).toBe('A')
  })
})

/** A French AZERTY layout's map for the keys typing reads (what getLayoutMap gives, lower case). */
const AZERTY: Readonly<Record<string, string>> = {
  KeyA: 'q',
  KeyW: 'z',
  KeyS: 's',
  KeyZ: 'w',
  KeyX: 'x',
  Semicolon: 'm',
}

describe('keyLabel', () => {
  it('names a key by what the layout types there, upper-cased', () => {
    expect(keyLabel('KeyA', AZERTY)).toBe('Q')
    expect(keyLabel('Semicolon', AZERTY)).toBe('M')
    expect(keyLabel('Semicolon', { Semicolon: 'æ' })).toBe('Æ') // Icelandic
  })

  it('falls back to the US label with no layout, a code the layout lacks, or a value that is not one character', () => {
    expect(keyLabel('KeyA', null)).toBe('A')
    expect(keyLabel('KeyD', AZERTY)).toBe('D')
    expect(keyLabel('Semicolon', null)).toBe(';')
    expect(keyLabel('KeyA', { KeyA: '' })).toBe('A')
    expect(keyLabel('KeyA', { KeyA: ' ' })).toBe('A')
    expect(keyLabel('KeyA', { KeyA: 'Dead' })).toBe('A')
    expect(keyLabel('KeyZ', null)).toBe('Z')
    expect(keyLabel('KeyX', null)).toBe('X')
  })
})

describe('typingLabels with a layout', () => {
  it("labels each note with the layout's character for the key that plays it", () => {
    const labels = typingLabels(4, AZERTY)
    expect(labels.get(60)).toBe('Q')
    expect(labels.get(61)).toBe('Z')
    expect(labels.get(62)).toBe('S')
    expect(labels.get(76)).toBe('M')
    expect(labels.get(64)).toBe('D') // not in the map: US
  })
})

describe('typingLabels per typing layout (#166)', () => {
  it('Piano, given by name, labels as before', () => {
    expect(typingLabels(4, null, 'piano')).toEqual(typingLabels(4))
  })

  it('Wicki-Hayden: the A row on the whole tones from C, the Q row on the odd notes from F', () => {
    const labels = typingLabels(4, null, 'wicki')
    expect([60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80].map((note) => labels.get(note))).toEqual([
      ...'ASDFGHJKL;',
      "'",
    ])
    expect(
      [65, 67, 69, 71, 73, 75, 77, 79, 81, 83, 85, 87].map((note) => labels.get(note)).join(''),
    ).toBe('QWERTYUIOP[]')
    // No key plays C♯4, D♯4, or the whole tones past the A row's end.
    for (const note of [61, 63, 82, 84, 86]) expect(labels.has(note)).toBe(false)
    expect(labels.size).toBe(23)
  })

  it('fourths: a note two keys play shows the A-row key; past the A row, the Q row', () => {
    const labels = typingLabels(4, null, 'fourths')
    expect(Array.from({ length: 17 }, (_, i) => labels.get(60 + i)).join('')).toBe(
      "ASDFGHJKL;'UIOP[]",
    )
    expect(labels.size).toBe(17)
  })

  it('names each key by what the user’s own keyboard types there', () => {
    const labels = typingLabels(4, { KeyW: 'z', BracketLeft: 'ð', Quote: 'æ' }, 'wicki')
    expect(labels.get(67)).toBe('Z')
    expect(labels.get(85)).toBe('Ð')
    expect(labels.get(80)).toBe('Æ')
  })

  it('labels the new keys by their US letters with no layout', () => {
    expect(
      ['KeyQ', 'KeyR', 'KeyI', 'Quote', 'BracketLeft', 'BracketRight'].map((code) =>
        keyLabel(code, null),
      ),
    ).toEqual(['Q', 'R', 'I', "'", '[', ']'])
  })
})

describe('litNotes', () => {
  it("adds the window's own held notes to main's, held over sustained", () => {
    const main = { held: [64], sustained: [60, 67] }
    expect(litNotes(main, [60, 72])).toEqual({ held: [60, 64, 72], sustained: [67] })
  })

  it("hands back main's own value while the window holds nothing new", () => {
    const main = { held: [60], sustained: [62] }
    expect(litNotes(main, [])).toBe(main)
    expect(litNotes(main, [60])).toBe(main)
  })
})

describe('edgeNotes', () => {
  it('reports nothing while every lit note is on the strip', () => {
    expect(edgeNotes({ held: [36, 96], sustained: [60] }, 36, 96)).toEqual({
      below: null,
      above: null,
    })
  })

  it('reports the notes past each end — held if any of them is held, else sustained', () => {
    expect(edgeNotes({ held: [24, 120], sustained: [30, 100] }, 36, 96)).toEqual({
      below: { state: 'held', notes: [24, 30] },
      above: { state: 'held', notes: [100, 120] },
    })
    expect(edgeNotes({ held: [60], sustained: [35, 97] }, 36, 96)).toEqual({
      below: { state: 'sustained', notes: [35] },
      above: { state: 'sustained', notes: [97] },
    })
  })
})

describe('scaleKeyMark (48.8)', () => {
  /** The strip's range, C2–C7. */
  const STRIP = Array.from({ length: 61 }, (_, i) => 36 + i)
  const outOf = (scale: Scale) =>
    STRIP.filter((midi) => scaleKeyMark(midi, scale)?.inScale === false)
  const rootsOf = (scale: Scale) => STRIP.filter((midi) => scaleKeyMark(midi, scale)?.root)

  it('marks nothing under chromatic, named or as a full user mask: the strip looks as it does today', () => {
    for (let root = 0; root < 12; root++) {
      for (const midi of STRIP) {
        expect(scaleKeyMark(midi, { root, name: 'chromatic' })).toBeNull()
        expect(scaleKeyMark(midi, { root, mask: 0xfff })).toBeNull()
      }
    }
  })

  it('shades the out-of-scale keys of D major and marks every D', () => {
    const scale: Scale = { root: 2, name: 'major' }
    // C, D♯, F, G♯, A♯ in each octave, and the top C7.
    expect(outOf(scale)).toEqual([
      36, 39, 41, 44, 46, 48, 51, 53, 56, 58, 60, 63, 65, 68, 70, 72, 75, 77, 80, 82, 84, 87, 89,
      92, 94, 96,
    ])
    expect(rootsOf(scale)).toEqual([38, 50, 62, 74, 86])
    expect(scaleKeyMark(62, scale)).toEqual({ inScale: true, root: true })
    expect(scaleKeyMark(61, scale)).toEqual({ inScale: true, root: false }) // C♯
    expect(scaleKeyMark(60, scale)).toEqual({ inScale: false, root: false }) // C
  })

  // In-scale pitch classes above C for every named scale, written out (not derived from the mask).
  const IN_SCALE: Readonly<Record<Exclude<ScaleName, 'chromatic'>, readonly number[]>> = {
    major: [0, 2, 4, 5, 7, 9, 11],
    naturalMinor: [0, 2, 3, 5, 7, 8, 10],
    harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
    melodicMinor: [0, 2, 3, 5, 7, 9, 11],
    dorian: [0, 2, 3, 5, 7, 9, 10],
    phrygian: [0, 1, 3, 5, 7, 8, 10],
    lydian: [0, 2, 4, 6, 7, 9, 11],
    mixolydian: [0, 2, 4, 5, 7, 9, 10],
    locrian: [0, 1, 3, 5, 6, 8, 10],
    majorPentatonic: [0, 2, 4, 7, 9],
    minorPentatonic: [0, 3, 5, 7, 10],
    blues: [0, 3, 5, 6, 7, 10],
    wholeTone: [0, 2, 4, 6, 8, 10],
    diminished: [0, 1, 3, 4, 6, 7, 9, 10],
  }

  it('covers every named scale', () => {
    expect([...Object.keys(IN_SCALE), 'chromatic'].sort()).toEqual([...SCALE_NAMES].sort())
  })

  it.each(Object.entries(IN_SCALE))(
    '%s: in scale exactly on its notes above the root, root marked once per octave, at every root',
    (name, semitones) => {
      for (let root = 0; root < 12; root++) {
        const scale = { root, name } as Scale
        for (const midi of STRIP) {
          const fromRoot = (((midi - root) % 12) + 12) % 12
          expect(scaleKeyMark(midi, scale)).toEqual({
            inScale: semitones.includes(fromRoot),
            root: fromRoot === 0,
          })
        }
        const roots = rootsOf(scale)
        expect(roots.length).toBeGreaterThanOrEqual(5)
        expect(roots.every((midi) => (midi - root) % 12 === 0)).toBe(true)
      }
    },
  )

  it('reads a user mask from its root: bit i is the semitone i above it', () => {
    // E with the 0, 3, 7 bits (an E minor triad's notes): E, G, B.
    const scale: Scale = { root: 4, mask: 0b0000_1000_1001 }
    const inOctave = Array.from({ length: 12 }, (_, i) => 60 + i).filter(
      (midi) => scaleKeyMark(midi, scale)?.inScale,
    )
    expect(inOctave).toEqual([64, 67, 71])
    expect(rootsOf(scale)).toEqual([40, 52, 64, 76, 88])
  })

  it('still marks the root of a mask that leaves it out, shaded as out of scale', () => {
    const scale: Scale = { root: 0, mask: 0b0000_1000_0100 } // D and G only
    expect(scaleKeyMark(60, scale)).toEqual({ inScale: false, root: true })
    expect(scaleKeyMark(62, scale)).toEqual({ inScale: true, root: false })
    expect(rootsOf(scale)).toEqual([36, 48, 60, 72, 84, 96])
  })
})

describe('keyState (#165)', () => {
  const lit = { held: [60, 62], sustained: [64] }
  it('a note Hold keeps shows its own state, over held and sustained', () => {
    expect(keyState(60, lit, [60, 64])).toBe('hold')
    expect(keyState(64, lit, [60, 64])).toBe('hold')
  })

  it('otherwise held, then sustained, then unlit', () => {
    expect(keyState(62, lit, [60])).toBe('held')
    expect(keyState(64, lit, [])).toBe('sustained')
    expect(keyState(65, lit, [])).toBeUndefined()
  })
})

describe('keyLabel for Hold and tap (#165)', () => {
  it('names backslash and backquote on US without a layout, and follows a layout', () => {
    expect(keyLabel('Backslash', null)).toBe('\\')
    expect(keyLabel('Backquote', null)).toBe('`')
    expect(keyLabel('Backslash', { Backslash: "'" })).toBe("'")
  })
})

describe('pressVelocity (#167)', () => {
  const box = { top: 100, height: 80 }

  it('is 127 at the bottom of the key and 20 at its top', () => {
    expect(PRESS_VELOCITY_MAX).toBe(127)
    expect(PRESS_VELOCITY_MIN).toBe(20)
    expect(pressVelocity(180, box)).toBe(127)
    expect(pressVelocity(100, box)).toBe(20)
  })

  it('is linear in between, rounded', () => {
    // Halfway: 20 + 107 / 2 = 73.5, rounded up.
    expect(pressVelocity(140, box)).toBe(74)
    // A quarter down: 20 + 26.75.
    expect(pressVelocity(120, box)).toBe(47)
    expect(pressVelocity(160, box)).toBe(100)
  })

  it('uses the pressed key’s own box: the same height on a shorter black key is louder', () => {
    const black = { top: 100, height: 48 }
    expect(pressVelocity(140, black)).toBeGreaterThan(pressVelocity(140, box))
    expect(pressVelocity(148, black)).toBe(127)
  })

  it('clamps a pointer past either edge (a captured drag can leave the key)', () => {
    expect(pressVelocity(400, box)).toBe(127)
    expect(pressVelocity(-50, box)).toBe(20)
  })

  it('a key with no height plays at the loudest, never NaN', () => {
    expect(pressVelocity(100, { top: 100, height: 0 })).toBe(127)
  })
})
