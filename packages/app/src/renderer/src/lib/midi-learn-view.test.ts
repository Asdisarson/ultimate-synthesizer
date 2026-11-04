import type { MidiLearnState } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { ccLabel, knobLearn, paramTarget, UNLEARNED } from './midi-learn-view.js'

const cutoff = paramTarget('subtractive', 'cutoff')
const res = paramTarget('subtractive', 'res')

describe('knobLearn', () => {
  it('is unlearned before the snapshot, and the same object for every quiet knob', () => {
    expect(knobLearn(null, cutoff)).toBe(UNLEARNED)
    expect(knobLearn(undefined, cutoff)).toBe(UNLEARNED)
    expect(knobLearn({ mappings: [], learning: null }, cutoff)).toBe(UNLEARNED)
  })

  it('names the controller that moves the knob, and whether it waits for one', () => {
    const state: MidiLearnState = {
      mappings: [{ channel: 2, controller: 74, target: cutoff }],
      learning: res,
    }
    expect(knobLearn(state, cutoff)).toEqual({
      mapped: { channel: 2, controller: 74, target: cutoff },
      learning: false,
    })
    expect(knobLearn(state, res)).toEqual({ mapped: null, learning: true })
    expect(knobLearn(state, paramTarget('fm', 'index'))).toBe(UNLEARNED)
  })

  it('a knob can wait for a new controller while it still has one', () => {
    const state: MidiLearnState = {
      mappings: [{ channel: 1, controller: 7, target: cutoff }],
      learning: cutoff,
    }
    expect(knobLearn(state, cutoff)).toEqual({
      mapped: { channel: 1, controller: 7, target: cutoff },
      learning: true,
    })
  })
})

describe('ccLabel', () => {
  it('reads as the controller and its channel', () => {
    expect(ccLabel({ channel: 1, controller: 74 })).toBe('CC 74 · ch 1')
    expect(ccLabel({ channel: 16, controller: 0 })).toBe('CC 0 · ch 16')
  })
})
