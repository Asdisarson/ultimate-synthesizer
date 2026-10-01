import { describe, expect, it } from 'vitest'
import { isPinnedToBottom, mergeSeed } from './post-log.js'

describe('mergeSeed', () => {
  it.each([
    { name: 'seed only', seed: ['a', 'b'], live: [], want: ['a', 'b'] },
    { name: 'live only (empty history)', seed: [], live: ['x'], want: ['x'] },
    {
      name: 'live lines that arrived first are kept after the history',
      seed: ['a', 'b', 'c'],
      live: ['d', 'e'],
      want: ['a', 'b', 'c', 'd', 'e'],
    },
    {
      name: "live lines already in the seed's tail are not doubled",
      seed: ['a', 'b', 'c'],
      live: ['b', 'c', 'd'],
      want: ['a', 'b', 'c', 'd'],
    },
    {
      name: 'live fully covers a short seed',
      seed: ['a', 'b'],
      live: ['a', 'b', 'c'],
      want: ['a', 'b', 'c'],
    },
    {
      name: 'repeated lines merge on the longest overlap',
      seed: ['x', 'y', 'x', 'y'],
      live: ['x', 'y', 'z'],
      want: ['x', 'y', 'x', 'y', 'z'],
    },
  ])('$name', ({ seed, live, want }) => {
    expect(mergeSeed(seed, live)).toEqual(want)
  })
})

describe('isPinnedToBottom', () => {
  it('is pinned when scrolled to the end', () => {
    expect(isPinnedToBottom({ scrollTop: 800, scrollHeight: 1000, clientHeight: 200 })).toBe(true)
  })

  it('tolerates a few pixels short of the end (fractional scroll offsets)', () => {
    expect(isPinnedToBottom({ scrollTop: 795.5, scrollHeight: 1000, clientHeight: 200 })).toBe(true)
  })

  it('is not pinned once the user scrolled up', () => {
    expect(isPinnedToBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 200 })).toBe(false)
  })

  it('is pinned when the content does not overflow', () => {
    expect(isPinnedToBottom({ scrollTop: 0, scrollHeight: 100, clientHeight: 200 })).toBe(true)
  })
})
