import type { FrameScheduler } from './frame-coalescer.js'

/** Test double: a frame clock the test advances by hand (`frame()`). Not used by the app. */
export class FakeFrames implements FrameScheduler {
  #next = 1
  readonly pending = new Map<number, () => void>()

  request(callback: () => void): number {
    const handle = this.#next++
    this.pending.set(handle, callback)
    return handle
  }

  cancel(handle: number): void {
    this.pending.delete(handle)
  }

  /** Run the callbacks requested so far, as one display frame would. */
  frame(): void {
    const callbacks = [...this.pending.values()]
    this.pending.clear()
    for (const callback of callbacks) callback()
  }
}
