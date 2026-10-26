import {
  isBundle,
  isTagged,
  type OscArg,
  type OscBundle,
  type OscMessage,
  type OscPacket,
  type OscTypeTag,
  type TaggedOscArg,
} from './types.js'

/** The largest UDP payload (65535 − 8 UDP − 20 IPv4 header bytes): the general encoder's limit. */
export const MAX_UDP_PACKET = 65_507

/**
 * The largest bundle datagram the scheduler sends to scsynth: on macOS,
 * loopback UDP stops at `net.inet.udp.maxdgram` = 9216 bytes, and `node:dgram`
 * fails anything bigger with EMSGSIZE (docs/research/osc-timetag-scheduling.md,
 * 6). Only the bundle path (splitBundle, `ScServer.sendBundle`) is held to it;
 * scsynth itself would take 64 KB.
 */
export const MAX_BUNDLE_DATAGRAM = 9216

export class OscSizeError extends Error {
  constructor(size: number, limit: number = MAX_UDP_PACKET) {
    super(`encoded OSC packet is ${size} bytes; the limit is ${limit}`)
    this.name = 'OscSizeError'
  }
}

const textEncoder = new TextEncoder()

const INT32_MIN = -2_147_483_648
const INT32_MAX = 2_147_483_647

function inferTag(arg: OscArg): TaggedOscArg {
  if (isTagged(arg)) return arg
  if (typeof arg === 'string') return { type: 's', value: arg }
  if (arg instanceof Uint8Array) return { type: 'b', value: arg }
  if (Number.isInteger(arg) && arg >= INT32_MIN && arg <= INT32_MAX) {
    return { type: 'i', value: arg }
  }
  return { type: 'f', value: arg }
}

function paddedStringBytes(value: string): Uint8Array {
  const raw = textEncoder.encode(value)
  const padded = new Uint8Array(Math.ceil((raw.length + 1) / 4) * 4)
  padded.set(raw)
  return padded
}

function encodeArg(tag: OscTypeTag, value: number | string | Uint8Array): Uint8Array {
  switch (tag) {
    case 'i': {
      const buf = new Uint8Array(4)
      new DataView(buf.buffer).setInt32(0, value as number, false)
      return buf
    }
    case 'f': {
      const buf = new Uint8Array(4)
      new DataView(buf.buffer).setFloat32(0, value as number, false)
      return buf
    }
    case 'd': {
      const buf = new Uint8Array(8)
      new DataView(buf.buffer).setFloat64(0, value as number, false)
      return buf
    }
    case 'h': {
      const buf = new Uint8Array(8)
      new DataView(buf.buffer).setBigInt64(0, BigInt(value as number), false)
      return buf
    }
    case 's':
      return paddedStringBytes(value as string)
    case 'b': {
      const blob = value as Uint8Array
      const buf = new Uint8Array(4 + Math.ceil(blob.length / 4) * 4)
      new DataView(buf.buffer).setInt32(0, blob.length, false)
      buf.set(blob, 4)
      return buf
    }
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function encodeMessage(msg: OscMessage): Uint8Array {
  if (!msg.address.startsWith('/')) {
    throw new Error(`OSC address must start with '/': ${msg.address}`)
  }
  const tagged = msg.args.map(inferTag)
  const typeTags = `,${tagged.map((a) => a.type).join('')}`
  const parts = [paddedStringBytes(msg.address), paddedStringBytes(typeTags)]
  for (const arg of tagged) {
    parts.push(encodeArg(arg.type, arg.value))
  }
  return concat(parts)
}

export function encodeBundle(bundle: OscBundle): Uint8Array {
  const header = paddedStringBytes('#bundle')
  const timetag = new Uint8Array(8)
  new DataView(timetag.buffer).setBigUint64(0, bundle.timetag, false)
  const parts = [header, timetag]
  for (const packet of bundle.packets) {
    const encoded = isBundle(packet) ? encodeBundle(packet) : encodeMessage(packet)
    const size = new Uint8Array(4)
    new DataView(size.buffer).setInt32(0, encoded.length, false)
    parts.push(size, encoded)
  }
  return concat(parts)
}

/** `#bundle\0` and the 8-byte timetag. */
const BUNDLE_HEADER_BYTES = 16
/** Each bundle element is preceded by its int32 size. */
const ELEMENT_SIZE_BYTES = 4

/**
 * `messages` as bundles at `timetag`, each at most MAX_BUNDLE_DATAGRAM encoded:
 * split greedily at message boundaries, in order. Every piece carries the same
 * timetag, and scsynth runs equal timetags in arrival order (its scheduler
 * queue is FIFO at one time), so the pieces play as the one bundle would.
 * A message that fits in no bundle throws OscSizeError.
 */
export function splitBundle(timetag: bigint, messages: readonly OscMessage[]): OscBundle[] {
  const bundles: OscBundle[] = []
  let packets: OscMessage[] = []
  let size = BUNDLE_HEADER_BYTES
  for (const message of messages) {
    const bytes = ELEMENT_SIZE_BYTES + encodeMessage(message).length
    if (BUNDLE_HEADER_BYTES + bytes > MAX_BUNDLE_DATAGRAM) {
      throw new OscSizeError(BUNDLE_HEADER_BYTES + bytes, MAX_BUNDLE_DATAGRAM)
    }
    if (size + bytes > MAX_BUNDLE_DATAGRAM) {
      bundles.push({ timetag, packets })
      packets = []
      size = BUNDLE_HEADER_BYTES
    }
    packets.push(message)
    size += bytes
  }
  if (packets.length > 0) bundles.push({ timetag, packets })
  return bundles
}

/** Encode a message or bundle, enforcing the UDP size ceiling. */
export function encodePacket(packet: OscPacket): Uint8Array {
  const encoded = isBundle(packet) ? encodeBundle(packet) : encodeMessage(packet)
  if (encoded.length > MAX_UDP_PACKET) throw new OscSizeError(encoded.length)
  return encoded
}
