/**
 * Knob drags fire pointer events far faster than the display (and main) need.
 * The coalescer keeps each key's last value until the next display frame, then
 * hands them over as one batch — at most one send per frame per drag. The
 * frame clock is injected, so tests advance it by hand.
 */

/** A frame clock: `requestAnimationFrame` in the window, a fake in tests. */
export interface FrameScheduler {
  request(callback: () => void): number
  cancel(handle: number): void
}

export const animationFrames: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
}

export class FrameCoalescer<V> {
  readonly #send: (batch: ReadonlyMap<string, V>) => void
  readonly #frames: FrameScheduler
  #waiting = new Map<string, V>()
  #frame: number | null = null

  constructor(
    send: (batch: ReadonlyMap<string, V>) => void,
    frames: FrameScheduler = animationFrames,
  ) {
    this.#send = send
    this.#frames = frames
  }

  /** Keep `value` as `key`'s latest; it goes out with the next frame's batch. */
  set(key: string, value: V): void {
    this.#waiting.set(key, value)
    this.#frame ??= this.#frames.request(() => {
      this.#frame = null
      this.#drain()
    })
  }

  /** Send what waits now (a drag let go), instead of at the next frame. */
  flush(): void {
    this.#cancelFrame()
    this.#drain()
  }

  /** Drop what waits, unsent. */
  dispose(): void {
    this.#cancelFrame()
    this.#waiting.clear()
  }

  #cancelFrame(): void {
    if (this.#frame === null) return
    this.#frames.cancel(this.#frame)
    this.#frame = null
  }

  #drain(): void {
    if (this.#waiting.size === 0) return
    const batch = this.#waiting
    // Replaced before sending: a value set while the batch is sent waits for the next frame.
    this.#waiting = new Map()
    this.#send(batch)
  }
}
