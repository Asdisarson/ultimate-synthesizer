import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { HISTORY_QUIET_MS } from '../lib/param-history.js'
import type { InstrumentState } from './instrument.js'
import { createStore } from './store.js'
import { createUndo } from './undo.js'

function rig() {
  let time = 0
  const timers: { at: number; run: () => void }[] = []
  const state = (cutoff: number) =>
    ({ rack: { params: { subtractive: { cutoff, res: 0.2 } } } }) as unknown as InstrumentState
  const instrument = createStore<InstrumentState>(state(2000))
  const send = vi.fn(async (_cmd: EngineCommandInput) => {})
  const flush = vi.fn()
  const { store, actions } = createUndo({
    instrument,
    flush,
    send,
    now: () => time,
    setTimeout: (run, ms) => timers.push({ at: time + ms, run }),
  })
  const advance = (ms: number) => {
    time += ms
    for (const timer of timers.splice(0)) {
      if (timer.at <= time) timer.run()
      else timers.push(timer)
    }
  }
  return { instrument, state, send, flush, store, actions, advance }
}

describe('undo, wired (#221)', () => {
  it("a settled change can be undone: the params go back through setParams, after the editor's flush", () => {
    const { instrument, state, send, flush, store, actions, advance } = rig()
    expect(store.getState()).toEqual({ undo: [], redo: [] })
    instrument.set(state(500))
    expect(store.getState().undo).toEqual(['subtractive'])
    advance(HISTORY_QUIET_MS + 50)
    actions.undo('subtractive')
    expect(flush).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith({
      op: 'setParams',
      engine: 'subtractive',
      params: { cutoff: 2000 },
    })
    // Main's echo: no new step, and the redo is on offer.
    instrument.set(state(2000))
    advance(HISTORY_QUIET_MS + 50)
    expect(store.getState()).toEqual({ undo: [], redo: ['subtractive'] })
    actions.redo('subtractive')
    expect(send).toHaveBeenLastCalledWith({
      op: 'setParams',
      engine: 'subtractive',
      params: { cutoff: 500 },
    })
  })

  it('with nothing to undo it sends nothing', () => {
    const { send, actions } = rig()
    actions.undo('subtractive')
    actions.redo('fm')
    expect(send).not.toHaveBeenCalled()
  })
})
