/** One merged `/n_set` per window: 16 ms ≈ 60 Hz, the knob send ceiling (D13). */
export const KNOB_WINDOW_MS = 16

/**
 * Coalesces an engine's knob changes so a drag can't flood scsynth. The first
 * change after a quiet spell goes out at once (no added latency); changes that
 * land inside the following window merge — last write per param wins — into
 * one send at the window's end, which opens the next window.
 *
 * It decides *when* and *what*; the owner's `send` turns that into `/n_set`.
 */
export class ParamCoalescer {
  #pending: Record<string, number> | null = null
  #window: NodeJS.Timeout | null = null

  constructor(
    private readonly send: (params: Record<string, number>) => void,
    readonly windowMs = KNOB_WINDOW_MS,
  ) {}

  set(params: Record<string, number>): void {
    if (Object.keys(params).length === 0) return
    if (this.#window === null) {
      this.send({ ...params })
      this.#openWindow()
      return
    }
    this.#pending = { ...this.#pending, ...params }
  }

  /** Drop any pending change and stop the window timer. */
  dispose(): void {
    if (this.#window !== null) clearTimeout(this.#window)
    this.#window = null
    this.#pending = null
  }

  #openWindow(): void {
    this.#window = setTimeout(() => this.#closeWindow(), this.windowMs)
    this.#window.unref()
  }

  #closeWindow(): void {
    this.#window = null
    const pending = this.#pending
    if (pending === null) return
    this.#pending = null
    this.send(pending)
    this.#openWindow()
  }
}
