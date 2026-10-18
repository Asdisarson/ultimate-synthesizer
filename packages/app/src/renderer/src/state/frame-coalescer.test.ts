import { describe, expect, it, vi } from 'vitest'
import { FakeFrames } from './fake-frames.js'
import { FRAME_TIMEOUT_MS, FrameCoalescer, frameOrTimeout } from './frame-coalescer.js'

function setup() {
  const frames = new FakeFrames()
  const batches: Array<Record<string, number>> = []
  const coalescer = new FrameCoalescer<number>(
    (batch) => batches.push(Object.fromEntries(batch)),
    frames,
  )
  return { frames, batches, coalescer }
}

describe('FrameCoalescer', () => {
  it('sends nothing until the frame, then one batch with each key’s last value', () => {
    const { frames, batches, coalescer } = setup()
    coalescer.set('subtractive.cutoff', 500)
    coalescer.set('subtractive.cutoff', 700)
    coalescer.set('subtractive.res', 0.2)
    coalescer.set('subtractive.cutoff', 900)
    expect(batches).toEqual([])

    frames.frame()

    expect(batches).toEqual([{ 'subtractive.cutoff': 900, 'subtractive.res': 0.2 }])
  })

  it('asks for one frame however many values arrive before it', () => {
    const { frames, coalescer } = setup()
    const request = vi.spyOn(frames, 'request')
    for (let value = 0; value < 50; value++) coalescer.set('fm.index', value)
    expect(request).toHaveBeenCalledOnce()
  })

  it('starts a new batch after each frame: one send per frame while a drag goes on', () => {
    const { frames, batches, coalescer } = setup()
    coalescer.set('fm.index', 1)
    frames.frame()
    coalescer.set('fm.index', 2)
    coalescer.set('fm.index', 3)
    frames.frame()
    frames.frame() // nothing new: no batch
    expect(batches).toEqual([{ 'fm.index': 1 }, { 'fm.index': 3 }])
    expect(frames.pending.size).toBe(0)
  })

  it('flush sends what waits at once and cancels its frame (a drag released)', () => {
    const { frames, batches, coalescer } = setup()
    coalescer.set('fm.index', 4)
    coalescer.flush()
    expect(batches).toEqual([{ 'fm.index': 4 }])
    expect(frames.pending.size).toBe(0)
    coalescer.flush() // nothing waits: nothing sent
    expect(batches).toHaveLength(1)
  })

  it('dispose drops what waits and cancels its frame', () => {
    const { frames, batches, coalescer } = setup()
    coalescer.set('fm.index', 4)
    coalescer.dispose()
    frames.frame()
    expect(batches).toEqual([])
    expect(frames.pending.size).toBe(0)
  })

  it('a value set while its batch is being sent waits for the next frame', () => {
    const frames = new FakeFrames()
    const batches: Array<Record<string, number>> = []
    const coalescer: FrameCoalescer<number> = new FrameCoalescer<number>((batch) => {
      batches.push(Object.fromEntries(batch))
      if (batches.length === 1) coalescer.set('fm.index', 99)
    }, frames)
    coalescer.set('fm.index', 1)
    frames.frame()
    expect(batches).toEqual([{ 'fm.index': 1 }])
    frames.frame()
    expect(batches).toEqual([{ 'fm.index': 1 }, { 'fm.index': 99 }])
  })
})

// A hidden or occluded window gets no animation frames at all, so a frame
// clock alone would keep an edit from ever reaching main (#27).
describe('frameOrTimeout', () => {
  function setupClocks() {
    const frames = new FakeFrames()
    const timers = new FakeFrames()
    const delays: number[] = []
    const clock = frameOrTimeout(frames, {
      request: (callback, ms) => {
        delays.push(ms)
        return timers.request(callback)
      },
      cancel: (handle) => timers.cancel(handle),
    })
    return { frames, timers, delays, clock }
  }

  it('runs the callback once, on the next frame, and drops the timer', () => {
    const { frames, timers, delays, clock } = setupClocks()
    const callback = vi.fn()
    clock.request(callback)
    expect(delays).toEqual([FRAME_TIMEOUT_MS])
    frames.frame()
    expect(callback).toHaveBeenCalledOnce()
    expect(timers.pending.size).toBe(0)
    timers.frame()
    expect(callback).toHaveBeenCalledOnce()
  })

  it('runs it on the timer when no frame comes (a hidden window), and drops the frame', () => {
    const { frames, timers, clock } = setupClocks()
    const callback = vi.fn()
    clock.request(callback)
    timers.frame()
    expect(callback).toHaveBeenCalledOnce()
    expect(frames.pending.size).toBe(0)
  })

  it('cancel drops both', () => {
    const { frames, timers, clock } = setupClocks()
    const callback = vi.fn()
    clock.cancel(clock.request(callback))
    frames.frame()
    timers.frame()
    expect(callback).not.toHaveBeenCalled()
    expect(frames.pending.size + timers.pending.size).toBe(0)
  })

  it('drives a coalescer that still sends when the window gets no frames', () => {
    const { timers, clock } = setupClocks()
    const batches: Array<Record<string, number>> = []
    const coalescer = new FrameCoalescer<number>((b) => batches.push(Object.fromEntries(b)), clock)
    coalescer.set('physical.model', 2)
    timers.frame()
    expect(batches).toEqual([{ 'physical.model': 2 }])
  })
})
