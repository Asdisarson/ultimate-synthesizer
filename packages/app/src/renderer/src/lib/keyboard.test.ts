import { describe, expect, it } from 'vitest'
import { isBlackKey, pianoKeys, typingLabels } from './keyboard.js'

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
