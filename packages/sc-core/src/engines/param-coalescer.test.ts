import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ParamCoalescer } from './param-coalescer.js'

describe('ParamCoalescer', () => {
  let sends: { at: number; params: Record<string, number> }[]
  let coalescer: ParamCoalescer

  beforeEach(() => {
    vi.useFakeTimers()
    sends = []
    coalescer = new ParamCoalescer((params) => sends.push({ at: Date.now(), params }))
  })

  afterEach(() => {
    coalescer.dispose()
    vi.useRealTimers()
  })

  it('sends the first change immediately', () => {
    coalescer.set({ cutoff: 1200 })
    expect(sends.map((s) => s.params)).toEqual([{ cutoff: 1200 }])
  })

  it('merges changes inside the window into one send at its end, last write per key winning', () => {
    coalescer.set({ cutoff: 100 })
    coalescer.set({ cutoff: 200 })
    coalescer.set({ res: 0.5 })
    coalescer.set({ cutoff: 300 })
    vi.advanceTimersByTime(15)
    expect(sends).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sends.map((s) => s.params)).toEqual([{ cutoff: 100 }, { cutoff: 300, res: 0.5 }])
  })

  it('is immediate again once a window passes with nothing pending', () => {
    coalescer.set({ cutoff: 100 })
    vi.advanceTimersByTime(40)
    coalescer.set({ cutoff: 200 })
    expect(sends.map((s) => s.params)).toEqual([{ cutoff: 100 }, { cutoff: 200 }])
  })

  it('holds a 1000-change knob storm over 100 ms to at most 8 sends, ending on the last value', () => {
    let value = 0
    for (let ms = 0; ms < 100; ms++) {
      for (let i = 0; i < 10; i++) coalescer.set({ cutoff: value++ })
      vi.advanceTimersByTime(1)
    }
    vi.advanceTimersByTime(100)

    expect(value).toBe(1000)
    expect(sends.length).toBeLessThanOrEqual(8)
    expect(sends[0]?.params).toEqual({ cutoff: 0 })
    expect(sends.at(-1)?.params).toEqual({ cutoff: 999 })
    for (let i = 1; i < sends.length; i++) {
      expect((sends[i]?.at ?? 0) - (sends[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(16)
    }
  })

  it('ignores an empty change', () => {
    coalescer.set({})
    expect(sends).toEqual([])
  })

  it('dispose drops the pending change and stops the window timer', () => {
    coalescer.set({ cutoff: 100 })
    coalescer.set({ cutoff: 200 })
    coalescer.dispose()
    vi.advanceTimersByTime(100)
    expect(sends.map((s) => s.params)).toEqual([{ cutoff: 100 }])
    expect(vi.getTimerCount()).toBe(0)
  })
})
