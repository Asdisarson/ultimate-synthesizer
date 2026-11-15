import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcEvent } from '../shared/ipc-contract.js'
import { EventSequencer } from './event-sequencer.js'

const post = (line: string): IpcEvent => ({ kind: 'post', line })

describe('EventSequencer', () => {
  afterEach(() => vi.restoreAllMocks())

  it('numbers events 1, 2, 3 and exposes the last seq', () => {
    const host = new EventEmitter()
    const sequencer = new EventSequencer(host)
    const seen: number[] = []
    sequencer.subscribe((event) => seen.push(event.seq))
    expect(sequencer.seq).toBe(0)
    host.emit('event', post('a'))
    host.emit('event', post('b'))
    host.emit('event', post('c'))
    expect(seen).toEqual([1, 2, 3])
    expect(sequencer.seq).toBe(3)
  })

  it('hands every listener the same sequenced copy and leaves the original alone', () => {
    const host = new EventEmitter()
    const sequencer = new EventSequencer(host)
    const a = vi.fn()
    const b = vi.fn()
    sequencer.subscribe(a)
    sequencer.subscribe(b)
    const event = post('x')
    host.emit('event', event)
    expect(a).toHaveBeenCalledWith({ kind: 'post', line: 'x', seq: 1 })
    expect(b.mock.calls[0]?.[0]).toBe(a.mock.calls[0]?.[0])
    expect(event).not.toHaveProperty('seq')
  })

  it('a throwing listener does not stop the others, and is logged', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const host = new EventEmitter()
    const sequencer = new EventSequencer(host)
    const before = vi.fn()
    const after = vi.fn()
    sequencer.subscribe(before)
    sequencer.subscribe(() => {
      throw new Error('boom')
    })
    sequencer.subscribe(after)
    host.emit('event', post('x'))
    expect(before).toHaveBeenCalledOnce()
    expect(after).toHaveBeenCalledOnce()
    expect(err).toHaveBeenCalledWith(expect.stringContaining('boom'))
  })

  it('unsubscribe stops delivery, even from inside a listener', () => {
    const host = new EventEmitter()
    const sequencer = new EventSequencer(host)
    const listener = vi.fn()
    const stop = sequencer.subscribe(listener)
    host.emit('event', post('1'))
    stop()
    host.emit('event', post('2'))
    expect(listener).toHaveBeenCalledOnce()
    expect(sequencer.seq).toBe(2)

    const other = vi.fn()
    const stopSelf = sequencer.subscribe(() => stopSelf())
    sequencer.subscribe(other)
    host.emit('event', post('3'))
    host.emit('event', post('4'))
    expect(other).toHaveBeenCalledTimes(2)
  })
})
