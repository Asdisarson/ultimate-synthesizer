import { describe, expect, it } from 'vitest'
import { DEFAULT_XONE_K2, normalizeXoneK2 } from './xone-k2.js'

describe('normalizeXoneK2', () => {
  it('is on, on channel 15, when nothing is saved', () => {
    expect(DEFAULT_XONE_K2).toEqual({ on: true, channel: 15 })
    expect(normalizeXoneK2(undefined)).toEqual(DEFAULT_XONE_K2)
    expect(normalizeXoneK2('yes')).toEqual(DEFAULT_XONE_K2)
  })

  it('keeps what it can read and defaults the rest', () => {
    expect(normalizeXoneK2({ on: false, channel: 3 })).toEqual({ on: false, channel: 3 })
    expect(normalizeXoneK2({ on: false, channel: 17 })).toEqual({ on: false, channel: 15 })
    expect(normalizeXoneK2({ on: 'no', channel: 1.5 })).toEqual(DEFAULT_XONE_K2)
    expect(normalizeXoneK2({ channel: 16, more: true })).toEqual({ on: true, channel: 16 })
  })
})
