import { describe, expect, it } from 'vitest'
import { type MidiMessage, parseMidi } from './midi-parse.js'

describe('parseMidi', () => {
  it.each<[string, number[], MidiMessage | null]>([
    // Notes, on any channel (omni).
    ['note-on', [0x90, 60, 100], { type: 'noteOn', channel: 1, note: 60, velocity: 100 }],
    [
      'note-on, channel 16',
      [0x9f, 127, 1],
      { type: 'noteOn', channel: 16, note: 127, velocity: 1 },
    ],
    // Velocity 0 is a note-off (running-status keyboards send nothing else).
    ['note-on at velocity 0 = note-off', [0x90, 60, 0], { type: 'noteOff', channel: 1, note: 60 }],
    // Its release velocity is dropped: the noteOff command has no velocity field.
    [
      'note-off (release velocity dropped)',
      [0x80, 60, 64],
      { type: 'noteOff', channel: 1, note: 60 },
    ],
    ['note-off, channel 10', [0x89, 36, 0], { type: 'noteOff', channel: 10, note: 36 }],
    // CC64 sustain: ≥ 64 is down.
    ['CC64 127 = pedal down', [0xb0, 64, 127], { type: 'sustain', channel: 1, on: true }],
    ['CC64 64 = pedal down', [0xb0, 64, 64], { type: 'sustain', channel: 1, on: true }],
    ['CC64 63 = pedal up', [0xb0, 64, 63], { type: 'sustain', channel: 1, on: false }],
    ['CC64 0 = pedal up, channel 4', [0xb3, 64, 0], { type: 'sustain', channel: 4, on: false }],
    // CC66 sostenuto and CC67 soft (#169): pedals like CC64, never a learnable cc.
    ['CC66 64 = sostenuto down', [0xb0, 66, 64], { type: 'sostenuto', channel: 1, on: true }],
    ['CC66 63 = sostenuto up', [0xb2, 66, 63], { type: 'sostenuto', channel: 3, on: false }],
    ['CC67 127 = soft down', [0xb0, 67, 127], { type: 'soft', channel: 1, on: true }],
    ['CC67 0 = soft up', [0xb0, 67, 0], { type: 'soft', channel: 1, on: false }],
    ['CC65 is still a knob', [0xb0, 65, 10], { type: 'cc', channel: 1, controller: 65, value: 10 }],
    ['CC68 is still a knob', [0xb0, 68, 10], { type: 'cc', channel: 1, controller: 68, value: 10 }],
    // CC1 mod wheel → 0..1.
    ['CC1 0', [0xb0, 1, 0], { type: 'mod', channel: 1, value: 0 }],
    ['CC1 127', [0xb0, 1, 127], { type: 'mod', channel: 1, value: 1 }],
    ['CC1 64', [0xb0, 1, 64], { type: 'mod', channel: 1, value: 64 / 127 }],
    // 14-bit pitch bend (LSB first) → −1..1, centre 8192 = 0, both ends reach ±1.
    ['bend centre', [0xe0, 0x00, 0x40], { type: 'bend', channel: 1, value: 0 }],
    ['bend full down', [0xe0, 0x00, 0x00], { type: 'bend', channel: 1, value: -1 }],
    ['bend full up', [0xe0, 0x7f, 0x7f], { type: 'bend', channel: 1, value: 1 }],
    ['bend half down', [0xe0, 0x00, 0x20], { type: 'bend', channel: 1, value: -0.5 }],
    [
      'bend one step up, channel 2',
      [0xe1, 0x01, 0x40],
      { type: 'bend', channel: 2, value: 1 / 8191 },
    ],
    // Channel-mode messages: all notes off (CC123), all sound off (CC120), and the
    // omni / mono / poly switches (124–127), which turn all notes off too.
    ['CC123 all notes off', [0xb0, 123, 0], { type: 'allNotesOff', channel: 1 }],
    ['CC120 all sound off', [0xb0, 120, 0], { type: 'allNotesOff', channel: 1 }],
    ['CC124 omni off', [0xb0, 124, 0], { type: 'allNotesOff', channel: 1 }],
    ['CC127 poly on', [0xb0, 127, 0], { type: 'allNotesOff', channel: 1 }],
    ['CC121 reset all controllers', [0xb0, 121, 0], { type: 'resetControllers', channel: 1 }],
    [
      'CC122 local control: a mode message, never a knob',
      [0xb0, 122, 0],
      { type: 'other', channel: 1 },
    ],
    // Another controller: a cc, with its raw value, for a knob that learned it (#93).
    ['CC7 volume', [0xb0, 7, 100], { type: 'cc', channel: 1, controller: 7, value: 100 }],
    ['CC74 on channel 16', [0xbf, 74, 0], { type: 'cc', channel: 16, controller: 74, value: 0 }],
    ['CC0 bank select', [0xb0, 0, 127], { type: 'cc', channel: 1, controller: 0, value: 127 }],
    ['CC119', [0xb0, 119, 1], { type: 'cc', channel: 1, controller: 119, value: 1 }],
    // Other channel messages: no command, but a message (activity).
    ['program change', [0xc0, 5], { type: 'other', channel: 1 }],
    ['channel pressure', [0xd0, 90], { type: 'other', channel: 1 }],
    ['poly aftertouch, channel 3', [0xa2, 60, 90], { type: 'other', channel: 3 }],
    // System realtime and common: not a message the instrument reads, nor activity.
    ['clock', [0xf8], null],
    ['active sensing', [0xfe], null],
    ['start', [0xfa], null],
    ['song position', [0xf2, 0, 0], null],
    ['SysEx (never asked for)', [0xf0, 0x7e, 0x7f, 0xf7], null],
    // Malformed: dropped, never a command.
    ['empty', [], null],
    ['a data byte with no status', [60, 100], null],
    ['note-on missing its velocity', [0x90, 60], null],
    ['note-on with a data byte ≥ 128', [0x90, 200, 100], null],
    ['bend missing its MSB', [0xe0, 0], null],
    ['CC missing its value', [0xb0, 64], null],
  ])('%s', (_label, bytes, expected) => {
    expect(parseMidi(Uint8Array.from(bytes))).toEqual(expected)
  })

  it('reads a plain array too (what a test or a fake port hands over)', () => {
    expect(parseMidi([0x90, 64, 90])).toEqual({
      type: 'noteOn',
      channel: 1,
      note: 64,
      velocity: 90,
    })
  })

  it('every bend value is inside −1..1', () => {
    for (let value = 0; value < 16384; value++) {
      const parsed = parseMidi([0xe0, value & 0x7f, value >> 7])
      expect(parsed?.type).toBe('bend')
      const bend = (parsed as { value: number }).value
      expect(bend).toBeGreaterThanOrEqual(-1)
      expect(bend).toBeLessThanOrEqual(1)
    }
  })
})
