import { describe, expect, it } from 'vitest'
import { decodeK2, isXoneK2, K2_LEDS, ledNote, ledOf, ledOff, ledOn } from './xone-k2.js'

/** Channel 15, as a K2 ships. */
const CC = 0xbe
const ON = 0x9e
const OFF = 0x8e

describe('isXoneK2', () => {
  it('knows a K2 port by its name, however macOS dresses it', () => {
    expect(isXoneK2('XONE:K2')).toBe(true)
    expect(isXoneK2('XONE:K2 MIDI 1')).toBe(true)
    expect(isXoneK2('Xone K2')).toBe(true)
    expect(isXoneK2('XONE:K3')).toBe(false)
    expect(isXoneK2('IAC Driver Bus 1')).toBe(false)
    expect(isXoneK2(null)).toBe(false)
  })
})

describe('decodeK2', () => {
  it('reads the channel off the status byte', () => {
    expect(decodeK2([0xb0, 16, 5])?.channel).toBe(1)
    expect(decodeK2([CC, 16, 5])?.channel).toBe(15)
  })

  it('reads an encoder turn as clicks in two’s complement, CC1 included', () => {
    expect(decodeK2([CC, 0, 1])?.event).toEqual({
      type: 'turn',
      control: { kind: 'encoder', column: 0 },
      steps: 1,
    })
    // CC1 is the mod wheel anywhere else: on a K2 it is the second encoder.
    expect(decodeK2([CC, 1, 127])?.event).toEqual({
      type: 'turn',
      control: { kind: 'encoder', column: 1 },
      steps: -1,
    })
    expect(decodeK2([CC, 3, 3])?.event).toMatchObject({ steps: 3 })
    expect(decodeK2([CC, 3, 125])?.event).toMatchObject({ steps: -3 })
    expect(decodeK2([CC, 20, 127])?.event).toEqual({
      type: 'turn',
      control: { kind: 'scroll', side: 'left' },
      steps: -1,
    })
    expect(decodeK2([CC, 21, 1])?.event).toMatchObject({
      control: { kind: 'scroll', side: 'right' },
    })
  })

  it('reads no turn from a relative value of 0 or 64', () => {
    expect(decodeK2([CC, 0, 0])).toBeNull()
    expect(decodeK2([CC, 0, 64])).toBeNull()
  })

  it('reads the three pot rows and the faders as positions', () => {
    expect(decodeK2([CC, 4, 0])?.event).toEqual({
      type: 'move',
      control: { kind: 'pot', row: 0, column: 0 },
      value: 0,
    })
    expect(decodeK2([CC, 11, 64])?.event).toEqual({
      type: 'move',
      control: { kind: 'pot', row: 1, column: 3 },
      value: 64,
    })
    expect(decodeK2([CC, 13, 127])?.event).toMatchObject({
      control: { kind: 'pot', row: 2, column: 1 },
    })
    expect(decodeK2([CC, 19, 100])?.event).toEqual({
      type: 'move',
      control: { kind: 'fader', column: 3 },
      value: 100,
    })
  })

  it('reads every switch as a press and a release, never a note', () => {
    expect(decodeK2([ON, 52, 127])?.event).toEqual({
      type: 'press',
      control: { kind: 'encoderPush', column: 0 },
    })
    expect(decodeK2([OFF, 52, 0])?.event).toMatchObject({ type: 'release' })
    // A note on at velocity 0 is a release too.
    expect(decodeK2([ON, 52, 0])?.event).toMatchObject({ type: 'release' })
    expect(decodeK2([ON, 49, 127])?.event).toMatchObject({
      control: { kind: 'button', row: 0, column: 1 },
    })
    expect(decodeK2([ON, 44, 127])?.event).toMatchObject({
      control: { kind: 'button', row: 1, column: 0 },
    })
    expect(decodeK2([ON, 43, 127])?.event).toMatchObject({
      control: { kind: 'button', row: 2, column: 3 },
    })
    expect(decodeK2([ON, 12, 127])?.event).toMatchObject({ control: { kind: 'layer' } })
    expect(decodeK2([ON, 15, 127])?.event).toMatchObject({ control: { kind: 'shift' } })
    expect(decodeK2([ON, 13, 127])?.event).toMatchObject({
      control: { kind: 'scrollPush', side: 'left' },
    })
    expect(decodeK2([ON, 14, 127])?.event).toMatchObject({
      control: { kind: 'scrollPush', side: 'right' },
    })
  })

  it('numbers the matrix A to P from the top left', () => {
    const pad = (note: number) => decodeK2([ON, note, 127])?.event.control
    expect(pad(36)).toEqual({ kind: 'pad', index: 0 })
    expect(pad(39)).toEqual({ kind: 'pad', index: 3 })
    expect(pad(32)).toEqual({ kind: 'pad', index: 4 })
    expect(pad(28)).toEqual({ kind: 'pad', index: 8 })
    expect(pad(27)).toEqual({ kind: 'pad', index: 15 })
  })

  it('drops what is no K2 control: other notes, other controllers, other messages', () => {
    expect(decodeK2([ON, 60, 100])).toBeNull()
    // A latching layer's amber note.
    expect(decodeK2([ON, 36 + 36, 127])).toBeNull()
    expect(decodeK2([CC, 64, 127])).toBeNull()
    expect(decodeK2([0xee, 0, 64])).toBeNull()
    expect(decodeK2([0xf8])).toBeNull()
    expect(decodeK2(null)).toBeNull()
  })
})

describe('the LEDs', () => {
  it('has one for every switch but the bottom encoders’ pushes', () => {
    expect(K2_LEDS).toHaveLength(34)
    expect(new Set(K2_LEDS).size).toBe(34)
    expect(ledOf({ kind: 'scrollPush', side: 'left' })).toBeNull()
    expect(ledOf({ kind: 'pad', index: 5 })).toBe(33)
    expect(ledOf({ kind: 'button', row: 2, column: 0 })).toBe(40)
    expect(ledOf({ kind: 'encoderPush', column: 3 })).toBe(55)
  })

  it('lights red on the switch’s own note, amber 36 above and green 72 above', () => {
    expect(ledNote(36, 'red')).toBe(36)
    expect(ledNote(36, 'amber')).toBe(72)
    expect(ledNote(36, 'green')).toBe(108)
    // The guide's E3, E6, E9 for the first encoder.
    expect([ledNote(52, 'red'), ledNote(52, 'amber'), ledNote(52, 'green')]).toEqual([52, 88, 124])
  })

  it('steps Layer and Shift by four instead', () => {
    expect([ledNote(12, 'red'), ledNote(12, 'amber'), ledNote(12, 'green')]).toEqual([12, 16, 20])
    expect([ledNote(15, 'red'), ledNote(15, 'amber'), ledNote(15, 'green')]).toEqual([15, 19, 23])
  })

  it('never sends a note above 127 or two LEDs the same note', () => {
    const notes = K2_LEDS.flatMap((led) =>
      (['red', 'amber', 'green'] as const).map((colour) => ledNote(led, colour)),
    )
    expect(Math.max(...notes)).toBeLessThanOrEqual(127)
    expect(new Set(notes).size).toBe(notes.length)
  })

  it('sends a note on to light and a note off to put out, on the K2’s channel', () => {
    expect(ledOn(15, 40, 'red')).toEqual([0x9e, 40, 127])
    expect(ledOff(15, 40, 'green')).toEqual([0x8e, 112, 0])
    expect(ledOn(1, 12, 'amber')).toEqual([0x90, 16, 127])
  })
})
