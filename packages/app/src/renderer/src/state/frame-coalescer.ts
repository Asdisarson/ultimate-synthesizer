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

/** A one-shot timer clock: `setTimeout` in the window, a fake in tests. */
export interface TimerScheduler {
  request(callback: () => void, ms: number): number
  cancel(handle: number): void
}

/** The longest an edit waits when no frame comes. */
export const FRAME_TIMEOUT_MS = 50

/**
 * The next frame, or FRAME_TIMEOUT_MS, whichever comes first. A hidden or
 * occluded window gets no animation frames at all, so a frame clock alone
 * could hold an edit (a click, a key) back from main until the window shows.
 */
export function frameOrTimeout(frames: FrameScheduler, timers: TimerScheduler): FrameScheduler {
  let next = 1
  const live = new Map<number, { frame: number; timer: number }>()
  return {
    request(callback) {
      const handle = next++
      const fire = () => {
        const pending = live.get(handle)
        if (!pending) return
        live.delete(handle)
        frames.cancel(pending.frame)
        timers.cancel(pending.timer)
        callback()
      }
      live.set(handle, {
        frame: frames.request(fire),
        timer: timers.request(fire, FRAME_TIMEOUT_MS),
      })
      return handle
    },
    cancel(handle) {
      const pending = live.get(handle)
      if (!pending) return
      live.delete(handle)
      frames.cancel(pending.frame)
      timers.cancel(pending.timer)
    },
  }
}

export const animationFrames: FrameScheduler = frameOrTimeout(
  {
    request: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle),
  },
  {
    request: (callback, ms) => window.setTimeout(callback, ms),
    cancel: (handle) => window.clearTimeout(handle),
  },
)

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
