import type { RackState } from '@usyn/sc-core'
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { engineRequestTimeoutMs, type RackStateSource, untilPlayable } from './playable.js'

function state(
  unavailable: RackState['unavailable'],
  activeEngine: RackState['activeEngine'] = 'wavetable',
): RackState {
  return { activeEngine, unavailable } as RackState
}

/** A source whose state the test moves on; `listeners` shows what is still subscribed. */
function source(initial: RackState) {
  const listeners = new Set<(s: RackState) => void>()
  return {
    read: vi.fn(async () => initial),
    subscribe: (listener: (s: RackState) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit: (s: RackState) => {
      for (const listener of listeners) listener(s)
    },
    listeners,
  } satisfies RackStateSource & Record<string, unknown>
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
type PlayNotes = Extract<EngineCommandInput, { op: 'playNotes' }>
const play: PlayNotes = { op: 'playNotes', notes: [{ note: 60, start: 0, duration: 0.5 }] }

describe('untilPlayable: a source that closes while it waits', () => {
  it('releases the wait at once with the close reason, not after the full timeout', async () => {
    vi.useFakeTimers()
    try {
      const closed = new AbortController()
      const src = {
        ...source(state({ wavetable: 'installing wavetables…' })),
        signal: closed.signal,
      }
      const waiting = untilPlayable(play, src)
      const outcome = waiting.then(
        () => 'resolved',
        (err: Error) => err.message,
      )
      await vi.advanceTimersByTimeAsync(10)
      closed.abort(new Error('app connection closed (1001 going away)'))
      await vi.advanceTimersByTimeAsync(1)
      expect(await outcome).toBe('app connection closed (1001 going away)')
      expect(src.listeners.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects without reading when the source is already closed', async () => {
    const closed = new AbortController()
    closed.abort(new Error('the headless engine rack was closed'))
    const src = { ...source(state({ wavetable: 'installing wavetables…' })), signal: closed.signal }
    await expect(untilPlayable(play, src)).rejects.toThrow(/rack was closed/)
    expect(src.read).not.toHaveBeenCalled()
  })
})

describe('untilPlayable', () => {
  it('returns at once for a command that plays nothing, without reading', async () => {
    const src = source(state({ wavetable: 'installing wavetables…' }))
    await untilPlayable({ op: 'select', engine: 'fm' }, src)
    expect(src.read).not.toHaveBeenCalled()
  })

  it('returns at once when the engine is playable or failed for good', async () => {
    await untilPlayable(play, source(state({})))
    await untilPlayable(play, source(state({ wavetable: 'wavetables failed: boom' })))
  })

  it('waits for the state event that ends the preparing, then unsubscribes', async () => {
    const src = source(state({ wavetable: 'installing wavetables…' }))
    let done = false
    const waiting = untilPlayable(play, src).then(() => {
      done = true
    })
    await tick()
    expect(done).toBe(false)
    src.emit(state({ wavetable: 'installing wavetables…', sampler: 'loading its sample…' }))
    await tick()
    expect(done).toBe(false)
    src.emit(state({ sampler: 'loading its sample…' }))
    await waiting
    expect(src.listeners.size).toBe(0)
  })

  it('a sample load waits on the engine it names, not the active one', async () => {
    const src = source(state({ granular: 'loading its sample…' }, 'subtractive'))
    let done = false
    const load: EngineCommandInput = { op: 'loadSample', engine: 'granular', path: '/x.wav' }
    const waiting = untilPlayable(load, src).then(() => {
      done = true
    })
    await tick()
    expect(done).toBe(false)
    src.emit(state({}, 'subtractive'))
    await waiting
  })

  it('gives up after its bound, leaving the answer to the rack', async () => {
    vi.useFakeTimers()
    try {
      const src = source(state({ wavetable: 'installing wavetables…' }))
      const waiting = untilPlayable(play, src, 1000)
      await vi.advanceTimersByTimeAsync(1000)
      await waiting
      expect(src.listeners.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('engineRequestTimeoutMs', () => {
  it('keeps the default for short commands', () => {
    expect(engineRequestTimeoutMs({ op: 'select', engine: 'fm' }, 90_000)).toBe(90_000)
    expect(engineRequestTimeoutMs(play, 90_000)).toBe(90_000)
  })

  it('outlasts a long phrase, and its capture tail', () => {
    const long: PlayNotes = { op: 'playNotes', notes: [{ note: 60, start: 20, duration: 10 }] }
    expect(engineRequestTimeoutMs(long, 1000)).toBe(60_000)
    expect(engineRequestTimeoutMs({ ...long, capture: true }, 1000)).toBe(63_250)
  })

  it('outlasts a sample load', () => {
    expect(engineRequestTimeoutMs({ op: 'loadSample', path: '/x.wav' }, 1000)).toBe(90_000)
  })
})
