import { describe, expect, it } from 'vitest'
import { BlockAllocator, createNodeIdAllocator, NODE_ID_BASE } from './allocators.js'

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
