import { describe, expect, it, vi } from 'vitest'
import { createScopeWatch } from './scope-watch.js'

describe('scope watch', () => {
  it('main watches from the first watcher to the last, and hears nothing in between', async () => {
    const send = vi.fn(async (_on: boolean) => {})
    const watch = createScopeWatch(send)
    const mini = watch.watcher()
    const view = watch.watcher()
    await mini(true)
    await view(true)
    await mini(true)
    expect(send.mock.calls).toEqual([[true]])
    await view(false)
    await view(false)
    expect(send.mock.calls).toEqual([[true]])
    await mini(false)
    expect(send.mock.calls).toEqual([[true], [false]])
    await view(true)
    expect(send.mock.calls).toEqual([[true], [false], [true]])
  })

  it('a failed send reaches the watcher that caused it, and the next watcher tries again', async () => {
    let fail = true
    const send = vi.fn(async (_on: boolean) => {
      if (fail) throw new Error('no main')
    })
    const watch = createScopeWatch(send)
    await expect(watch.watcher()(true)).rejects.toThrow('no main')
    fail = false
    await watch.watcher()(true)
    expect(send.mock.calls).toEqual([[true], [true]])
  })
})
