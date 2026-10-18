import { describe, expect, it, vi } from 'vitest'
import type { SequencedEvent, UiSnapshot } from '../../../shared/ipc-contract.js'
import { syncWithMain } from './sync.js'

/** Main as the window sees it: an event stream, and a snapshot answered when the test says. */
function fakeMain() {
  const listeners = new Set<(event: SequencedEvent) => void>()
  let answer!: (snapshot: UiSnapshot) => void
  let refuse!: (err: Error) => void
  const getSnapshot = vi.fn(
    () =>
      new Promise<UiSnapshot>((resolve, reject) => {
        answer = resolve
        refuse = reject
      }),
  )
  return {
    source: {
      onEvent(callback: (event: SequencedEvent) => void) {
        listeners.add(callback)
        return () => {
          listeners.delete(callback)
        }
      },
      getSnapshot,
    },
    getSnapshot,
    listeners,
    post(seq: number, line = `line ${seq}`) {
      for (const listener of listeners) listener({ kind: 'post', line, seq })
    },
    answer: (seq: number) => answer({ seq } as UiSnapshot),
    refuse: (err: Error) => refuse(err),
  }
}

function recorder() {
  const applied: string[] = []
  return {
    applied,
    target: {
      snapshot: (snapshot: UiSnapshot) => applied.push(`snapshot@${snapshot.seq}`),
      event: (event: SequencedEvent) => applied.push(`event@${event.seq}`),
    },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('syncWithMain', () => {
  it('subscribes before it asks for the snapshot, so no event can fall between the two', () => {
    const main = fakeMain()
    const order: string[] = []
    const onEvent = main.source.onEvent
    main.source.onEvent = (callback) => {
      order.push('subscribe')
      return onEvent(callback)
    }
    main.getSnapshot.mockImplementationOnce(() => {
      order.push('snapshot')
      return new Promise(() => {})
    })
    syncWithMain(main.source, recorder().target, () => {})
    expect(order).toEqual(['subscribe', 'snapshot'])
  })

  it('holds events back until the snapshot, then replays only those newer than it, in order', async () => {
    const main = fakeMain()
    const { applied, target } = recorder()
    syncWithMain(main.source, target, () => {})

    main.post(4)
    main.post(5)
    main.post(6)
    expect(applied).toEqual([])
    main.answer(5) // read in main after event 5 was sent: it holds 4 and 5
    await settle()

    expect(applied).toEqual(['snapshot@5', 'event@6'])
  })

  it('applies live events once, in seq order: one not newer than the last applied is dropped', async () => {
    const main = fakeMain()
    const { applied, target } = recorder()
    syncWithMain(main.source, target, () => {})
    main.answer(5)
    await settle()

    main.post(5)
    main.post(6)
    main.post(6)
    main.post(3)
    main.post(7)

    expect(applied).toEqual(['snapshot@5', 'event@6', 'event@7'])
  })

  it('stops for good when stopped — even a snapshot that answers afterwards is not applied', async () => {
    const main = fakeMain()
    const { applied, target } = recorder()
    const stop = syncWithMain(main.source, target, () => {})
    main.post(1)
    stop()
    main.answer(0)
    await settle()
    main.post(2)
    expect(applied).toEqual([])
    expect(main.listeners.size).toBe(0)
  })

  it('reports a refused snapshot and carries on with the events, so the window still mirrors main', async () => {
    const main = fakeMain()
    const { applied, target } = recorder()
    const onError = vi.fn()
    syncWithMain(main.source, target, onError)
    main.post(1)
    main.refuse(new Error('no handler for sc:getSnapshot'))
    await settle()
    main.post(2)

    expect(onError).toHaveBeenCalledWith(new Error('no handler for sc:getSnapshot'))
    expect(applied).toEqual(['event@1', 'event@2'])
  })

  it('reports a snapshot that fails to apply and still goes live, so events never queue forever', async () => {
    const main = fakeMain()
    const applied: string[] = []
    const onError = vi.fn()
    const target = {
      snapshot: () => {
        throw new Error('bad snapshot')
      },
      event: (event: SequencedEvent) => applied.push(`event@${event.seq}`),
    }
    syncWithMain(main.source, target, onError)
    main.post(1)
    main.post(3)
    main.answer(2)
    await settle()
    main.post(4)

    expect(onError).toHaveBeenCalledWith(new Error('bad snapshot'))
    expect(applied).toEqual(['event@3', 'event@4'])
  })
})
