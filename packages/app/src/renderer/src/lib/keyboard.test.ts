import { describe, expect, it } from 'vitest'
import { edgeNotes, isBlackKey, keyLabel, litNotes, pianoKeys, typingLabels } from './keyboard.js'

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
