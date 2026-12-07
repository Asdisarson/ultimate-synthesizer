/**
 * Node-side ID allocation. sclang's own allocators hand out low IDs
 * (temp nodes from 1000 upward per client); Node allocates from a block
 * far above so the two clients can never collide, regardless of clientID
 * handshake details.
 */
export const NODE_ID_BASE = 1_000_000_000
/** Effect nodes (inserts #90, returns #91) get the top of the ad-hoc block, never reused: an id fading out is never taken. */
export const EFFECT_NODE_ID_BASE = 1_400_000_000
/** Voices get their own range above the ad-hoc block, so the two can never collide. */
export const VOICE_NODE_ID_BASE = 1_500_000_000
export const NODE_ID_MAX = 2_147_483_647

/** sclang (client 0) owns bufnums 0–255; Node owns the rest of scsynth's default 1024. */
export const BUFNUM_BASE = 256
export const BUFNUM_MAX = 1023

export class BlockAllocator {
  #next: number
  #freed: number[] = []

  constructor(
    readonly start: number,
    readonly end: number,
  ) {
    if (start >= end) throw new Error(`invalid allocator range ${start}..${end}`)
    this.#next = start
  }

  alloc(): number {
    const freed = this.#freed.pop()
    if (freed !== undefined) return freed
    if (this.#next > this.end) throw new Error(`allocator exhausted (${this.start}..${this.end})`)
    return this.#next++
  }

  free(id: number): void {
    if (id < this.start || id > this.end) {
      throw new Error(`id ${id} outside allocator range ${this.start}..${this.end}`)
    }
    if (!this.#freed.includes(id)) this.#freed.push(id)
  }

  /** Free after a delay — for released nodes whose envelope is still dying out server-side. */
  freeLater(id: number, ms: number): void {
    const timer = setTimeout(() => this.free(id), ms)
    timer.unref()
  }
}

/**
 * Hands out every id exactly once — no free, no reuse. Voices need this: a
 * released voice can ring for seconds, and a reused id would retarget its
 * late `/n_end` (or a stray `/n_set`) at whatever voice inherited the id.
 */
export class MonotonicAllocator {
  #next: number

  constructor(
    readonly start: number,
    readonly end: number,
  ) {
    if (start >= end) throw new Error(`invalid allocator range ${start}..${end}`)
    this.#next = start
  }

  alloc(): number {
    if (this.#next > this.end) throw new Error(`allocator exhausted (${this.start}..${this.end})`)
    return this.#next++
  }
}

export function createNodeIdAllocator(): BlockAllocator {
  return new BlockAllocator(NODE_ID_BASE, EFFECT_NODE_ID_BASE - 1)
}

/** 100M effect node ids (inserts, returns), between the ad-hoc block and the voices. */
export function createEffectNodeIdAllocator(): MonotonicAllocator {
  return new MonotonicAllocator(EFFECT_NODE_ID_BASE, VOICE_NODE_ID_BASE - 1)
}

/** ~647M ids: at 100 notes/s, 74 days of continuous playing per process. */
export function createVoiceNodeIdAllocator(): MonotonicAllocator {
  return new MonotonicAllocator(VOICE_NODE_ID_BASE, NODE_ID_MAX)
}

/**
 * Numbers in contiguous blocks, first-fit: the shared logic of bufnums and
 * buses. One scsynth's numbers can be shared by several users in turn (the
 * session keeps one set per scsynth, and each rack generation takes a `view`
 * of it): a view allocates in the shared set, frees only its own blocks, and
 * lists them (`blocks`), so whoever leaves a still-running scsynth can free
 * what it held while the next user can't take a number still occupied.
 */
abstract class ContiguousAllocator {
  /** Allocated blocks: base → length (shared with every view). */
  #blocks = new Map<number, number>()
  /** A view's own block bases; null for the set itself. */
  #own: Set<number> | null = null

  constructor(
    readonly start: number,
    readonly end: number,
    /** What the numbers are, for errors: "bufnum", "bus". */
    readonly label: string,
  ) {
    if (start >= end) throw new Error(`invalid allocator range ${start}..${end}`)
  }

  /** An empty allocator of the same kind and range, to become a view. */
  protected abstract blank(): this

  /** A view that allocates in this set and knows (and frees) only its own blocks. */
  view(): this {
    const view = this.blank()
    view.#blocks = this.#blocks
    view.#own = new Set()
    return view
  }

  /** Allocate `count` consecutive numbers; returns the first. */
  alloc(count = 1): number {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`invalid ${this.label} count ${count}`)
    }
    let cursor = this.start
    for (const [base, length] of [...this.#blocks].sort((a, b) => a[0] - b[0])) {
      if (base - cursor >= count) break
      cursor = base + length
    }
    if (this.end - cursor + 1 < count) {
      throw new Error(
        `${this.label} allocator exhausted (${count} needed in ${this.start}..${this.end})`,
      )
    }
    this.#blocks.set(cursor, count)
    this.#own?.add(cursor)
    return cursor
  }

  /**
   * Free the block that starts at `base`. Anything else (double free,
   * mid-block, another view's block) is ignored.
   */
  free(base: number): void {
    if (base < this.start || base > this.end) {
      throw new Error(`${this.label} ${base} outside allocator range ${this.start}..${this.end}`)
    }
    if (this.#own && !this.#own.delete(base)) return
    this.#blocks.delete(base)
  }

  /** The blocks allocated (a view: its own), base first. */
  blocks(): { readonly base: number; readonly count: number }[] {
    return [...this.#blocks]
      .filter(([base]) => !this.#own || this.#own.has(base))
      .sort((a, b) => a[0] - b[0])
      .map(([base, count]) => ({ base, count }))
  }

  /** Forget every block (a view: its own) — a new scsynth generation starts with none. */
  reset(): void {
    if (!this.#own) {
      this.#blocks.clear()
      return
    }
    for (const base of this.#own) this.#blocks.delete(base)
    this.#own.clear()
  }
}

/**
 * Buffer numbers in contiguous blocks (`VOsc` reads tables at consecutive
 * bufnums). Buffers survive CmdPeriod, so the owner resets this only when a
 * new scsynth generation boots — never on stopAll/Panic. Free a block only
 * after the server has freed the buffer (`/b_free` → `/done`).
 */
export class BufnumAllocator extends ContiguousAllocator {
  constructor(start = BUFNUM_BASE, end = BUFNUM_MAX) {
    super(start, end, 'bufnum')
  }

  protected blank(): this {
    return new BufnumAllocator(this.start, this.end) as this
  }
}

/**
 * Audio or control bus channels in contiguous blocks (a stereo signal takes
 * two consecutive buses), in Node's share of scsynth's buses
 * (`nodeAudioBusRange`, `nodeControlBusRange`). Like bufnums, one set per
 * scsynth, a view per rack generation; buses carry no server state to free.
 * The engine buses (`createAudioBusSet`) are blocks of the set itself, held
 * for the scsynth's life: no view frees or resets them.
 */
export class BusAllocator extends ContiguousAllocator {
  constructor(start: number, end: number) {
    super(start, end, 'bus')
  }

  protected blank(): this {
    return new BusAllocator(this.start, this.end) as this
  }
}

/**
 * scsynth's private audio buses (`ServerOptions` 3.14 default). Its audio bus
 * total is this plus the inputs plus the outputs (`recalcChannels`, passed as
 * `-a`): 1022 for the app's stereo scsynth, not a fixed 1024.
 */
export const PRIVATE_AUDIO_BUS_CHANNELS = 1020
/** scsynth's default control buses (`ServerOptions`). */
export const CONTROL_BUS_CHANNELS = 16384
/** scsynth's `maxLogins`, which the bootstrap boots with (`lang/bootstrap.ts`): sclang is client 0 of 4. */
export const MAX_LOGINS = 4
/** Every engine's voices write a stereo pair (`OffsetOut.ar(out, …)` of two channels). */
export const ENGINE_BUS_CHANNELS = 2
/** The returns (#91): the reverb's bus, then the delay's, each a stereo pair the strips' sends write. */
export const RETURN_COUNT = 3

/** The hardware bus layout a boot passes to scsynth. */
export interface BusLayout {
  readonly numOut: number
  readonly numIn: number
  /** scsynth's whole audio bus count (`-a`); default 1020 private + ins + outs. */
  readonly numAudioBusChannels?: number
  readonly maxLogins?: number
}

/**
 * Node's audio buses. sclang's `Server.newBusAllocators` gives client 0 the
 * first `(numAudioBusChannels − firstPrivateBus) div maxLogins` buses after
 * the hardware ones (`firstPrivateBus` = outputs + inputs); Node takes the
 * rest, as it does with bufnums. The stereo app's scsynth has 1022 buses:
 * sclang 2–256, Node 257–1021. Derived, never hard-coded: opening an input
 * or another output moves client 0's share.
 */
export function nodeAudioBusRange(layout: BusLayout): { start: number; end: number } {
  const firstPrivate = layout.numOut + layout.numIn
  const total = layout.numAudioBusChannels ?? PRIVATE_AUDIO_BUS_CHANNELS + firstPrivate
  const logins = layout.maxLogins ?? MAX_LOGINS
  const start = firstPrivate + Math.floor((total - firstPrivate) / logins)
  if (start >= total - 1) {
    throw new Error(`no private audio buses for Node (${firstPrivate} of ${total} are hardware)`)
  }
  return { start, end: total - 1 }
}

/** Node's control buses: client 0 owns the first `numControlBusChannels div maxLogins`. */
export function nodeControlBusRange(
  total = CONTROL_BUS_CHANNELS,
  logins = MAX_LOGINS,
): { start: number; end: number } {
  return { start: Math.floor(total / logins), end: total - 1 }
}

/** Engine `index`'s private bus: the first stereo pairs of Node's audio range, in engine order. */
export function engineBusFor(layout: BusLayout, index: number): number {
  return nodeAudioBusRange(layout).start + index * ENGINE_BUS_CHANNELS
}

/** Return `index`'s bus (0 the reverb, 1 the delay, 2 the drive): the stereo pairs right after the engines' (#91). */
export function returnBusFor(layout: BusLayout, engineCount: number, index: number): number {
  return engineBusFor(layout, engineCount) + index * ENGINE_BUS_CHANNELS
}

/** The Bench's stereo bus: the pair right after the returns' (#237). Each strip can feed it; the Bench's chain runs on it. */
export function benchBusFor(layout: BusLayout, engineCount: number): number {
  return returnBusFor(layout, engineCount, RETURN_COUNT)
}

/** One scsynth's buses: the audio and control sets, with the engine, return and Bench buses already taken. */
export interface AudioBusSet {
  readonly audio: BusAllocator
  readonly control: BusAllocator
  /** Engine i's private stereo bus, `engineBusFor(layout, i)`. */
  readonly engineBuses: readonly number[]
  /** Return r's stereo bus, `returnBusFor(layout, engineCount, r)` (#91). */
  readonly returnBuses: readonly number[]
  /** The Bench's stereo bus, `benchBusFor(layout, engineCount)` (#237). */
  readonly benchBus: number
}

/**
 * The buses of a new scsynth: the engine buses, then the return buses, then
 * the Bench's, are reserved first, at the base of Node's audio range, so they are the numbers
 * the bootstrap wrote into sclang's channel strip nodes (`engineBusFor`,
 * `returnBusFor`).
 */
export function createAudioBusSet(layout: BusLayout, engineCount: number): AudioBusSet {
  const range = nodeAudioBusRange(layout)
  const controlRange = nodeControlBusRange()
  const audio = new BusAllocator(range.start, range.end)
  const control = new BusAllocator(controlRange.start, controlRange.end)
  // One source of truth: the bootstrap writes engineBusFor into the strip nodes,
  // so the reservation must land exactly there — first, at the range's start.
  const base = audio.alloc((engineCount + RETURN_COUNT + 1) * ENGINE_BUS_CHANNELS)
  if (base !== range.start) {
    throw new Error(`engine buses must be reserved first (got ${base}, want ${range.start})`)
  }
  const engineBuses = Array.from({ length: engineCount }, (_, i) => base + i * ENGINE_BUS_CHANNELS)
  const returnBuses = Array.from(
    { length: RETURN_COUNT },
    (_, r) => base + (engineCount + r) * ENGINE_BUS_CHANNELS,
  )
  const benchBus = base + (engineCount + RETURN_COUNT) * ENGINE_BUS_CHANNELS
  return { audio, control, engineBuses, returnBuses, benchBus }
}
