import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QUIT_DEADLINE_MS, runQuitSequence } from './quit-sequence.js'

/** The will-quit sequence under its deadline (#41 review), on fake timers. */

let logged: string[]
let exit: ReturnType<typeof vi.fn<() => void>>

beforeEach(() => {
  vi.useFakeTimers()
  logged = []
  exit = vi.fn()
})

afterEach(() => {
  vi.useRealTimers()
})

const log = (line: string) => logged.push(line)
const hang = () => new Promise<never>(() => {})

describe('runQuitSequence', () => {
  it('a step that hangs: exits at the 15 s deadline, once, naming what it cut', async () => {
    const after = vi.fn(async () => {})
    let done = false
    const quit = runQuitSequence(
      [
        { name: 'saving settings', run: async () => {} },
        { name: 'saving engine state', run: hang },
        { name: 'closing the log', run: after },
      ],
      { exit, log },
    ).then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(QUIT_DEADLINE_MS - 1)
    expect(exit).not.toHaveBeenCalled()
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await quit
    expect(exit).toHaveBeenCalledTimes(1)
    expect(after).not.toHaveBeenCalled()
    expect(logged).toEqual([
      '[usyn] quit took longer than 15 s: exiting with saving engine state unfinished, and closing the log never run',
    ])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(exit).toHaveBeenCalledTimes(1)
  })

  it('two slow steps that each fit, but not together, are cut by the one deadline', async () => {
    const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 10_000))
    const quit = runQuitSequence(
      [
        { name: 'saving settings', run: slow },
        { name: 'saving engine state', run: slow },
      ],
      { exit, log },
    )
    await vi.advanceTimersByTimeAsync(QUIT_DEADLINE_MS)
    await quit
    expect(exit).toHaveBeenCalledTimes(1)
    expect(logged[0]).toMatch(/exiting with saving engine state unfinished$/)
  })

  it('a quick quit exits at once, logs nothing and leaves no timer behind', async () => {
    const order: string[] = []
    await runQuitSequence(
      [
        { name: 'a', run: async () => order.push('a') },
        { name: 'b', run: async () => order.push('b') },
      ],
      { exit: () => order.push('exit'), log },
    )
    expect(order).toEqual(['a', 'b', 'exit'])
    expect(logged).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a step that fails is logged, and the rest still run', async () => {
    const after = vi.fn(async () => {})
    await runQuitSequence(
      [
        {
          name: 'saving settings',
          run: async () => {
            throw new Error('disk full')
          },
        },
        { name: 'saving engine state', run: after },
      ],
      { exit, log },
    )
    expect(after).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(logged).toEqual(['[usyn] quit: saving settings failed: disk full'])
  })
})
