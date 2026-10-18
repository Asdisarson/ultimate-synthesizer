import { SCOPE_FRAMES, type ScopeFrame, unrollRing } from '../audio/scope-dsp.js'
import type { EngineInstaller, InstallContext, RackPort } from '../engines/rack.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import type { BufnumAllocator } from './allocators.js'
import { SCOPE_TAP_NODE } from './layout.js'
import { ADD_AFTER } from './sc-server.js'

/** The tap's SynthDef (lang/bootstrap.ts): post-master mono mix → ring + phase slot. */
export const SCOPE_TAP_DEF = 'usyn-scope-tap'
/** The shortest time from one `/b_getn` to the next: at most ~30 frames a second. */
export const SCOPE_POLL_MS = 33
/** A `/b_getn` not answered by then is given up; the next poll asks again. */
export const SCOPE_REPLY_TIMEOUT_MS = 250

/** The timers the poller runs on — real ones in the app, a hand-moved one in tests. */
export interface ScopeClock {
  now(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: ScopeClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms)
    timer.unref?.()
    return timer
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

export interface ScopeTapOptions {
  readonly clock?: ScopeClock
}

export interface ScopeTapEvents {
  /** One frame of the post-master signal, at most every SCOPE_POLL_MS. */
  frame: (frame: ScopeFrame) => void
}

/** One scsynth generation, as the rack's installer hands it over. */
interface Generation {
  readonly port: RackPort
  readonly bufnums: BufnumAllocator
  readonly signal: AbortSignal
  /** The ring, once `/b_alloc` is done: one per generation (buffers survive CmdPeriod). */
  ring: { readonly bufnum: number; readonly sampleRate: number } | null
  allocating: boolean
  /** Whether the tap node is on the server now, as far as this side knows. */
  placed: boolean
  timer: unknown
  inFlight: boolean
  readonly onMaster: () => void
}

/**
 * The live display's audio tap (#38). While someone watches — the window's
 * display slot, while it is shown — a `usyn-scope-tap` node right after the
 * master writes what the speakers get into a ring buffer, and this polls the
 * ring with `/b_getn`: one request in flight at a time, never more often than
 * SCOPE_POLL_MS, each frame emitted unrolled (oldest sample first). Nobody
 * watching, or SC not ready: no node, no requests, no timers.
 *
 * It runs on the rack's generations (its `installer`, which drives no
 * engine): the ring's bufnum comes from that generation's allocator, and the
 * generation's end — a new scsynth, a quit — stops it. CmdPeriod frees the
 * node but keeps the ring; the rebuilt tree's `master` places it again.
 *
 * Known limit (like the rack's notes): a watch that begins in the instant
 * between CmdPeriod freeing the tree and its rebuild targets the old master,
 * and scsynth `/fail`s that `/s_new`; the rebuild then places the tap.
 */
export class ScopeTap extends TypedEmitter<ScopeTapEvents> {
  readonly #clock: ScopeClock
  #generation: Generation | null = null
  #wanted = false
  #disposed = false

  /** Hand this to the rack (EngineRackOptions.installers): it runs once per scsynth generation. */
  readonly installer: EngineInstaller = {
    name: 'scope tap',
    engines: [],
    install: async (ctx) => {
      this.#startGeneration(ctx)
      return undefined
    },
  }

  constructor(opts: ScopeTapOptions = {}) {
    super()
    this.#clock = opts.clock ?? realClock
  }

  get watching(): boolean {
    return this.#wanted
  }

  /** Start (true) or stop (false) tapping and polling; idempotent. */
  watch(on: boolean): void {
    if (this.#disposed || on === this.#wanted) return
    this.#wanted = on
    const generation = this.#generation
    if (!generation) return
    if (on) this.#start(generation)
    else this.#stop(generation)
  }

  dispose(): void {
    if (this.#disposed) return
    const generation = this.#generation
    if (generation) this.#stop(generation)
    this.#wanted = false
    this.#disposed = true
    this.#endGeneration()
    this.removeAllListeners()
  }

  #startGeneration(ctx: InstallContext): void {
    this.#endGeneration()
    if (this.#disposed || ctx.signal.aborted) return
    const generation: Generation = {
      port: ctx.port,
      bufnums: ctx.bufnums,
      signal: ctx.signal,
      ring: null,
      allocating: false,
      placed: false,
      timer: null,
      inFlight: false,
      onMaster: () => {
        // A rebuilt tree: CmdPeriod freed the tap with every other node.
        generation.placed = false
        if (this.#wanted && this.#current(generation)) this.#place(generation)
      },
    }
    this.#generation = generation
    ctx.port.on('master', generation.onMaster)
    ctx.signal.addEventListener('abort', () => this.#endGeneration(generation), { once: true })
    if (this.#wanted) this.#start(generation)
  }

  /** Forget the generation (`only`: if it is still that one). Its scsynth is gone or going. */
  #endGeneration(only?: Generation): void {
    const generation = this.#generation
    if (!generation || (only && generation !== only)) return
    this.#generation = null
    this.#clearTimer(generation)
    generation.port.off('master', generation.onMaster)
  }

  #current(generation: Generation): boolean {
    return (
      !this.#disposed &&
      this.#generation === generation &&
      !generation.signal.aborted &&
      generation.port.state === 'ready'
    )
  }

  #start(generation: Generation): void {
    if (!this.#current(generation)) return
    if (!generation.ring) {
      void this.#allocate(generation)
      return
    }
    this.#place(generation)
    if (!generation.inFlight && generation.timer === null) this.#schedule(generation, 0)
  }

  #stop(generation: Generation): void {
    this.#clearTimer(generation)
    if (generation.placed && this.#current(generation)) generation.port.nFree(SCOPE_TAP_NODE)
    generation.placed = false
  }

  /** The ring (`SCOPE_FRAMES` + the phase slot, mono), once per generation. */
  async #allocate(generation: Generation): Promise<void> {
    if (generation.allocating) return
    generation.allocating = true
    const { port } = generation
    try {
      const bufnum = generation.bufnums.alloc(1)
      await port.bufferCommand({ address: '/b_alloc', args: [bufnum, SCOPE_FRAMES + 1, 1] })
      if (!this.#current(generation)) return
      // Its sample rate is the server's: what the window's frequency axis needs.
      const info = await port.bufferInfo(bufnum)
      if (!this.#current(generation)) return
      generation.ring = { bufnum, sampleRate: info.sampleRate }
    } catch (err) {
      console.error(`[usyn] the scope tap could not allocate its buffer: ${errorText(err)}`)
      return
    } finally {
      generation.allocating = false
    }
    if (this.#wanted) this.#start(generation)
  }

  #place(generation: Generation): void {
    const { port, ring } = generation
    const master = port.masterNodeId
    if (generation.placed || !ring || master === null) return
    port.sNew(SCOPE_TAP_DEF, SCOPE_TAP_NODE, ADD_AFTER, master, { buf: ring.bufnum })
    generation.placed = true
  }

  #schedule(generation: Generation, ms: number): void {
    generation.timer = this.#clock.setTimeout(() => {
      generation.timer = null
      void this.#poll(generation)
    }, ms)
  }

  #clearTimer(generation: Generation): void {
    if (generation.timer === null) return
    this.#clock.clearTimeout(generation.timer)
    generation.timer = null
  }

  #polling(generation: Generation): boolean {
    return this.#wanted && this.#current(generation) && generation.ring !== null
  }

  /** One `/b_getn` of the whole ring; the next is scheduled once it is answered (or given up). */
  async #poll(generation: Generation): Promise<void> {
    const ring = generation.ring
    if (!ring || !this.#polling(generation) || generation.inFlight) return
    const started = this.#clock.now()
    generation.inFlight = true
    let frame: ScopeFrame | null = null
    try {
      const raw = await generation.port.bufferGetn(
        ring.bufnum,
        0,
        SCOPE_FRAMES + 1,
        SCOPE_REPLY_TIMEOUT_MS,
      )
      frame = { samples: unrollRing(raw, SCOPE_FRAMES), sampleRate: ring.sampleRate }
    } catch {
      // A lost reply, a malformed one, or a server going away: skip the frame.
    } finally {
      generation.inFlight = false
    }
    if (!this.#polling(generation)) return
    if (frame) {
      try {
        this.emit('frame', frame)
      } catch (err) {
        // A listener's bug must not stop the polling (nor surface as an unhandled rejection).
        console.error(`[usyn] a scope frame listener threw: ${errorText(err)}`)
      }
    }
    if (generation.timer === null && this.#polling(generation)) {
      const elapsed = this.#clock.now() - started
      this.#schedule(generation, Math.max(0, SCOPE_POLL_MS - elapsed))
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
