import { describe, expect, it } from 'vitest'
import { decodePacket } from './decode.js'
import {
  encodeBundle,
  encodeMessage,
  encodePacket,
  MAX_BUNDLE_DATAGRAM,
  MAX_UDP_PACKET,
  OscSizeError,
  splitBundle,
} from './encode.js'
import { ntpTimetag, ntpToUnixMs } from './timetag.js'
import {
  type DecodedMessage,
  isDecodedBundle,
  type OscMessage,
  TIMETAG_IMMEDIATE,
} from './types.js'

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

  it('keeps the general encoder at the UDP maximum (65507), not the loopback bundle ceiling', () => {
    expect(MAX_UDP_PACKET).toBe(65_507)
    // '/blob\0\0\0' (8) + ',b\0\0' (4) + int32 size (4) + the blob, padded to 4.
    const pastLoopback = new Uint8Array(MAX_BUNDLE_DATAGRAM)
    expect(encodePacket({ address: '/blob', args: [pastLoopback] })).toHaveLength(
      MAX_BUNDLE_DATAGRAM + 16,
    )
    const fits = new Uint8Array(65_488)
    expect(encodePacket({ address: '/blob', args: [fits] })).toHaveLength(65_504)
    const over = new Uint8Array(65_492)
    expect(() => encodePacket({ address: '/blob', args: [over] })).toThrow(OscSizeError)
    expect(() => encodePacket({ address: '/blob', args: [over] })).toThrow(/65507/)
  })

  it("caps a bundle datagram at macOS's 9216 bytes (net.inet.udp.maxdgram; dgram's EMSGSIZE above it)", () => {
    expect(MAX_BUNDLE_DATAGRAM).toBe(9216)
  })
})

describe('splitBundle', () => {
  const TAG = ntpTimetag(1_700_000_000_250.5)
  /** An `/n_set` whose encoded size is exactly `bytes` (a multiple of 4, at least 20). */
  const sized = (bytes: number, id: number): OscMessage => ({
    address: '/n_set',
    // '/n_set\0\0' (8) + ',ib\0' (4) + int32 (4) + blob size (4) + blob.
    args: [id, new Uint8Array(bytes - 20)],
  })
  const ids = (bundles: ReturnType<typeof splitBundle>) =>
    bundles.flatMap((b) => b.packets.map((p) => ('args' in p ? p.args[0] : null)))

  it('keeps a bundle that fits as one, with its timetag and message order', () => {
    const messages = [sized(40, 1), sized(40, 2), sized(40, 3)]
    const bundles = splitBundle(TAG, messages)
    expect(bundles).toEqual([{ timetag: TAG, packets: messages }])
  })

  it('packs up to exactly the ceiling: 16 bytes of header, 4 per element', () => {
    // 16 + 2 × (4 + 4596) = 9216.
    const exact = [sized(4596, 1), sized(4596, 2)]
    const one = splitBundle(TAG, exact)
    expect(one).toHaveLength(1)
    expect(encodeBundle(one[0] as never)).toHaveLength(MAX_BUNDLE_DATAGRAM)
    // Four bytes more and the second message moves to a bundle of its own.
    const over = [sized(4596, 1), sized(4600, 2)]
    expect(splitBundle(TAG, over)).toHaveLength(2)
  })

  it('splits an oversize bundle at message boundaries, every piece under the ceiling, same timetag, same order', () => {
    const messages = Array.from({ length: 40 }, (_, i) => sized(500 + (i % 7) * 100, i))
    const bundles = splitBundle(TAG, messages)
    expect(bundles.length).toBeGreaterThan(1)
    for (const bundle of bundles) {
      expect(bundle.timetag).toBe(TAG)
      expect(encodeBundle(bundle).length).toBeLessThanOrEqual(MAX_BUNDLE_DATAGRAM)
      expect(bundle.packets.length).toBeGreaterThan(0)
    }
    expect(ids(bundles)).toEqual(messages.map((_, i) => i))
    // Greedy: no piece could have taken the next piece's first message.
    for (let i = 0; i + 1 < bundles.length; i++) {
      const grown = {
        timetag: TAG,
        packets: [...(bundles[i]?.packets ?? []), bundles[i + 1]?.packets[0] as OscMessage],
      }
      expect(encodeBundle(grown).length).toBeGreaterThan(MAX_BUNDLE_DATAGRAM)
    }
  })

  it('refuses a message that cannot fit in any bundle', () => {
    expect(() => splitBundle(TAG, [sized(40, 1), sized(MAX_BUNDLE_DATAGRAM, 2)])).toThrow(
      OscSizeError,
    )
    expect(() => splitBundle(TAG, [sized(MAX_BUNDLE_DATAGRAM, 2)])).toThrow(/9216/)
  })

  it('sends nothing for no messages', () => {
    expect(splitBundle(TAG, [])).toEqual([])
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
