/**
 * A hand-rolled external store (no state library): one immutable value,
 * replaced whole, read through React's `useSyncExternalStore`. A component
 * reads a slice with `useStore(store, selector)` and re-renders only when that
 * slice changes by `Object.is` — so a selector must hand back the same
 * reference for an unchanged slice (the reducers share structure for that).
 */
import { useSyncExternalStore } from 'react'

export interface Store<S> {
  getState(): S
  /** Replace the state; subscribers run only if it is a different value. */
  set(next: S): void
  update(updater: (state: S) => S): void
  /** Returns the unsubscribe. */
  subscribe(listener: () => void): () => void
}

export function createStore<S>(initial: S): Store<S> {
  let state = initial
  const listeners = new Set<() => void>()
  const set = (next: S) => {
    if (Object.is(next, state)) return
    state = next
    // A copy: a listener may unsubscribe itself or another while we notify.
    for (const listener of [...listeners]) listener()
  }
  return {
    getState: () => state,
    set,
    update: (updater) => set(updater(state)),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** A slice of a store; re-renders only when `selector` hands back a different value. */
export function useStore<S, T>(
  store: Pick<Store<S>, 'getState' | 'subscribe'>,
  selector: (state: S) => T,
): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()))
}
