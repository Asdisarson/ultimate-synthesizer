import { describe, expect, it } from 'vitest'
import { decodePacket } from './decode.js'
import { encodeMessage, encodePacket, MAX_UDP_PACKET, OscSizeError } from './encode.js'
import { ntpTimetag, ntpToUnixMs } from './timetag.js'
import { type DecodedMessage, isDecodedBundle, TIMETAG_IMMEDIATE } from './types.js'

describe('OSC message encoding', () => {
  it('encodes a message to the exact OSC 1.0 byte layout', () => {
    const bytes = encodeMessage({ address: '/test', args: [1, 2.5, 'hi'] })
    const expected = new Uint8Array([
      // '/test' + NUL, padded to 8
      0x2f, 0x74, 0x65, 0x73, 0x74, 0x00, 0x00, 0x00,
      // ',ifs' + NUL, padded to 8
      0x2c, 0x69, 0x66, 0x73, 0x00, 0x00, 0x00, 0x00,
      // int32 1
      0x00, 0x00, 0x00, 0x01,
      // float32 2.5
      0x40, 0x20, 0x00, 0x00,
      // 'hi' + NUL, padded to 4
      0x68, 0x69, 0x00, 0x00,
    ])
    expect(bytes).toEqual(expected)
  })

  it('infers int for integers and float for non-integers', () => {
    const decoded = decodePacket(
      encodeMessage({ address: '/x', args: [440, 440.5] }),
    ) as DecodedMessage
    expect(decoded.args[0]).toEqual({ type: 'i', value: 440 })
    expect(decoded.args[1]?.type).toBe('f')
    expect(decoded.args[1]?.value).toBeCloseTo(440.5)
  })

  it('honors explicit tags (float-encoding an integer value)', () => {
    const decoded = decodePacket(
      encodeMessage({ address: '/x', args: [{ type: 'f', value: 440 }] }),
    ) as DecodedMessage
    expect(decoded.args[0]).toEqual({ type: 'f', value: 440 })
  })

  it('round-trips every supported arg type', () => {
    const blob = new Uint8Array([1, 2, 3, 4, 5])
    const decoded = decodePacket(
      encodeMessage({
        address: '/all/types',
        args: [
          -7,
          3.25,
          'a string with spaces',
          blob,
          { type: 'd', value: 1.5e300 },
          { type: 'h', value: 2 ** 40 },
        ],
      }),
    ) as DecodedMessage
    expect(decoded.address).toBe('/all/types')
    expect(decoded.args[0]).toEqual({ type: 'i', value: -7 })
    expect(decoded.args[1]?.value).toBeCloseTo(3.25)
    expect(decoded.args[2]).toEqual({ type: 's', value: 'a string with spaces' })
    expect(decoded.args[3]?.value).toEqual(blob)
    expect(decoded.args[4]).toEqual({ type: 'd', value: 1.5e300 })
    expect(decoded.args[5]).toEqual({ type: 'h', value: 2 ** 40 })
  })

  it('round-trips strings whose lengths hit every padding case', () => {
    for (const s of ['', 'a', 'ab', 'abc', 'abcd', 'abcde']) {
      const decoded = decodePacket(encodeMessage({ address: '/s', args: [s] })) as DecodedMessage
      expect(decoded.args[0]?.value).toBe(s)
    }
  })

  it('rejects addresses that do not start with a slash', () => {
    expect(() => encodeMessage({ address: 'nope', args: [] })).toThrow(/must start/)
  })

  it('rejects packets above the UDP ceiling', () => {
    const huge = new Uint8Array(MAX_UDP_PACKET + 1)
    expect(() => encodePacket({ address: '/blob', args: [huge] })).toThrow(OscSizeError)
  })
})

describe('OSC bundles', () => {
  it('round-trips nested bundles with timetags', () => {
    const inner = { address: '/n_set', args: [1000, 'freq', { type: 'f', value: 440 }] }
    const timetag = ntpTimetag(1_700_000_000_000)
    const decoded = decodePacket(
      encodePacket({
        timetag,
        packets: [
          inner,
          { timetag: TIMETAG_IMMEDIATE, packets: [{ address: '/status', args: [] }] },
        ],
      }),
    )
    if (!isDecodedBundle(decoded)) throw new Error('expected bundle')
    expect(decoded.timetag).toBe(timetag)
    expect(decoded.packets).toHaveLength(2)
    const first = decoded.packets[0] as DecodedMessage
    expect(first.address).toBe('/n_set')
    expect(first.args[2]?.value).toBeCloseTo(440)
    const nested = decoded.packets[1]
    if (!nested || !isDecodedBundle(nested)) throw new Error('expected nested bundle')
    expect(nested.timetag).toBe(TIMETAG_IMMEDIATE)
  })
})

describe('NTP timetags', () => {
  it('round-trips unix milliseconds within 1ms', () => {
    for (const ms of [0, 1_000, 1_700_000_000_123, Date.now()]) {
      expect(ntpToUnixMs(ntpTimetag(ms))).toBeCloseTo(ms, 0)
    }
  })

  it('uses the 1900 NTP epoch (seconds in the high 32 bits)', () => {
    const tag = ntpTimetag(0) // unix epoch
    expect(tag >> 32n).toBe(2_208_988_800n)
  })
})
