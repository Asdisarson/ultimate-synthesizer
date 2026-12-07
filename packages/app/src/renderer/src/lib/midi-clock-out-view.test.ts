import { describe, expect, it } from 'vitest'
import {
  CLOCK_OUT_OFF,
  clockOutOptions,
  clockOutValue,
  pickedClockOut,
} from './midi-clock-out-view.js'

const outputs = [
  { id: 'a', name: 'IAC Driver Bus 1' },
  { id: 'b', name: 'Elektron' },
]

describe('the MIDI clock out picker (#134)', () => {
  it('offers Off first, then each connected output', () => {
    expect(clockOutOptions(outputs, null)).toEqual([
      { value: CLOCK_OUT_OFF, label: 'Off' },
      { value: 'a', label: 'IAC Driver Bus 1' },
      { value: 'b', label: 'Elektron' },
    ])
  })

  it('keeps a saved output that is not connected in the list, so the choice stays visible', () => {
    expect(clockOutOptions(outputs, 'gone').at(-1)).toEqual({
      value: 'gone',
      label: 'Saved output (not connected)',
    })
  })

  it('maps the setting to the select value and back', () => {
    expect(clockOutValue(null)).toBe(CLOCK_OUT_OFF)
    expect(clockOutValue('a')).toBe('a')
    expect(pickedClockOut(CLOCK_OUT_OFF)).toBeNull()
    expect(pickedClockOut('a')).toBe('a')
  })
})
