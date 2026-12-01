import { describe, expect, it } from 'vitest'
import { chordName, heldReadout } from './chords.js'

describe('chordName (#217)', () => {
  it('names triads, sevenths, sixths and suspended chords in root position', () => {
    expect(chordName([60, 64, 67])).toBe('C major')
    expect(chordName([57, 60, 64])).toBe('A minor')
    expect(chordName([59, 62, 65])).toBe('B diminished')
    expect(chordName([60, 64, 68])).toBe('C augmented')
    expect(chordName([55, 59, 62, 65])).toBe('G 7')
    expect(chordName([57, 60, 64, 67])).toBe('A minor 7')
    expect(chordName([60, 64, 67, 71])).toBe('C major 7')
    expect(chordName([62, 64, 69])).toBe('D sus2')
    expect(chordName([62, 67, 69])).toBe('D sus4')
    expect(chordName([48, 55])).toBe('C 5')
  })

  it('names an inversion by its root and its bass, and doubled octaves change nothing', () => {
    expect(chordName([64, 67, 72])).toBe('C major/E')
    expect(chordName([59, 62, 67, 77])).toBe('G 7/B')
    expect(chordName([48, 60, 64, 67, 72, 76])).toBe('C major')
  })

  it('of two readings prefers the one rooted on the bass', () => {
    // C E G A: C 6 with C in the bass, A minor 7 with A in the bass.
    expect(chordName([60, 64, 67, 69])).toBe('C 6')
    expect(chordName([57, 60, 64, 67])).toBe('A minor 7')
  })

  it('says nothing for one note, an octave, or a cluster it does not know', () => {
    expect(chordName([])).toBeNull()
    expect(chordName([60])).toBeNull()
    expect(chordName([60, 72])).toBeNull()
    expect(chordName([60, 61, 62])).toBeNull()
  })
})

describe('heldReadout (#217)', () => {
  it('spells the notes low to high, each once, then the chord', () => {
    expect(heldReadout([67, 60, 64, 60])).toBe('C4 E4 G4 · C major')
    expect(heldReadout([60])).toBe('C4')
    expect(heldReadout([])).toBe('')
  })

  it('counts the notes past the sixth', () => {
    expect(heldReadout([48, 52, 55, 60, 64, 67, 72, 76])).toBe('C3 E3 G3 C4 E4 G4 +2 · C major')
  })
})
