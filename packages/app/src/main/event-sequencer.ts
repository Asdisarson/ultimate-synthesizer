import type { IpcEvent, SequencedEvent } from '../shared/ipc-contract.js'

/**
 * Numbers every event the host emits, once, for everyone who mirrors the
 * instrument: the window (`ipc.ts`) and a control surface (`surface/`). One
 * numbering means a snapshot's `seq`, read in the same synchronous step as the
 * state, says exactly which events it already holds, whoever asks.
 */
export class EventSequencer {
  #seq = 0
  readonly #listeners = new Set<(event: SequencedEvent) => void>()

  constructor(host: { on(event: 'event', listener: (event: IpcEvent) => void): unknown }) {
    host.on('event', (event) => this.push(event))
  }

  /** Number an event and send it on: the host's, and main's own (the surface's status). */
  push(event: IpcEvent): void {
    this.#seq += 1
    const sequenced = { ...event, seq: this.#seq }
    for (const listener of [...this.#listeners]) {
      // One listener's failure never costs another its event.
      try {
        listener(sequenced)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] an event listener failed on '${event.kind}': ${reason}`)
      }
    }
  }

  /** The seq of the last event emitted (0 before any). */
  get seq(): number {
    return this.#seq
  }

  /** Hear every event from now on; the returned function stops it. */
  subscribe(listener: (event: SequencedEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }
}
