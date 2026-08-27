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

/** Max safe UDP payload; larger packets would silently fail or bounce. */
export const MAX_UDP_PACKET = 65_507

export class OscSizeError extends Error {
  constructor(size: number) {
    super(`encoded OSC packet is ${size} bytes; UDP max is ${MAX_UDP_PACKET}`)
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

/** Encode a message or bundle, enforcing the UDP size ceiling. */
export function encodePacket(packet: OscPacket): Uint8Array {
  const encoded = isBundle(packet) ? encodeBundle(packet) : encodeMessage(packet)
  if (encoded.length > MAX_UDP_PACKET) throw new OscSizeError(encoded.length)
  return encoded
}
