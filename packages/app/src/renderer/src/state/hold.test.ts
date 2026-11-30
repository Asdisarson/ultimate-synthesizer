import type { ClockState } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { createHoldReset, onSessionEnd, tapUnlessMidiClock } from './hold.js'
import { INITIAL_INSTRUMENT_STATE, type InstrumentState } from './instrument.js'
import { createStore } from './store.js'

const withBooted = (state: InstrumentState, booted: boolean): InstrumentState => ({
  ...state,
  app: { ...state.app, booted },
})

const withClockSource = (state: InstrumentState, source: string): InstrumentState => ({
  ...state,
  app: { ...state.app, clock: { ...state.app.clock, source } as InstrumentState['app']['clock'] },
})

describe('createHoldReset', () => {
  it('fires every listener, and an unsubscribed one no more', () => {
    const reset = createHoldReset()
    const calls: string[] = []
    const stopA = reset.subscribe(() => calls.push('a'))
    reset.subscribe(() => calls.push('b'))
    reset.fire()
    stopA()
    reset.fire()
    expect(calls).toStrictEqual(['a', 'b', 'b'])
  })
})

describe('onSessionEnd', () => {
  it('calls back on booted going to stopped only, never while SC stays off', () => {
    const instrument = createStore(withBooted(INITIAL_INSTRUMENT_STATE, false))
    let ends = 0
    onSessionEnd(instrument, () => {
      ends += 1
    })
    // Off to off (any other event with SC off): Hold keeps working.
    instrument.set({ ...instrument.getState() })
    expect(ends).toBe(0)
    instrument.set(withBooted(instrument.getState(), true))
    instrument.set({ ...instrument.getState() })
    expect(ends).toBe(0)
    instrument.set(withBooted(instrument.getState(), false))
    expect(ends).toBe(1)
    instrument.set({ ...instrument.getState() })
    expect(ends).toBe(1)
  })

  it('stops listening once unsubscribed', () => {
    const instrument = createStore(withBooted(INITIAL_INSTRUMENT_STATE, true))
    let ends = 0
    const stop = onSessionEnd(instrument, () => {
      ends += 1
    })
    stop()
    instrument.set(withBooted(instrument.getState(), false))
    expect(ends).toBe(0)
  })
})

describe('tapUnlessMidiClock', () => {
  const clock = (source: string) => ({ source }) as unknown as ClockState

  it('taps once on the internal clock', () => {
    let taps = 0
    tapUnlessMidiClock(clock('internal'), INITIAL_INSTRUMENT_STATE, () => {
      taps += 1
    })
    expect(taps).toBe(1)
  })

  it('does nothing under MIDI clock, as the disabled Tap button', () => {
    let taps = 0
    tapUnlessMidiClock(clock('midi'), INITIAL_INSTRUMENT_STATE, () => {
      taps += 1
    })
    expect(taps).toBe(0)
  })

  it('reads the app state’s clock source before main has sent the clock', () => {
    let taps = 0
    const tap = () => {
      taps += 1
    }
    tapUnlessMidiClock(null, withClockSource(INITIAL_INSTRUMENT_STATE, 'midi'), tap)
    expect(taps).toBe(0)
    tapUnlessMidiClock(null, withClockSource(INITIAL_INSTRUMENT_STATE, 'internal'), tap)
    expect(taps).toBe(1)
  })
})
