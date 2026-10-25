import { describe, expect, it } from 'vitest'
import {
  BlockAllocator,
  BufnumAllocator,
  createNodeIdAllocator,
  createVoiceNodeIdAllocator,
  MonotonicAllocator,
  NODE_ID_BASE,
} from './allocators.js'

describe('BlockAllocator', () => {
  it('allocates monotonically from the block start', () => {
    const alloc = new BlockAllocator(100, 105)
    expect([alloc.alloc(), alloc.alloc(), alloc.alloc()]).toEqual([100, 101, 102])
  })

  it('reuses freed ids before advancing', () => {
    const alloc = new BlockAllocator(100, 105)
    const a = alloc.alloc()
    alloc.alloc()
    alloc.free(a)
    expect(alloc.alloc()).toBe(a)
  })

  it('throws when exhausted', () => {
    const alloc = new BlockAllocator(1, 2)
    alloc.alloc()
    alloc.alloc()
    expect(() => alloc.alloc()).toThrow(/exhausted/)
  })

  it('rejects out-of-range frees', () => {
    const alloc = new BlockAllocator(10, 20)
    expect(() => alloc.free(5)).toThrow(/outside/)
  })

  it('ignores double-free of the same id', () => {
    const alloc = new BlockAllocator(10, 20)
    const id = alloc.alloc()
    alloc.free(id)
    alloc.free(id)
    expect(alloc.alloc()).toBe(id)
    expect(alloc.alloc()).toBe(11)
  })
})

describe('node id allocator', () => {
  it('starts far above sclang default ranges so the two clients cannot collide', () => {
    const alloc = createNodeIdAllocator()
    expect(alloc.alloc()).toBe(NODE_ID_BASE)
    expect(NODE_ID_BASE).toBeGreaterThan(2 ** 26)
  })
})

describe('MonotonicAllocator', () => {
  it('counts up from the start and never hands an id out twice', () => {
    const alloc = new MonotonicAllocator(100, 1000)
    expect([alloc.alloc(), alloc.alloc(), alloc.alloc()]).toEqual([100, 101, 102])
  })

  it('throws when exhausted', () => {
    const alloc = new MonotonicAllocator(5, 6)
    alloc.alloc()
    alloc.alloc()
    expect(() => alloc.alloc()).toThrow(/exhausted/)
  })

  it('rejects an empty range', () => {
    expect(() => new MonotonicAllocator(10, 10)).toThrow(/invalid/)
  })
})

describe('voice node id allocator', () => {
  it('hands out ids above every id the ad-hoc (LIFO-reusing) allocator can return', () => {
    const adHoc = createNodeIdAllocator()
    const voices = createVoiceNodeIdAllocator()
    const first = voices.alloc()
    expect(first).toBeGreaterThan(adHoc.end)
    expect(voices.alloc()).toBe(first + 1)
  })

  it('stays inside the 32-bit signed node id space', () => {
    expect(createVoiceNodeIdAllocator().end).toBeLessThanOrEqual(2_147_483_647)
  })
})

describe('BufnumAllocator', () => {
  it('starts at 256 — sclang (client 0) owns bufnums 0–255', () => {
    const bufs = new BufnumAllocator()
    expect([bufs.alloc(), bufs.alloc()]).toEqual([256, 257])
  })

  it('allocates contiguous blocks (VOsc reads consecutive bufnums)', () => {
    const bufs = new BufnumAllocator()
    expect(bufs.alloc(8)).toBe(256)
    expect(bufs.alloc()).toBe(264)
  })

  it('frees a whole block by its base and refills the hole first-fit', () => {
    const bufs = new BufnumAllocator()
    expect(bufs.alloc(8)).toBe(256)
    expect(bufs.alloc()).toBe(264)
    bufs.free(256)
    expect(bufs.alloc(8)).toBe(256)
  })

  it('skips holes too small for the requested block', () => {
    const bufs = new BufnumAllocator()
    expect(bufs.alloc(2)).toBe(256)
    expect(bufs.alloc()).toBe(258)
    bufs.free(256)
    expect(bufs.alloc(3)).toBe(259)
    expect(bufs.alloc(2)).toBe(256)
  })

  it('merges adjacent freed blocks into one hole', () => {
    const bufs = new BufnumAllocator()
    expect([bufs.alloc(), bufs.alloc(), bufs.alloc()]).toEqual([256, 257, 258])
    bufs.free(256)
    bufs.free(257)
    expect(bufs.alloc(2)).toBe(256)
  })

  it('ends at 1023 (scsynth default numBuffers 1024) and throws when exhausted', () => {
    const bufs = new BufnumAllocator()
    expect(bufs.alloc(768)).toBe(256)
    expect(() => bufs.alloc()).toThrow(/exhausted/)
    expect(() => new BufnumAllocator().alloc(769)).toThrow(/exhausted/)
  })

  it('reset frees everything (a new scsynth generation has no buffers)', () => {
    const bufs = new BufnumAllocator()
    bufs.alloc(100)
    bufs.reset()
    expect(bufs.alloc()).toBe(256)
  })

  it('ignores a free of a bufnum that is not an allocated block base', () => {
    const bufs = new BufnumAllocator()
    expect(bufs.alloc(4)).toBe(256)
    bufs.free(300)
    bufs.free(257)
    expect(bufs.alloc()).toBe(260)
  })

  it('rejects out-of-range frees and non-positive or fractional block sizes', () => {
    const bufs = new BufnumAllocator()
    expect(() => bufs.free(12)).toThrow(/outside/)
    expect(() => bufs.alloc(0)).toThrow(/count/)
    expect(() => bufs.alloc(1.5)).toThrow(/count/)
  })

  describe('views (one scsynth’s bufnums shared by racks in turn, #19)', () => {
    it('allocate in the shared set: a view never takes a block another view still holds', () => {
      const scsynth = new BufnumAllocator()
      const first = scsynth.view()
      expect(first.alloc(9)).toBe(256)
      const second = scsynth.view()
      expect(second.alloc()).toBe(265)
      expect(scsynth.blocks()).toEqual([
        { base: 256, count: 9 },
        { base: 265, count: 1 },
      ])
    })

    it('list and free only their own blocks; a free in the view frees it in the set', () => {
      const scsynth = new BufnumAllocator()
      const first = scsynth.view()
      const second = scsynth.view()
      first.alloc(2)
      second.alloc()
      expect(first.blocks()).toEqual([{ base: 256, count: 2 }])
      second.free(256) // not its block: ignored
      expect(scsynth.blocks()).toHaveLength(2)
      first.free(256)
      expect(scsynth.blocks()).toEqual([{ base: 258, count: 1 }])
      expect(second.alloc(2)).toBe(256)
    })

    it('reset on a view forgets only its own blocks', () => {
      const scsynth = new BufnumAllocator()
      const first = scsynth.view()
      const second = scsynth.view()
      first.alloc()
      second.alloc()
      first.reset()
      expect(scsynth.blocks()).toEqual([{ base: 257, count: 1 }])
    })
  })
})
