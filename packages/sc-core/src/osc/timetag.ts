/** Seconds between the NTP epoch (1900-01-01) and the Unix epoch (1970-01-01). */
const NTP_EPOCH_OFFSET = 2_208_988_800

const TWO_POW_32 = 2 ** 32

/** Convert a Unix timestamp in milliseconds to a 64-bit NTP timetag. */
export function ntpTimetag(unixMs: number): bigint {
  const seconds = Math.floor(unixMs / 1000) + NTP_EPOCH_OFFSET
  const fraction = Math.round(((unixMs % 1000) / 1000) * TWO_POW_32)
  return (BigInt(seconds) << 32n) | BigInt(Math.min(fraction, TWO_POW_32 - 1))
}

/** Convert a 64-bit NTP timetag back to Unix milliseconds. */
export function ntpToUnixMs(timetag: bigint): number {
  const seconds = Number(timetag >> 32n) - NTP_EPOCH_OFFSET
  const fraction = Number(timetag & 0xffffffffn) / TWO_POW_32
  return seconds * 1000 + fraction * 1000
}
