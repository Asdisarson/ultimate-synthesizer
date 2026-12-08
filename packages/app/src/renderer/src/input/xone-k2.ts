/**
 * The Allen & Heath Xone:K2 as MIDI, pure: what each of its controls sends and
 * which note lights each LED. From the K2's user guide (AP8509, "MIDI
 * implementation send / return"), with latching layers off, the state it ships
 * in. Everything is on the K2's one channel.
 *
 *   top encoders        CC 0-3, relative; their pushes notes 52-55
 *   pots, three rows    CC 4-7, 8-11, 12-15
 *   buttons under them  notes 48-51, 44-47, 40-43
 *   faders              CC 16-19
 *   matrix A-P          notes 36-39, 32-35, 28-31, 24-27
 *   Layer, Shift        notes 12, 15 ("Exit setup" is the Shift switch)
 *   bottom encoders     CC 20, 21, relative; their pushes notes 13, 14
 *
 * An encoder sends its turn in two's complement: 1 is one click clockwise, 127
 * one click counter-clockwise. A switch sends a note on at 127 and a note off.
 * An LED is lit by a note on sent back: the switch's own note is red, 36 above
 * it amber, 72 above green (Layer and Shift: 4 and 8 above), and put out by a
 * note off for the note that lit it. The bottom encoders have no LED.
 *
 * This reads the raw bytes itself, not `parseMidi`: on a K2, CC1 is an
 * encoder, not the mod wheel.
 */

/** How a K2's ports are named ("XONE:K2", by macOS sometimes with a suffix). */
export function isXoneK2(name: string | null | undefined): boolean {
  return typeof name === 'string' && /xone:?\s?k2/i.test(name)
}

export const K2_COLUMNS = 4
export const K2_PADS = 16

export type K2Turnable =
  | { readonly kind: 'encoder'; readonly column: number }
  | { readonly kind: 'scroll'; readonly side: 'left' | 'right' }

export type K2Movable =
  | { readonly kind: 'pot'; readonly row: number; readonly column: number }
  | { readonly kind: 'fader'; readonly column: number }

export type K2Switch =
  | { readonly kind: 'encoderPush'; readonly column: number }
  | { readonly kind: 'button'; readonly row: number; readonly column: number }
  /** The matrix, A-P as 0-15, left to right and top to bottom. */
  | { readonly kind: 'pad'; readonly index: number }
  | { readonly kind: 'layer' }
  | { readonly kind: 'shift' }
  | { readonly kind: 'scrollPush'; readonly side: 'left' | 'right' }

export type K2Event =
  /** Clicks turned: positive clockwise. */
  | { readonly type: 'turn'; readonly control: K2Turnable; readonly steps: number }
  /** A pot or fader at `value`, 0-127. */
  | { readonly type: 'move'; readonly control: K2Movable; readonly value: number }
  | { readonly type: 'press'; readonly control: K2Switch }
  | { readonly type: 'release'; readonly control: K2Switch }

export interface K2Message {
  /** 1-16. */
  readonly channel: number
  readonly event: K2Event
}

const ENCODER_PUSH = 52
const BUTTON_ROWS = [48, 44, 40] as const
const PAD_ROWS = [36, 32, 28, 24] as const
const LAYER = 12
const SCROLL_PUSH_LEFT = 13
const SCROLL_PUSH_RIGHT = 14
const SHIFT = 15

function switchOf(note: number): K2Switch | null {
  if (note === LAYER) return { kind: 'layer' }
  if (note === SHIFT) return { kind: 'shift' }
  if (note === SCROLL_PUSH_LEFT) return { kind: 'scrollPush', side: 'left' }
  if (note === SCROLL_PUSH_RIGHT) return { kind: 'scrollPush', side: 'right' }
  if (note >= ENCODER_PUSH && note < ENCODER_PUSH + K2_COLUMNS) {
    return { kind: 'encoderPush', column: note - ENCODER_PUSH }
  }
  for (const [row, base] of BUTTON_ROWS.entries()) {
    if (note >= base && note < base + K2_COLUMNS)
      return { kind: 'button', row, column: note - base }
  }
  for (const [row, base] of PAD_ROWS.entries()) {
    if (note >= base && note < base + K2_COLUMNS) {
      return { kind: 'pad', index: row * K2_COLUMNS + (note - base) }
    }
  }
  return null
}

function controlChange(controller: number, value: number): K2Event | null {
  const relative = (control: K2Turnable): K2Event | null => {
    // Two's complement in seven bits; 0 and 64 are no turn at all.
    const steps = value < 64 ? value : value - 128
    return steps === 0 || value === 64 ? null : { type: 'turn', control, steps }
  }
  if (controller < 4) return relative({ kind: 'encoder', column: controller })
  if (controller < 16) {
    const row = Math.floor((controller - 4) / K2_COLUMNS)
    return { type: 'move', control: { kind: 'pot', row, column: controller % K2_COLUMNS }, value }
  }
  if (controller < 20)
    return { type: 'move', control: { kind: 'fader', column: controller - 16 }, value }
  if (controller === 20) return relative({ kind: 'scroll', side: 'left' })
  if (controller === 21) return relative({ kind: 'scroll', side: 'right' })
  return null
}

/**
 * One message from a K2's port as the control that sent it, or null for
 * anything that is no K2 control with latching layers off (it is dropped: a
 * K2's messages are never notes).
 */
export function decodeK2(data: ArrayLike<number> | null): K2Message | null {
  if (!data || data.length < 3) return null
  const status = data[0] ?? 0
  const kind = status & 0xf0
  const channel = (status & 0x0f) + 1
  const first = (data[1] ?? 0) & 0x7f
  const second = (data[2] ?? 0) & 0x7f
  if (kind === 0xb0) {
    const event = controlChange(first, second)
    return event && { channel, event }
  }
  if (kind !== 0x90 && kind !== 0x80) return null
  const control = switchOf(first)
  if (!control) return null
  const down = kind === 0x90 && second > 0
  return { channel, event: { type: down ? 'press' : 'release', control } }
}

export type K2Colour = 'red' | 'amber' | 'green'
export const K2_COLOURS: readonly K2Colour[] = ['red', 'amber', 'green']

/** An LED, named by its switch's own note (the red one). */
export type K2Led = number

/** The LED of a switch; null for the bottom encoders' pushes, which have none. */
export function ledOf(control: K2Switch): K2Led | null {
  switch (control.kind) {
    case 'encoderPush':
      return ENCODER_PUSH + control.column
    case 'button':
      return (BUTTON_ROWS[control.row] ?? 0) + control.column
    case 'pad':
      return (PAD_ROWS[Math.floor(control.index / K2_COLUMNS)] ?? 0) + (control.index % K2_COLUMNS)
    case 'layer':
      return LAYER
    case 'shift':
      return SHIFT
    case 'scrollPush':
      return null
  }
}

/** Every LED the K2 has. */
export const K2_LEDS: readonly K2Led[] = [
  ...[ENCODER_PUSH, ...BUTTON_ROWS, ...PAD_ROWS].flatMap((base) =>
    Array.from({ length: K2_COLUMNS }, (_, column) => base + column),
  ),
  LAYER,
  SHIFT,
]

/** The note that lights `led` in `colour`. */
export function ledNote(led: K2Led, colour: K2Colour): number {
  const step = led < PAD_ROWS[3] ? 4 : 36
  return led + step * K2_COLOURS.indexOf(colour)
}

/** The bytes that light `led` in `colour` on `channel` (1-16). */
export function ledOn(channel: number, led: K2Led, colour: K2Colour): number[] {
  return [0x90 | (channel - 1), ledNote(led, colour), 127]
}

/** The bytes that put out `led` lit in `colour`. */
export function ledOff(channel: number, led: K2Led, colour: K2Colour): number[] {
  return [0x80 | (channel - 1), ledNote(led, colour), 0]
}
