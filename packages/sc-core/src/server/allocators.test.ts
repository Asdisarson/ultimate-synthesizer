import { describe, expect, it } from 'vitest'
import {
  BlockAllocator,
  BufnumAllocator,
  BusAllocator,
  createAudioBusSet,
  createEffectNodeIdAllocator,
  createNodeIdAllocator,
  createVoiceNodeIdAllocator,
  engineBusFor,
  MonotonicAllocator,
  NODE_ID_BASE,
  nodeAudioBusRange,
  nodeControlBusRange,
  PRIVATE_AUDIO_BUS_CHANNELS,
  returnBusFor,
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

describe('effect node id allocator (#90, #91)', () => {
  it('sits between the ad-hoc block and the voices, never overlapping either', () => {
    const adHoc = createNodeIdAllocator()
    const inserts = createEffectNodeIdAllocator()
    const voices = createVoiceNodeIdAllocator()
    expect(inserts.start).toBeGreaterThan(adHoc.end)
    expect(inserts.end).toBeLessThan(voices.start)
    expect(inserts.alloc()).toBe(inserts.start)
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

describe('Node’s bus ranges (sclang, client 0, owns the first quarter, #87)', () => {
  it('audio: after the hardware buses and client 0’s share, through the last bus', () => {
    // scsynth gets -a = 1020 private + ins + outs (Server.sc 3.14, recalcChannels), so the
    // stereo app's scsynth has 1022 buses (seen live: `-a 1022 -i 0 -o 2`). first private =
    // outs + ins; client 0 owns (total − first) div 4 buses from there.
    expect(nodeAudioBusRange({ numOut: 2, numIn: 0 })).toEqual({ start: 257, end: 1021 })
    expect(nodeAudioBusRange({ numOut: 16, numIn: 0 })).toEqual({ start: 271, end: 1035 })
    // An opened input moves client 0's range, so Node's base follows it.
    expect(nodeAudioBusRange({ numOut: 2, numIn: 2 })).toEqual({ start: 259, end: 1023 })
  })

  it('audio: never hands out a bus scsynth doesn’t have (the top of the range is −a − 1)', () => {
    const { end } = nodeAudioBusRange({ numOut: 2, numIn: 0 })
    expect(end).toBe(PRIVATE_AUDIO_BUS_CHANNELS + 2 - 1)
  })

  it('audio: honours a non-default bus count and login count', () => {
    expect(
      nodeAudioBusRange({ numOut: 2, numIn: 0, numAudioBusChannels: 2048, maxLogins: 8 }),
    ).toEqual({ start: 2 + Math.floor(2046 / 8), end: 2047 })
  })

  it('control: client 0 owns the first 16384 / 4, Node the rest', () => {
    expect(nodeControlBusRange()).toEqual({ start: 4096, end: 16383 })
  })

  it('refuses a layout that leaves Node no buses', () => {
    expect(() => nodeAudioBusRange({ numOut: 1024, numIn: 0, numAudioBusChannels: 1024 })).toThrow(
      /no private audio buses/,
    )
  })
})

describe('BusAllocator', () => {
  it('allocates contiguous channel blocks first-fit in its range, like bufnums', () => {
    const buses = new BusAllocator(257, 1023)
    expect(buses.alloc(14)).toBe(257)
    expect(buses.alloc(2)).toBe(271)
    buses.free(271)
    expect(buses.alloc(2)).toBe(271)
  })

  it('says “bus” in its errors and throws when exhausted', () => {
    const buses = new BusAllocator(1000, 1003)
    expect(buses.alloc(4)).toBe(1000)
    expect(() => buses.alloc()).toThrow(/bus allocator exhausted/)
    expect(() => buses.free(12)).toThrow(/bus 12 outside/)
    expect(() => buses.alloc(0)).toThrow(/invalid bus count/)
  })

  it('a view allocates in the shared set and frees only its own blocks', () => {
    const set = new BusAllocator(257, 1023)
    expect(set.alloc(14)).toBe(257) // the engine buses, owned by the set
    const view = set.view()
    expect(view).toBeInstanceOf(BusAllocator)
    expect(view.alloc(2)).toBe(271)
    view.free(257) // not the view's: ignored
    expect(set.blocks()).toEqual([
      { base: 257, count: 14 },
      { base: 271, count: 2 },
    ])
    expect(view.blocks()).toEqual([{ base: 271, count: 2 }])
    view.reset()
    expect(set.blocks()).toEqual([{ base: 257, count: 14 }])
  })
})

describe('engine buses (#87)', () => {
  it('reserves one stereo pair per engine at the start of Node’s audio range', () => {
    const buses = createAudioBusSet({ numOut: 2, numIn: 0 }, 7)
    expect(buses.engineBuses).toEqual([257, 259, 261, 263, 265, 267, 269])
    // Then the three returns' buses (#91, #189): the reverb's, the delay's, the drive's.
    expect(buses.returnBuses).toEqual([271, 273, 275])
    // Then the Bench's (#237).
    expect(buses.benchBus).toBe(277)
    expect(buses.audio.blocks()).toEqual([{ base: 257, count: 22 }])
    expect(buses.audio.alloc(2)).toBe(279)
    expect(buses.control.start).toBe(4096)
  })

  it('engineBusFor and returnBusFor give the same numbers the bootstrap writes into sclang', () => {
    expect(engineBusFor({ numOut: 16, numIn: 0 }, 0)).toBe(271)
    expect(engineBusFor({ numOut: 16, numIn: 0 }, 6)).toBe(283)
    expect(returnBusFor({ numOut: 16, numIn: 0 }, 7, 0)).toBe(285)
    expect(returnBusFor({ numOut: 2, numIn: 0 }, 7, 1)).toBe(273)
  })
})
