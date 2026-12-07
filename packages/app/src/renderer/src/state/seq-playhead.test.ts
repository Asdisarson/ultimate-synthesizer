import {
  type ClockState,
  emptyPattern,
  emptySeqSnapshot,
  type SeqState,
} from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPlayhead, NO_HEADS, POLL_MS } from './seq-playhead.js'

const clock = { bpm: 120, beat: 4, beatAtMs: 0, running: true } as ClockState

function position(steps: Record<string, number | null>, countingIn = false, beat = 1): SeqState {
  return {
    ...emptySeqSnapshot(),
    position: { countingIn, bar: 1, beat, steps },
  } as unknown as SeqState
}

describe('createPlayhead', () => {
  let nowMs = 0
  beforeEach(() => {
    vi.useFakeTimers()
    nowMs = 0
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function make(read: () => Promise<SeqState>) {
    return createPlayhead({
      read,
      clock: () => clock,
      now: () => nowMs,
      pattern: () => emptyPattern(),
    })
  }

  it('reads at once, then at most four times a second, and only while active', async () => {
    const read = vi.fn(async () => position({ fm: 0 }))
    const head = make(read)
    expect(read).not.toHaveBeenCalled()
    head.setActive(true)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(read.mock.calls.length).toBeLessThanOrEqual(5)
    head.setActive(false)
    const seen = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(read).toHaveBeenCalledTimes(seen)
    head.dispose()
  })

  it('carries a read forward on the beat grid between reads', async () => {
    const read = vi.fn(async () => position({ fm: 2 }))
    const head = make(read)
    head.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(head.heads.getState().steps.fm).toBe(2)
    // half a beat at 120 bpm is 250 ms: two 1/16 steps on, before the next read lands
    nowMs = 250
    vi.advanceTimersByTime(40)
    expect(head.heads.getState().steps.fm).toBe(4)
    head.dispose()
  })

  it('clears the heads when it goes off or the position is null', async () => {
    const read = vi.fn(async () => position({ fm: 1 }))
    const head = make(read)
    head.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(head.heads.getState().steps.fm).toBe(1)
    head.setActive(false)
    expect(head.heads.getState()).toBe(NO_HEADS)

    const stopped = vi.fn(async () => ({ ...emptySeqSnapshot(), position: null }) as SeqState)
    const other = make(stopped)
    other.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(other.heads.getState()).toBe(NO_HEADS)
    other.dispose()
  })

  it('shows the count-in click', async () => {
    const head = make(async () => position({}, true, 2))
    head.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(head.heads.getState()).toMatchObject({ countingIn: true, countBeat: 2 })
    head.dispose()
  })

  it('survives a failed read and does not stack reads', async () => {
    let calls = 0
    const head = make(() => {
      calls += 1
      return calls === 1 ? Promise.reject(new Error('off')) : new Promise<SeqState>(() => {})
    })
    head.setActive(true)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(calls).toBe(2)
    head.dispose()
  })

  it('stops reading while the page is hidden and resumes when it shows', async () => {
    let hidden = false
    let notify = () => {}
    const read = vi.fn(async () => position({ fm: 0 }))
    const head = createPlayhead({
      read,
      clock: () => clock,
      now: () => nowMs,
      pattern: () => emptyPattern(),
      visibility: {
        hidden: () => hidden,
        onChange: (listener) => {
          notify = listener
          return () => {}
        },
      },
    })
    head.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    const first = read.mock.calls.length
    hidden = true
    notify()
    expect(head.heads.getState()).toBe(NO_HEADS)
    await vi.advanceTimersByTimeAsync(POLL_MS * 4)
    expect(read).toHaveBeenCalledTimes(first)
    hidden = false
    notify()
    await vi.advanceTimersByTimeAsync(0)
    expect(read.mock.calls.length).toBeGreaterThan(first)
    head.dispose()
  })
})
