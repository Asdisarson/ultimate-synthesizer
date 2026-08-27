import type { DecodedMessage, DecodedPacket, TaggedOscArg } from './types.js'

const textDecoder = new TextDecoder()

class Reader {
  #view: DataView
  #offset = 0

  constructor(private readonly buf: Uint8Array) {
    this.#view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  get remaining(): number {
    return this.buf.length - this.#offset
  }

  string(): string {
    const start = this.#offset
    let end = start
    while (end < this.buf.length && this.buf[end] !== 0) end++
    if (end >= this.buf.length) throw new Error('unterminated OSC string')
    const value = textDecoder.decode(this.buf.subarray(start, end))
    this.#offset = start + Math.ceil((end - start + 1) / 4) * 4
    return value
  }

  int32(): number {
    const value = this.#view.getInt32(this.#offset, false)
    this.#offset += 4
    return value
  }

  float32(): number {
    const value = this.#view.getFloat32(this.#offset, false)
    this.#offset += 4
    return value
  }

  float64(): number {
    const value = this.#view.getFloat64(this.#offset, false)
    this.#offset += 8
    return value
  }

  int64(): number {
    const value = this.#view.getBigInt64(this.#offset, false)
    this.#offset += 8
    return Number(value)
  }

  uint64(): bigint {
    const value = this.#view.getBigUint64(this.#offset, false)
    this.#offset += 8
    return value
  }

  blob(): Uint8Array {
    const length = this.int32()
    if (length < 0 || this.#offset + length > this.buf.length) {
      throw new Error(`invalid OSC blob length ${length}`)
    }
    const value = this.buf.slice(this.#offset, this.#offset + length)
    this.#offset += Math.ceil(length / 4) * 4
    return value
  }

  bytes(length: number): Uint8Array {
    const value = this.buf.subarray(this.#offset, this.#offset + length)
    this.#offset += length
    return value
  }
}

function decodeMessageFrom(reader: Reader): DecodedMessage {
  const address = reader.string()
  const typeTags = reader.string()
  if (!typeTags.startsWith(',')) {
    throw new Error(`malformed OSC type tag string: ${typeTags}`)
  }
  const args: TaggedOscArg[] = []
  for (const tag of typeTags.slice(1)) {
    switch (tag) {
      case 'i':
        args.push({ type: 'i', value: reader.int32() })
        break
      case 'f':
        args.push({ type: 'f', value: reader.float32() })
        break
      case 'd':
        args.push({ type: 'd', value: reader.float64() })
        break
      case 'h':
        args.push({ type: 'h', value: reader.int64() })
        break
      case 's':
      case 'S':
        args.push({ type: 's', value: reader.string() })
        break
      case 'b':
        args.push({ type: 'b', value: reader.blob() })
        break
      default:
        throw new Error(`unsupported OSC type tag '${tag}' in ${address}`)
    }
  }
  return { address, args }
}

export function decodePacket(buf: Uint8Array): DecodedPacket {
  const reader = new Reader(buf)
  return decodeFrom(reader, buf.length)
}

function decodeFrom(reader: Reader, byteLength: number): DecodedPacket {
  // A bundle starts with the literal '#bundle'; messages start with '/'.
  const isBundleHeader =
    byteLength >= 8 && String.fromCharCode(...headBytes(reader)) === '#bundle\0'
  if (!isBundleHeader) return decodeMessageFrom(reader)
  reader.bytes(8)
  const timetag = reader.uint64()
  const packets: DecodedPacket[] = []
  while (reader.remaining >= 4) {
    const size = reader.int32()
    if (size < 0 || size > reader.remaining) throw new Error(`invalid bundle element size ${size}`)
    packets.push(decodePacket(reader.bytes(size)))
  }
  return { timetag, packets }
}

function headBytes(reader: Reader): Uint8Array {
  // Peek without consuming: Reader has no rewind, so read via a throwaway copy.
  return (reader as unknown as { buf: Uint8Array }).buf.subarray(0, 8)
}
