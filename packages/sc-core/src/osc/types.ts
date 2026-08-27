/** OSC 1.0 subset spoken by scsynth: int32, float32, string, blob, double. */
export type OscTypeTag = 'i' | 'f' | 's' | 'b' | 'd' | 'h'

export interface TaggedOscArg {
  readonly type: OscTypeTag
  readonly value: number | string | Uint8Array
}

/**
 * Encoder input. Plain values get tags inferred: integer number → 'i',
 * other number → 'f', string → 's', Uint8Array → 'b'. Use a TaggedOscArg
 * to force a specific tag (e.g. float-encode an integer-valued param).
 */
export type OscArg = number | string | Uint8Array | TaggedOscArg

export interface OscMessage {
  readonly address: string
  readonly args: readonly OscArg[]
}

export interface OscBundle {
  readonly timetag: bigint
  readonly packets: readonly (OscMessage | OscBundle)[]
}

export interface DecodedMessage {
  readonly address: string
  readonly args: readonly TaggedOscArg[]
}

export interface DecodedBundle {
  readonly timetag: bigint
  readonly packets: readonly (DecodedMessage | DecodedBundle)[]
}

export type OscPacket = OscMessage | OscBundle
export type DecodedPacket = DecodedMessage | DecodedBundle

export function isBundle(packet: OscPacket): packet is OscBundle {
  return 'timetag' in packet
}

export function isDecodedBundle(packet: DecodedPacket): packet is DecodedBundle {
  return 'timetag' in packet
}

export function isTagged(arg: OscArg): arg is TaggedOscArg {
  return typeof arg === 'object' && arg !== null && !(arg instanceof Uint8Array) && 'type' in arg
}

/** Bundle timetag meaning "execute immediately". */
export const TIMETAG_IMMEDIATE = 1n

/** Numeric arg values of a decoded message, in order (strings/blobs skipped). */
export function numericArgs(msg: DecodedMessage): number[] {
  return msg.args.filter((a) => typeof a.value === 'number').map((a) => a.value as number)
}
