import { EventEmitter } from 'node:events'

// Listener maps need contravariant arg tuples, hence `any[]` rather than `unknown[]`.
// biome-ignore lint/suspicious/noExplicitAny: variance requirement
type ListenerMap<T> = { [K in keyof T]: (...args: any[]) => void }

/** Minimal typed wrapper over node's EventEmitter — no dependency, full inference. */
export class TypedEmitter<T extends ListenerMap<T>> {
  #emitter = new EventEmitter()

  constructor() {
    this.#emitter.setMaxListeners(50)
  }

  on<K extends keyof T & string>(event: K, listener: T[K]): this {
    this.#emitter.on(event, listener)
    return this
  }

  once<K extends keyof T & string>(event: K, listener: T[K]): this {
    this.#emitter.once(event, listener)
    return this
  }

  off<K extends keyof T & string>(event: K, listener: T[K]): this {
    this.#emitter.off(event, listener)
    return this
  }

  listenerCount<K extends keyof T & string>(event: K): number {
    return this.#emitter.listenerCount(event)
  }

  protected emit<K extends keyof T & string>(event: K, ...args: Parameters<T[K]>): boolean {
    return this.#emitter.emit(event, ...args)
  }

  /**
   * Snapshot of an event's listeners, for subclasses that call each one in
   * isolation. Raw, so a `once` listener is its self-removing wrapper; a copy,
   * so a listener that calls `off()` mid-dispatch can't make the next one skip.
   */
  protected listeners<K extends keyof T & string>(event: K): T[K][] {
    return this.#emitter.rawListeners(event) as T[K][]
  }

  removeAllListeners(): this {
    this.#emitter.removeAllListeners()
    return this
  }
}
