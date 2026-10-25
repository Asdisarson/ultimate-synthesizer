import { describe, expect, it, vi } from 'vitest'
import { createStore } from './store.js'

describe('createStore', () => {
  it('starts from its initial state and notifies subscribers when a new state replaces it', () => {
    const store = createStore({ count: 0 })
    const listener = vi.fn()
    store.subscribe(listener)

    store.set({ count: 1 })
    store.update((state) => ({ count: state.count + 1 }))

    expect(store.getState()).toEqual({ count: 2 })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('notifies no one when an update hands back the same state', () => {
    const initial = { count: 0 }
    const store = createStore(initial)
    const listener = vi.fn()
    store.subscribe(listener)

    store.update((state) => state)
    store.set(initial)

    expect(store.getState()).toBe(initial)
    expect(listener).not.toHaveBeenCalled()
  })

  it('stops notifying a subscriber once it unsubscribes, and only that one', () => {
    const store = createStore(0)
    const kept = vi.fn()
    const dropped = vi.fn()
    store.subscribe(kept)
    const unsubscribe = store.subscribe(dropped)

    unsubscribe()
    store.set(1)

    expect(kept).toHaveBeenCalledOnce()
    expect(dropped).not.toHaveBeenCalled()
  })

  it('reaches every subscriber even when one unsubscribes another mid-notify', () => {
    const store = createStore(0)
    const second = vi.fn()
    let unsubscribeSecond = () => {}
    store.subscribe(() => unsubscribeSecond())
    unsubscribeSecond = store.subscribe(second)
    const third = vi.fn()
    store.subscribe(third)

    store.set(1)

    expect(third).toHaveBeenCalledOnce()
    // The state it was notified about is the one a listener reads.
    expect(store.getState()).toBe(1)
  })

  it('lets a subscriber read the new state when it is notified', () => {
    const store = createStore('a')
    const seen: string[] = []
    store.subscribe(() => seen.push(store.getState()))
    store.set('b')
    expect(seen).toEqual(['b'])
  })
})
