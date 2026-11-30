/**
 * Web MIDI's messages, read (pure). Every channel plays (omni); each message
 * still carries its channel (1–16), which only MIDI learn reads (#93). What
 * the instrument does with each is web-midi.ts's job; this only says what a
 * message is:
 *
 *   note-on, velocity 1–127      noteOn
 *   note-on velocity 0, note-off noteOff (a note-off's release velocity is
 *                                dropped — the noteOff command has none)
 *   CC64                         sustain: ≥ 64 is down
 *   CC66, CC67                   sostenuto, soft (#169): ≥ 64 is down
 *   CC1                          mod wheel, 0..1
 *   pitch bend (14-bit)          −1..1, centre 8192 = 0, both ends reach ±1
 *   CC120, CC123, CC124–127      allNotesOff (all sound off, all notes off,
 *                                and the mode switches, which imply it)
 *   CC121                        resetControllers
 *   CC122 (local control)        other: a channel-mode message, not a knob
 *   any other CC                 cc: the controller and its raw 0–127 value,
 *                                for a knob that learned it
 *   any other channel message    other (it is still activity)
 *
 * System messages (clock, active sensing, SysEx — never asked for) and
 * malformed ones are null: no command, no activity.
 */

import {
  CC_CHANNEL_MODE_FIRST,
  CC_MOD_WHEEL,
  CC_SOFT,
  CC_SOSTENUTO,
  CC_SUSTAIN,
} from '@usyn/sc-core/engines'

export type MidiMessage = { readonly channel: number } & (
  | { readonly type: 'noteOn'; readonly note: number; readonly velocity: number }
  | { readonly type: 'noteOff'; readonly note: number }
  | { readonly type: 'sustain'; readonly on: boolean }
  | { readonly type: 'sostenuto'; readonly on: boolean }
  | { readonly type: 'soft'; readonly on: boolean }
  | { readonly type: 'bend'; readonly value: number }
  | { readonly type: 'mod'; readonly value: number }
  | { readonly type: 'cc'; readonly controller: number; readonly value: number }
  | { readonly type: 'allNotesOff' }
  | { readonly type: 'resetControllers' }
  | { readonly type: 'other' }
)

const NOTE_OFF = 0x80
const NOTE_ON = 0x90
const POLY_PRESSURE = 0xa0
const CONTROL_CHANGE = 0xb0
const PROGRAM_CHANGE = 0xc0
const CHANNEL_PRESSURE = 0xd0
const PITCH_BEND = 0xe0

const CC_RESET_CONTROLLERS = 121
const CC_LOCAL_CONTROL = 122

const BEND_CENTRE = 8192

/** Data bytes each channel message carries, by its status nibble. */
const DATA_BYTES: Record<number, number> = {
  [NOTE_OFF]: 2,
  [NOTE_ON]: 2,
  [POLY_PRESSURE]: 2,
  [CONTROL_CHANGE]: 2,
  [PROGRAM_CHANGE]: 1,
  [CHANNEL_PRESSURE]: 1,
  [PITCH_BEND]: 2,
}

export function parseMidi(data: ArrayLike<number>): MidiMessage | null {
  const status = data[0]
  if (status === undefined || status < 0x80 || status >= 0xf0) return null
  const kind = status & 0xf0
  const channel = (status & 0x0f) + 1
  const needed = DATA_BYTES[kind] ?? 0
  if (data.length < 1 + needed) return null
  for (let i = 1; i <= needed; i++) {
    const byte = data[i] as number
    if (!Number.isInteger(byte) || byte < 0 || byte > 0x7f) return null
  }
  const a = data[1] as number
  const b = data[2] as number

  switch (kind) {
    case NOTE_ON:
      return b === 0
        ? { type: 'noteOff', channel, note: a }
        : { type: 'noteOn', channel, note: a, velocity: b }
    case NOTE_OFF:
      return { type: 'noteOff', channel, note: a }
    case PITCH_BEND: {
      const centred = (a | (b << 7)) - BEND_CENTRE
      return {
        type: 'bend',
        channel,
        value: centred / (centred < 0 ? BEND_CENTRE : BEND_CENTRE - 1),
      }
    }
    case CONTROL_CHANGE:
      return controlChange(channel, a, b)
    default:
      return { type: 'other', channel }
  }
}

function controlChange(channel: number, controller: number, value: number): MidiMessage {
  if (controller === CC_SUSTAIN) return { type: 'sustain', channel, on: value >= 64 }
  if (controller === CC_SOSTENUTO) return { type: 'sostenuto', channel, on: value >= 64 }
  if (controller === CC_SOFT) return { type: 'soft', channel, on: value >= 64 }
  if (controller === CC_MOD_WHEEL) return { type: 'mod', channel, value: value / 127 }
  if (controller >= CC_CHANNEL_MODE_FIRST) {
    // Channel-mode messages (120–127): none is a knob.
    if (controller === CC_RESET_CONTROLLERS) return { type: 'resetControllers', channel }
    if (controller === CC_LOCAL_CONTROL) return { type: 'other', channel }
    return { type: 'allNotesOff', channel }
  }
  return { type: 'cc', channel, controller, value }
}
