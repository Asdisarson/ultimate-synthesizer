import { describe, expect, it } from 'vitest'
import { SCOPE_FRAMES } from '../audio/scope-dsp.js'
import { ENGINE_IDS } from '../engines/catalog.js'
import type { RackPort } from '../engines/rack.js'
import type { OscMessage } from '../osc/types.js'
import type { ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { BufnumAllocator, EFFECT_NODE_ID_BASE } from './allocators.js'
import { SCOPE_TAP_NODE, STRIPS_GROUP } from './layout.js'
import {
  isScopeSource,
  SCOPE_POLL_MS,
  SCOPE_TAP_BUS_DEF,
  SCOPE_TAP_DEF,
  SCOPE_TAP_STEREO_DEF,
  type ScopeClock,
  ScopeTap,
} from './scope-tap.js'

const ADD_AFTER = 3
const ADD_TO_HEAD = 0
/** Engine i's private stereo bus in the fake session. */
const ENGINE_BUSES = ENGINE_IDS.map((_, index) => 100 + index * 2)
const MASTER = 4242

/** A clock the test moves by hand. */
class FakeClock implements ScopeClock {
  #now = 0
  #next = 1
  readonly timers = new Map<number, { at: number; callback: () => void }>()

  now(): number {
    return this.#now
  }

  setTimeout(callback: () => void, ms: number): number {
    const handle = this.#next++
    this.timers.set(handle, { at: this.#now + ms, callback })
    return handle
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  /** Move time on by `ms`, running each timer that falls due (and what they schedule). */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms
    for (;;) {
      await settle()
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)
      const first = due[0]
      if (!first) break
      this.timers.delete(first[0])
      this.#now = Math.max(this.#now, first[1].at)
      first[1].callback()
    }
    this.#now = end
    await settle()
  }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

interface PendingRead {
  readonly bufnum: number
  readonly start: number
  readonly count: number
  readonly resolve: (raw: Float32Array) => void
  readonly reject: (err: Error) => void
}

class FakePort extends TypedEmitter<ScSessionEvents> {
  state: SessionState = 'ready'
  masterNodeId: number | null = MASTER
  readonly buses = { engineBuses: ENGINE_BUSES }
  readonly buffers: OscMessage[] = []
  readonly news: {
    def: string
    nodeId: number
    addAction: number
    target: number
    params: Record<string, number>
  }[] = []
  readonly frees: number[] = []
  readonly reads: PendingRead[] = []

  /** Addresses whose next command scsynth `/fail`s (once each). */
  readonly failing = new Set<string>()
  /** Whether the next `/b_query` gets no reply. */
  failQuery = false
  /** Held `/b_zero`s: scsynth's `/done` is sent by the test. */
  holdZero = false
  readonly zeros: (() => void)[] = []

  async bufferCommand(msg: OscMessage): Promise<void> {
    this.buffers.push(msg)
    if (this.failing.delete(msg.address)) throw new Error(`${msg.address} failed: test`)
    if (msg.address === '/b_zero' && this.holdZero) {
      await new Promise<void>((resolve) => this.zeros.push(resolve))
    }
  }

  async bufferInfo(bufnum: number) {
    if (this.failQuery) {
      this.failQuery = false
      throw new Error('no /b_info within 1000 ms')
    }
    return { bufnum, frames: SCOPE_FRAMES + 1, channels: 1, sampleRate: 48_000 }
  }

  /** `address bufnum` of every buffer command, in order. */
  log(): string[] {
    return this.buffers.map((m) => `${m.address} ${m.args[0]}`)
  }

  /** scsynth's `/n_end` for `nodeId`. */
  endNode(nodeId: number): void {
    this.emit('nodeEnd', nodeId)
  }

  /** Whether scsynth answers each `/s_new` with its `/n_go` (a reply, so a microtask later). */
  autoGo = true

  /** scsynth's `/n_go` for `nodeId`. */
  startNode(nodeId: number): void {
    this.emit('nodeGo', nodeId)
  }

  sNew(
    def: string,
    nodeId: number,
    addAction: number,
    target: number,
    params: Record<string, number> = {},
  ): void {
    this.news.push({ def, nodeId, addAction, target, params })
    if (this.autoGo) queueMicrotask(() => this.startNode(nodeId))
  }

  nFree(nodeId: number): void {
    this.frees.push(nodeId)
  }

  bufferGetn(bufnum: number, start: number, count: number): Promise<Float32Array> {
    return new Promise((resolve, reject) => {
      this.reads.push({ bufnum, start, count, resolve, reject })
    })
  }

  /** Answer the oldest read with a ring whose newest sample sits at `newest`. */
  answer(newest = SCOPE_FRAMES - 1, fill = (k: number) => k): void {
    const read = this.reads.shift()
    if (!read) throw new Error('no read in flight')
    const raw = new Float32Array(read.count)
    for (let k = 0; k < SCOPE_FRAMES; k++) raw[k] = fill(k)
    raw[SCOPE_FRAMES] = newest
    read.resolve(raw)
  }

  announceMaster(nodeId: number): void {
    this.masterNodeId = nodeId
    this.emit('master', nodeId)
  }
}

interface Rig {
  readonly clock: FakeClock
  readonly port: FakePort
  readonly tap: ScopeTap
  readonly frames: { samples: Float32Array; sampleRate: number }[]
  readonly generation: AbortController
  /** Run the tap's installer, as the rack does for each new scsynth generation. */
  install(port?: FakePort): Promise<AbortController>
}

async function rig(): Promise<Rig> {
  const clock = new FakeClock()
  const port = new FakePort()
  const tap = new ScopeTap({ clock })
  const frames: Rig['frames'] = []
  tap.on('frame', (frame) => frames.push(frame))
  const install = async (on: FakePort = port) => {
    const generation = new AbortController()
    await tap.installer.install({
      port: on as unknown as RackPort,
      bufnums: new BufnumAllocator(),
      signal: generation.signal,
    })
    return generation
  }
  const generation = await install()
  return { clock, port, tap, frames, generation, install }
}

describe('ScopeTap', () => {
  it('runs no engines and does nothing until someone watches', async () => {
    const { clock, port, tap } = await rig()
    expect(tap.installer.engines).toEqual([])
    await clock.advance(1000)
    expect(port.buffers).toEqual([])
    expect(port.news).toEqual([])
    expect(port.reads).toEqual([])
  })

  it('on watch: allocates its ring once, places the tap after the master, and polls the whole buffer', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.watch(true)
    await clock.advance(0)
    expect(port.buffers).toEqual([{ address: '/b_alloc', args: [256, SCOPE_FRAMES + 1, 1] }])
    expect(port.news).toEqual([
      {
        def: SCOPE_TAP_DEF,
        nodeId: SCOPE_TAP_NODE,
        addAction: ADD_AFTER,
        target: MASTER,
        params: { buf: 256 },
      },
    ])
    expect(port.reads.map((r) => [r.bufnum, r.start, r.count])).toEqual([
      [256, 0, SCOPE_FRAMES + 1],
    ])
    port.answer(9)
    await clock.advance(0)
    expect(frames).toHaveLength(1)
    expect(frames[0]?.sampleRate).toBe(48_000)
    // Unrolled: oldest first, from just after the newest index (9).
    expect(frames[0]?.samples[0]).toBe(10)
    expect(frames[0]?.samples[SCOPE_FRAMES - 1]).toBe(9)
  })

  it('throttles: one request in flight, and the next one no sooner than SCOPE_POLL_MS after the last began', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.watch(true)
    await clock.advance(0)
    expect(port.reads).toHaveLength(1)
    // A fast reply: the next request waits out the rest of the interval.
    await clock.advance(5)
    port.answer()
    await clock.advance(SCOPE_POLL_MS - 6)
    expect(port.reads).toHaveLength(0)
    await clock.advance(1)
    expect(port.reads).toHaveLength(1)
    // A slow reply: nothing else is sent while it is out, the next goes as it lands.
    await clock.advance(SCOPE_POLL_MS * 3)
    expect(port.reads).toHaveLength(1)
    port.answer()
    await clock.advance(0)
    expect(port.reads).toHaveLength(1)
    expect(frames).toHaveLength(2)
    // Over a second of prompt replies: at most 1000 / SCOPE_POLL_MS + 1 frames.
    const before = frames.length
    for (let t = 0; t < 1000; t += 1) {
      if (port.reads.length > 0) port.answer()
      await clock.advance(1)
    }
    expect(frames.length - before).toBeLessThanOrEqual(Math.ceil(1000 / SCOPE_POLL_MS) + 1)
    expect(frames.length - before).toBeGreaterThanOrEqual(Math.floor(1000 / SCOPE_POLL_MS) - 1)
  })

  it('a lost or bad reply skips that frame and polling carries on', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.watch(true)
    await clock.advance(0)
    port.reads.shift()?.reject(new Error('no /b_setn within 250ms'))
    await clock.advance(SCOPE_POLL_MS)
    expect(port.reads).toHaveLength(1)
    port.answer(SCOPE_FRAMES + 7) // a phase slot naming no index
    await clock.advance(SCOPE_POLL_MS)
    expect(frames).toHaveLength(0)
    port.answer()
    await clock.advance(0)
    expect(frames).toHaveLength(1)
  })

  it('on unwatch: frees the tap, stops polling, and drops a reply still in flight', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.watch(true)
    await clock.advance(0)
    tap.watch(false)
    expect(port.frees).toEqual([SCOPE_TAP_NODE])
    port.answer()
    await clock.advance(1000)
    expect(frames).toHaveLength(0)
    expect(port.reads).toHaveLength(0)
    expect(tap.watching).toBe(false)
  })

  it('watching again reuses the ring and places the tap again; a toggle mid-request never doubles the polls', async () => {
    const { clock, port, tap } = await rig()
    tap.watch(true)
    await clock.advance(0)
    tap.watch(false)
    tap.watch(true)
    await clock.advance(0)
    expect(port.log().filter((line) => line.startsWith('/b_alloc'))).toHaveLength(1)
    expect(port.news).toHaveLength(2)
    // The first request is still out: no second one beside it.
    expect(port.reads).toHaveLength(1)
    port.answer()
    await clock.advance(SCOPE_POLL_MS)
    expect(port.reads).toHaveLength(1)
  })

  it('places the tap again after each rebuilt node tree (CmdPeriod frees it; the ring survives)', async () => {
    const { clock, port, tap } = await rig()
    tap.watch(true)
    await clock.advance(0)
    port.announceMaster(5151)
    await clock.advance(0)
    expect(port.news.map((n) => n.target)).toEqual([MASTER, 5151])
    expect(port.log().filter((line) => line.startsWith('/b_alloc'))).toHaveLength(1)
    // Not watching: a rebuild places nothing.
    tap.watch(false)
    port.announceMaster(6161)
    expect(port.news).toHaveLength(2)
    expect(port.frees).toEqual([SCOPE_TAP_NODE])
  })

  it('polls nothing while the session is not ready, and starts when watched before the generation', async () => {
    const clock = new FakeClock()
    const tap = new ScopeTap({ clock })
    tap.watch(true)
    const port = new FakePort()
    const generation = new AbortController()
    await tap.installer.install({
      port: port as unknown as RackPort,
      bufnums: new BufnumAllocator(),
      signal: generation.signal,
    })
    await clock.advance(0)
    expect(port.reads).toHaveLength(1)
    port.state = 'crashed'
    port.answer()
    await clock.advance(1000)
    expect(port.reads).toHaveLength(0)
  })

  it('a generation that ends stops it; the next generation allocates a ring of its own', async () => {
    const { clock, port, tap, frames, generation, install } = await rig()
    tap.watch(true)
    await clock.advance(0)
    generation.abort()
    port.answer()
    await clock.advance(1000)
    expect(frames).toHaveLength(0)
    expect(port.reads).toHaveLength(0)
    // A new scsynth: buffers and nodes are gone, so nothing is freed on the old one.
    expect(port.frees).toEqual([])
    const next = new FakePort()
    await install(next)
    await clock.advance(0)
    expect(next.buffers).toHaveLength(1)
    expect(next.news).toHaveLength(1)
    expect(next.reads).toHaveLength(1)
    // The old port's master is no longer heard.
    port.announceMaster(7)
    expect(port.news).toHaveLength(1)
  })

  it('places nothing until the master exists, then on its announcement', async () => {
    const { clock, port, tap } = await rig()
    port.masterNodeId = null
    tap.watch(true)
    await clock.advance(0)
    expect(port.news).toHaveLength(0)
    port.announceMaster(99)
    expect(port.news.map((n) => n.target)).toEqual([99])
  })

  describe('placement, as scsynth confirms it (#38)', () => {
    it('a tap scsynth freed (/n_end: CmdPeriod) is not freed again on unwatch — no false FAILURE IN SERVER', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      port.endNode(SCOPE_TAP_NODE)
      tap.watch(false)
      expect(port.frees).toEqual([])
    })

    it('the late /n_end of the tap it freed never unplaces the tap placed since: its /n_go follows', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      port.autoGo = false
      tap.watch(true)
      await clock.advance(0)
      expect(port.news).toHaveLength(2)
      // scsynth answers in command order: the first tap's /n_end, then the second's /n_go.
      port.endNode(SCOPE_TAP_NODE)
      port.startNode(SCOPE_TAP_NODE)
      await clock.advance(SCOPE_POLL_MS)
      expect(port.reads).toHaveLength(1)
      tap.watch(false)
      expect(port.frees).toEqual([SCOPE_TAP_NODE, SCOPE_TAP_NODE])
    })

    it('polling starts on the tap’s /n_go, not on its /s_new (#33 review, L3)', async () => {
      const { clock, port, tap } = await rig()
      port.autoGo = false
      tap.watch(true)
      await clock.advance(SCOPE_POLL_MS * 3)
      expect(port.news).toHaveLength(1)
      expect(port.reads).toEqual([])
      port.startNode(SCOPE_TAP_NODE)
      await clock.advance(0)
      expect(port.reads).toHaveLength(1)
    })

    it('a free for a tap that never started (no /n_end comes back) never swallows the next real /n_end (#33 review, L3)', async () => {
      const { clock, port, tap } = await rig()
      port.autoGo = false
      tap.watch(true) // scsynth /fails it: no /n_go, no /n_end
      await clock.advance(0)
      tap.watch(false) // its /n_free /fails too: no /n_end
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
      port.autoGo = true
      tap.watch(true)
      await clock.advance(0)
      expect(port.reads).toHaveLength(1)
      port.answer()
      port.endNode(SCOPE_TAP_NODE) // something freed the new tap
      await clock.advance(SCOPE_POLL_MS * 3)
      expect(port.reads).toEqual([])
      tap.watch(false)
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
    })

    it('an unwatch before the /n_go still frees the tap, and its late /n_go places nothing', async () => {
      const { clock, port, tap } = await rig()
      port.autoGo = false
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
      port.startNode(SCOPE_TAP_NODE)
      await clock.advance(SCOPE_POLL_MS * 3)
      expect(port.reads).toEqual([])
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
    })

    it('the late /n_go of a tap freed since never stands in for the re-placement still zeroing', async () => {
      const { clock, port, tap } = await rig()
      port.autoGo = false
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      port.holdZero = true
      tap.watch(true) // zeroing the ring before the second /s_new
      await clock.advance(0)
      port.startNode(SCOPE_TAP_NODE) // the first tap's /n_go, late
      port.zeros.shift()?.()
      await clock.advance(0)
      expect(port.news).toHaveLength(2)
      expect(port.reads).toEqual([])
      port.startNode(SCOPE_TAP_NODE)
      await clock.advance(0)
      expect(port.reads).toHaveLength(1)
    })

    it('a tap that starts once nobody wants it (its free was never sent) is freed then', async () => {
      const { clock, port, tap } = await rig()
      port.autoGo = false
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false) // frees the first
      tap.watch(true) // a second /s_new on the same id
      await clock.advance(0)
      port.startNode(SCOPE_TAP_NODE) // the first's /n_go
      port.endNode(SCOPE_TAP_NODE) // the first's /n_end: nothing is known placed now
      tap.watch(false) // nothing to free, as far as this side knows
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
      port.startNode(SCOPE_TAP_NODE) // the second's /n_go, unwanted
      expect(port.frees).toEqual([SCOPE_TAP_NODE, SCOPE_TAP_NODE])
      await clock.advance(SCOPE_POLL_MS * 3)
      expect(port.reads).toEqual([])
    })

    it('other nodes’ /n_end change nothing', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      port.endNode(SCOPE_TAP_NODE + 1)
      tap.watch(false)
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
    })

    it('a rebuilt tree forgets the frees still unanswered: the next /n_end is the new tap’s', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false) // its /n_end never comes
      port.announceMaster(5151)
      tap.watch(true)
      await clock.advance(0)
      port.endNode(SCOPE_TAP_NODE)
      tap.watch(false)
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
    })
  })

  describe('the ring’s bufnum when its setup fails (#38)', () => {
    it('a failed /b_alloc frees the bufnum and gives it back: the next watch allocates the same one', async () => {
      const { clock, port, tap } = await rig()
      port.failing.add('/b_alloc')
      tap.watch(true)
      await clock.advance(0)
      expect(port.log()).toEqual(['/b_alloc 256', '/b_free 256'])
      expect(port.news).toEqual([])
      tap.watch(false)
      tap.watch(true)
      await clock.advance(0)
      expect(port.log().slice(2)).toEqual(['/b_alloc 256'])
      expect(port.news).toHaveLength(1)
    })

    it('a failed /b_query frees the allocated ring too', async () => {
      const { clock, port, tap } = await rig()
      port.failQuery = true
      tap.watch(true)
      await clock.advance(0)
      expect(port.log()).toEqual(['/b_alloc 256', '/b_free 256'])
      tap.watch(false)
      tap.watch(true)
      await clock.advance(0)
      expect(port.log().slice(2)).toEqual(['/b_alloc 256'])
    })

    it('a bufnum whose /b_free fails stays reserved for the generation', async () => {
      const { clock, port, tap } = await rig()
      port.failing.add('/b_alloc')
      port.failing.add('/b_free')
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      tap.watch(true)
      await clock.advance(0)
      expect(port.log().slice(2)).toEqual(['/b_alloc 257'])
    })
  })

  describe('a re-placed tap starts from a clear ring (#38)', () => {
    it('re-watching zeroes the ring (/b_zero → /done) before the tap is placed again', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      port.holdZero = true
      tap.watch(true)
      await clock.advance(0)
      expect(port.log().at(-1)).toBe('/b_zero 256')
      expect(port.news).toHaveLength(1)
      port.zeros.shift()?.()
      await clock.advance(0)
      expect(port.news).toHaveLength(2)
    })

    it('the first placement needs no zeroing: a fresh /b_alloc is already silent', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      expect(port.log()).toEqual(['/b_alloc 256'])
    })

    it('a reply to a request sent before the re-placement is dropped, and polling carries on', async () => {
      const { clock, port, tap, frames } = await rig()
      tap.watch(true)
      await clock.advance(0)
      expect(port.reads).toHaveLength(1)
      tap.watch(false)
      tap.watch(true)
      await clock.advance(0)
      port.answer() // read from the ring before it was cleared
      await clock.advance(0)
      expect(frames).toHaveLength(0)
      await clock.advance(SCOPE_POLL_MS)
      expect(port.reads).toHaveLength(1)
      port.answer()
      await clock.advance(0)
      expect(frames).toHaveLength(1)
    })

    it('a CmdPeriod re-placement zeroes the ring as well', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      port.endNode(SCOPE_TAP_NODE)
      port.announceMaster(5151)
      await clock.advance(0)
      expect(port.log()).toEqual(['/b_alloc 256', '/b_zero 256'])
      expect(port.news.map((n) => n.target)).toEqual([MASTER, 5151])
    })

    it('an unwatch while the zeroing runs places nothing', async () => {
      const { clock, port, tap } = await rig()
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      port.holdZero = true
      tap.watch(true)
      await clock.advance(0)
      tap.watch(false)
      port.zeros.shift()?.()
      await clock.advance(1000)
      expect(port.news).toHaveLength(1)
      expect(port.frees).toEqual([SCOPE_TAP_NODE])
    })
  })

  it('an engine source places the bus tap at the head of STRIPS on that engine’s bus', async () => {
    const { clock, port, tap } = await rig()
    tap.setSource('fm')
    expect(tap.source).toBe('fm')
    // Nobody watches: choosing a source sends nothing.
    await clock.advance(0)
    expect(port.news).toEqual([])
    tap.watch(true)
    await clock.advance(0)
    expect(port.news).toEqual([
      {
        def: SCOPE_TAP_BUS_DEF,
        nodeId: SCOPE_TAP_NODE,
        addAction: ADD_TO_HEAD,
        target: STRIPS_GROUP,
        params: { buf: 256, bus: ENGINE_BUSES[ENGINE_IDS.indexOf('fm')] },
      },
    ])
  })

  it('a source changed while watching frees the tap, zeroes the ring and places the new one; the old source’s reply is dropped', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.watch(true)
    await clock.advance(0)
    expect(port.reads).toHaveLength(1)
    tap.setSource('subtractive')
    await clock.advance(0)
    expect(port.frees).toEqual([SCOPE_TAP_NODE])
    expect(port.log()).toEqual(['/b_alloc 256', '/b_zero 256'])
    expect(port.news.map((n) => [n.def, n.target])).toEqual([
      [SCOPE_TAP_DEF, MASTER],
      [SCOPE_TAP_BUS_DEF, STRIPS_GROUP],
    ])
    // The output's read, answered after the switch: never a frame of the engine's.
    port.answer()
    await clock.advance(SCOPE_POLL_MS)
    expect(frames).toHaveLength(0)
    port.answer()
    await clock.advance(0)
    expect(frames).toHaveLength(1)
    // The same source again changes nothing.
    tap.setSource('subtractive')
    await clock.advance(0)
    expect(port.news).toHaveLength(2)
  })

  it('a rebuilt tree places the tap on the chosen source again, and back on the output it sits after the master', async () => {
    const { clock, port, tap } = await rig()
    tap.setSource('drum')
    tap.watch(true)
    await clock.advance(0)
    port.announceMaster(5151)
    await clock.advance(0)
    expect(port.news.map((n) => n.def)).toEqual([SCOPE_TAP_BUS_DEF, SCOPE_TAP_BUS_DEF])
    tap.setSource('output')
    await clock.advance(0)
    expect(port.news.at(-1)).toMatchObject({
      def: SCOPE_TAP_DEF,
      addAction: ADD_AFTER,
      target: 5151,
      params: { buf: 256 },
    })
  })

  it('its node id is outside the effect ids the rack sweeps for strays in STRIPS after a CmdPeriod', () => {
    expect(SCOPE_TAP_NODE).toBeLessThan(EFFECT_NODE_ID_BASE)
  })

  it("stereo places the two-sided tap, on the output or an engine's bus, and its frames carry both sides at half the length", async () => {
    const { clock, port, tap, frames } = await rig()
    tap.setStereo(true)
    tap.watch(true)
    await clock.advance(0)
    expect(port.news.at(-1)).toEqual({
      def: SCOPE_TAP_STEREO_DEF,
      nodeId: SCOPE_TAP_NODE,
      addAction: ADD_AFTER,
      target: MASTER,
      params: { buf: 256, bus: 0, mono: 0 },
    })
    // Left is the ring's first half (k), right its second (1000 + k); the newest at index 2.
    const half = SCOPE_FRAMES / 2
    port.answer(2, (k) => (k < half ? k : 1000 + (k - half)))
    await clock.advance(0)
    const frame = frames.at(-1)
    expect(frame?.left).toHaveLength(half)
    expect(frame?.right).toHaveLength(half)
    expect(frame?.samples).toHaveLength(half)
    expect(frame?.left?.[0]).toBe(3)
    expect(frame?.right?.[0]).toBe(1003)
    expect(frame?.samples[0]).toBe(503)

    tap.setSource('fm')
    await clock.advance(0)
    expect(port.news.at(-1)).toMatchObject({
      def: SCOPE_TAP_STEREO_DEF,
      addAction: ADD_TO_HEAD,
      target: STRIPS_GROUP,
      params: { buf: 256, bus: ENGINE_BUSES[ENGINE_IDS.indexOf('fm')], mono: 0 },
    })
  })

  it('on a mono output device the stereo tap reads the one channel for both sides', async () => {
    const { clock, port, tap } = await rig()
    ;(port as { numOutputChannels?: number }).numOutputChannels = 1
    tap.setStereo(true)
    tap.watch(true)
    await clock.advance(0)
    expect(port.news.at(-1)?.params).toEqual({ buf: 256, bus: 0, mono: 1 })
    tap.setSource('fm')
    await clock.advance(0)
    expect(port.news.at(-1)?.params).toMatchObject({ mono: 0 })
  })

  it('back to mono places the mono tap again, and a reply read from the stereo ring is dropped', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.setStereo(true)
    tap.watch(true)
    await clock.advance(0)
    tap.setStereo(false)
    await clock.advance(0)
    expect(port.news.map((n) => n.def)).toEqual([SCOPE_TAP_STEREO_DEF, SCOPE_TAP_DEF])
    port.answer()
    await clock.advance(SCOPE_POLL_MS)
    expect(frames).toHaveLength(0)
    port.answer(9)
    await clock.advance(0)
    expect(frames).toHaveLength(1)
    expect(frames[0]?.left).toBeUndefined()
    expect(frames[0]?.samples).toHaveLength(SCOPE_FRAMES)
  })

  it('knows a source: the output or an engine id, nothing else', () => {
    expect(isScopeSource('output')).toBe(true)
    for (const id of ENGINE_IDS) expect(isScopeSource(id)).toBe(true)
    for (const bad of ['master', 'reverb', '', 0, null, undefined, { id: 'fm' }]) {
      expect(isScopeSource(bad)).toBe(false)
    }
  })

  it('dispose stops everything', async () => {
    const { clock, port, tap, frames } = await rig()
    tap.watch(true)
    await clock.advance(0)
    tap.dispose()
    port.answer()
    await clock.advance(1000)
    expect(frames).toHaveLength(0)
    expect(port.reads).toHaveLength(0)
    expect(() => tap.watch(true)).not.toThrow()
  })
})
