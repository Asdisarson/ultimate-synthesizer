import { describe, expect, it } from 'vitest'
import { HeldNotes } from './held-notes.js'

describe('HeldNotes', () => {
  it('lists the notes held, each once, in pitch order', () => {
    const held = new HeldNotes()
    expect(held.notes()).toEqual([])
    held.press('KeyD', 64)
    held.press('KeyA', 60)
    held.press('KeyK', 72)
    held.press('KeyO', 72) // stand-in: two keys on one note
    expect(held.notes()).toEqual([60, 64, 72])
    held.release('KeyK')
    expect(held.notes()).toEqual([60, 64, 72])
    held.release('KeyO')
    held.clear()
    expect(held.notes()).toEqual([])
  })

  it('releases the note a key went down with', () => {
    const held = new HeldNotes()
    expect(held.press('KeyA', 60)).toEqual([])
    expect(held.release('KeyA')).toBe(60)
    expect(held.size).toBe(0)
  })

  it('releases nothing for a key it never saw go down', () => {
    const held = new HeldNotes()
    expect(held.release('KeyA')).toBeNull()
    held.press('KeyA', 60)
    expect(held.release('KeyS')).toBeNull()
    expect(held.release('KeyA')).toBe(60)
    expect(held.release('KeyA')).toBeNull()
  })

  it('keeps a note sounding while another key still holds it — the last key up releases it', () => {
    // K at octave 4 is 72; after X, A at octave 5 is 72 too.
    const held = new HeldNotes()
    held.press('KeyK', 72)
    expect(held.press('KeyA', 72)).toEqual([])
    expect(held.release('KeyK')).toBeNull()
    expect(held.release('KeyA')).toBe(72)
  })

  it('a key that goes down again without its keyup releases the note it held first', () => {
    const held = new HeldNotes()
    held.press('KeyA', 60)
    expect(held.press('KeyA', 72)).toEqual([60])
    expect(held.release('KeyA')).toBe(72)
  })

  it('a lost keyup does not release a note another key still holds', () => {
    const held = new HeldNotes()
    held.press('KeyK', 72)
    held.press('KeyA', 72)
    expect(held.press('KeyK', 84)).toEqual([])
    expect(held.release('KeyA')).toBe(72)
    expect(held.release('KeyK')).toBe(84)
  })

  it('after clear, a note played again is released by its own keyup (no count left behind)', () => {
    const held = new HeldNotes()
    held.press('KeyA', 60)
    held.clear()
    expect(held.press('KeyA', 60)).toEqual([])
    expect(held.release('KeyA')).toBe(60)
  })

  it('clear forgets every key, so their keyups release nothing', () => {
    const held = new HeldNotes()
    held.press('KeyA', 60)
    held.press('KeyS', 62)
    expect(held.size).toBe(2)
    held.clear()
    expect(held.size).toBe(0)
    expect(held.release('KeyA')).toBeNull()
    expect(held.release('KeyS')).toBeNull()
  })
})
