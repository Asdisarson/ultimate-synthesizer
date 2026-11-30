import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MIDI_LEARN,
  isLearnable,
  learnTargetKey,
  learnTargetSchema,
  type MidiLearnState,
  mappingFor,
  mappingOf,
  midiMappingSchema,
  PICKUP_START,
  pickup,
} from './midi-learn.js'

const cutoff = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const
const pan = { kind: 'strip', engine: 'fm', control: 'pan' } as const

describe('MIDI learn mappings (#93)', () => {
  it('starts with no mappings and nothing learning', () => {
    expect(DEFAULT_MIDI_LEARN).toEqual({ mappings: [], learning: null })
  })

  it('a knob may learn any controller but the mod wheel, the three pedals and the channel-mode messages', () => {
    const learnable = Array.from({ length: 128 }, (_, cc) => cc).filter(isLearnable)
    expect(learnable).toHaveLength(116)
    for (const cc of [1, 64, 66, 67, 120, 121, 123, 127]) expect(isLearnable(cc)).toBe(false)
    for (const cc of [0, 2, 7, 63, 65, 68, 74, 119]) expect(isLearnable(cc)).toBe(true)
    expect(isLearnable(7.5)).toBe(false)
    expect(isLearnable(-1)).toBe(false)
  })

  it('a mapping names a channel 1–16, a learnable controller and a knob', () => {
    expect(midiMappingSchema.parse({ channel: 1, controller: 74, target: cutoff })).toEqual({
      channel: 1,
      controller: 74,
      target: cutoff,
    })
    expect(() => midiMappingSchema.parse({ channel: 0, controller: 74, target: cutoff })).toThrow()
    expect(() => midiMappingSchema.parse({ channel: 17, controller: 74, target: cutoff })).toThrow()
    expect(() => midiMappingSchema.parse({ channel: 1, controller: 1, target: cutoff })).toThrow(
      /mod wheel/,
    )
    expect(() => midiMappingSchema.parse({ channel: 1, controller: 64, target: cutoff })).toThrow()
    // The sostenuto and soft pedals are the instrument's own since #169.
    for (const controller of [66, 67]) {
      expect(() => midiMappingSchema.parse({ channel: 1, controller, target: cutoff })).toThrow(
        /sostenuto/,
      )
    }
    expect(() => midiMappingSchema.parse({ channel: 1, controller: 123, target: cutoff })).toThrow()
    expect(() => midiMappingSchema.parse({ channel: 1, controller: 128, target: cutoff })).toThrow()
  })

  it('a target is a modulation target or a macro knob', () => {
    expect(learnTargetSchema.parse({ kind: 'macro', index: 7 })).toEqual({
      kind: 'macro',
      index: 7,
    })
    expect(learnTargetSchema.parse(pan)).toEqual(pan)
    expect(
      learnTargetSchema.parse({ kind: 'insert', engine: 'fm', slot: 2, param: 'driveDb' }),
    ).toEqual({ kind: 'insert', engine: 'fm', slot: 2, param: 'driveDb' })
    expect(() => learnTargetSchema.parse({ kind: 'macro', index: 8 })).toThrow()
    expect(() => learnTargetSchema.parse({ kind: 'master' })).toThrow()
  })

  it('keys one per knob, the modulation’s for its kinds', () => {
    expect(learnTargetKey(cutoff)).toBe('param:subtractive:cutoff')
    expect(learnTargetKey(pan)).toBe('strip:fm:pan')
    expect(learnTargetKey({ kind: 'macro', index: 3 })).toBe('macro:3')
  })

  it('finds a mapping by its controller or by its knob', () => {
    const state: MidiLearnState = {
      mappings: [
        { channel: 1, controller: 74, target: cutoff },
        { channel: 2, controller: 74, target: pan },
      ],
      learning: null,
    }
    expect(mappingFor(state, 2, 74)?.target).toEqual(pan)
    expect(mappingFor(state, 3, 74)).toBeUndefined()
    expect(mappingOf(state, cutoff)?.channel).toBe(1)
    expect(mappingOf(state, { kind: 'macro', index: 0 })).toBeUndefined()
  })
})

describe('pickup', () => {
  it('writes nothing until the controller reaches or crosses the knob', () => {
    // Knob at 2000; the controller shows up below it.
    const first = pickup(PICKUP_START, 750, 2000)
    expect(first.value).toBeNull()
    expect(first.state).toEqual({ caught: false, last: 750, wrote: null })
    // Still below: nothing.
    const second = pickup(first.state, 1900, 2000)
    expect(second.value).toBeNull()
    // Past it: caught, and the knob takes the controller's value.
    const third = pickup(second.state, 4600, 2000)
    expect(third.value).toBe(4600)
    expect(third.state).toEqual({ caught: true, last: 4600, wrote: 4600 })
    // Caught: every move writes while the knob holds what it wrote.
    const fourth = pickup(third.state, 3000, 4600)
    expect(fourth.value).toBe(3000)
  })

  it('an exact hit catches at once', () => {
    expect(pickup(PICKUP_START, 2000, 2000).value).toBe(2000)
  })

  it('the knob moved by another hand: the controller must cross it again', () => {
    const caught = pickup(PICKUP_START, 2000, 2000).state
    // The mouse took the knob to 500 since the controller wrote 2000.
    const lost = pickup(caught, 1800, 500)
    expect(lost.value).toBeNull()
    expect(lost.state.caught).toBe(false)
    // Coming down through 500 from 1800 catches it again.
    const again = pickup(lost.state, 400, 500)
    expect(again.value).toBe(400)
    expect(again.state.caught).toBe(true)
  })

  it('crosses from either side', () => {
    const above = pickup(PICKUP_START, 10, 5).state
    expect(pickup(above, 2, 5).value).toBe(2)
    const below = pickup(PICKUP_START, 2, 5).state
    expect(pickup(below, 10, 5).value).toBe(10)
  })
})
