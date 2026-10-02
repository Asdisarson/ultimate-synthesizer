import { describe, expect, it } from 'vitest'
import { isPinnedToBottom } from './post-log.js'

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
