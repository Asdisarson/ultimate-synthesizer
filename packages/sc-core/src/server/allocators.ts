/**
 * Node-side ID allocation. sclang's own allocators hand out low IDs
 * (temp nodes from 1000 upward per client); Node allocates from a block
 * far above so the two clients can never collide, regardless of clientID
 * handshake details.
 */
export const NODE_ID_BASE = 1_000_000_000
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
  return new BlockAllocator(NODE_ID_BASE, VOICE_NODE_ID_BASE - 1)
}

/** ~647M ids: at 100 notes/s, 74 days of continuous playing per process. */
export function createVoiceNodeIdAllocator(): MonotonicAllocator {
  return new MonotonicAllocator(VOICE_NODE_ID_BASE, NODE_ID_MAX)
}

/**
 * Buffer numbers in contiguous blocks (`VOsc` reads tables at consecutive
 * bufnums), first-fit. Buffers survive CmdPeriod, so the owner resets this
 * only when a new scsynth generation boots — never on stopAll/Panic. Free a
 * block only after the server has freed the buffer (`/b_free` → `/done`).
 */
export class BufnumAllocator {
  /** Allocated blocks: base → length. */
  #blocks = new Map<number, number>()

  constructor(
    readonly start = BUFNUM_BASE,
    readonly end = BUFNUM_MAX,
  ) {
    if (start >= end) throw new Error(`invalid allocator range ${start}..${end}`)
  }

  /** Allocate `count` consecutive bufnums; returns the first. */
  alloc(count = 1): number {
    if (!Number.isInteger(count) || count < 1) throw new Error(`invalid bufnum count ${count}`)
    let cursor = this.start
    for (const [base, length] of [...this.#blocks].sort((a, b) => a[0] - b[0])) {
      if (base - cursor >= count) break
      cursor = base + length
    }
    if (this.end - cursor + 1 < count) {
      throw new Error(`bufnum allocator exhausted (${count} needed in ${this.start}..${this.end})`)
    }
    this.#blocks.set(cursor, count)
    return cursor
  }

  /** Free the block that starts at `base`. Anything else (double free, mid-block) is ignored. */
  free(base: number): void {
    if (base < this.start || base > this.end) {
      throw new Error(`bufnum ${base} outside allocator range ${this.start}..${this.end}`)
    }
    this.#blocks.delete(base)
  }

  /** Forget every block — a new scsynth generation starts with no buffers. */
  reset(): void {
    this.#blocks.clear()
  }
}
