/**
 * Node-side ID allocation. sclang's own allocators hand out low IDs
 * (temp nodes from 1000 upward per client); Node allocates from a block
 * far above so the two clients can never collide, regardless of clientID
 * handshake details.
 */
export const NODE_ID_BASE = 1_000_000_000
export const NODE_ID_MAX = 2_147_483_647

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

export function createNodeIdAllocator(): BlockAllocator {
  return new BlockAllocator(NODE_ID_BASE, NODE_ID_MAX)
}
