import { describe, expect, it, vi } from 'vitest'
import { FakeFrames } from './fake-frames.js'
import { FrameCoalescer } from './frame-coalescer.js'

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
