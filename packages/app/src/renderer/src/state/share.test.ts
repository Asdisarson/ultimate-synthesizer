import { describe, expect, it } from 'vitest'
import { shareEqual } from './share.js'

describe('shareEqual', () => {
  it('hands back the previous value, by reference, when the next one is deep-equal', () => {
    const prev = { a: 1, nested: { list: [1, 2, { x: 'y' }] }, none: null }
    const next = { a: 1, nested: { list: [1, 2, { x: 'y' }] }, none: null }
    expect(shareEqual(prev, next)).toBe(prev)
  })

  it('builds a new value where something changed, keeping every unchanged branch by reference', () => {
    const prev = {
      fm: { index: 2, ratio: 1 },
      subtractive: { cutoff: 800 },
      voices: [{ note: 60 }],
    }
    const next = {
      fm: { index: 2, ratio: 1 },
      subtractive: { cutoff: 900 },
      voices: [{ note: 60 }],
    }

    const shared = shareEqual(prev, next)

    expect(shared).toEqual(next)
    expect(shared).not.toBe(prev)
    expect(shared.fm).toBe(prev.fm)
    expect(shared.voices).toBe(prev.voices)
    expect(shared.subtractive).not.toBe(prev.subtractive)
  })

  it('treats an added or removed key as a change', () => {
    const prev: Record<string, number> = { a: 1 }
    expect(shareEqual(prev, { a: 1, b: 2 })).toEqual({ a: 1, b: 2 })
    expect(shareEqual(prev, { a: 1, b: 2 })).not.toBe(prev)
    expect(shareEqual({ a: 1, b: 2 } as Record<string, number>, prev)).toEqual({ a: 1 })
    // A key whose value is undefined is still a key the other side lacks.
    const withUndefined: Record<string, number | undefined> = { a: 1, b: undefined }
    expect(shareEqual(withUndefined, { a: 1, c: undefined })).not.toBe(withUndefined)
  })

  it('treats a longer or shorter array as a change, and keeps the shared items', () => {
    const item = { note: 60 }
    const prev = [item]
    const longer = shareEqual(prev, [{ note: 60 }, { note: 64 }])
    expect(longer).toEqual([{ note: 60 }, { note: 64 }])
    expect(longer[0]).toBe(item)
    expect(shareEqual([item, { note: 64 }], [{ note: 60 }])).toEqual([{ note: 60 }])
  })

  it('takes the next value when the shapes differ (null, primitives, array vs object)', () => {
    const next = { a: 1 }
    expect(shareEqual<unknown>(null, next)).toBe(next)
    expect(shareEqual<unknown>(next, null)).toBeNull()
    expect(shareEqual<unknown>([1], { 0: 1 })).toEqual({ 0: 1 })
    expect(shareEqual<unknown>(1, 2)).toBe(2)
    expect(shareEqual(Number.NaN, Number.NaN)).toBeNaN()
  })
})
