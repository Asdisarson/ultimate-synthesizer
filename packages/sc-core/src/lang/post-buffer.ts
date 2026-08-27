/** Ring buffer over post-window lines so late subscribers (MCP, UI) can read recent history. */
export class PostBuffer {
  #lines: string[] = []

  constructor(readonly capacity = 2000) {}

  push(line: string): void {
    this.#lines.push(line)
    if (this.#lines.length > this.capacity) {
      this.#lines.splice(0, this.#lines.length - this.capacity)
    }
  }

  tail(count = 100): string[] {
    return this.#lines.slice(-count)
  }

  clear(): void {
    this.#lines = []
  }
}
