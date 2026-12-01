const FLOOR_DB = -60
const CEIL_DB = 6

/** The master fader's range — main clamps the master volume to the same (InstrumentHost). */
export const MASTER_MIN_DB = -90
export const MASTER_MAX_DB = 6

/** The share of the fader's track a gain fills, 0..1. */
export function faderFill(db: number): number {
  const share = (db - MASTER_MIN_DB) / (MASTER_MAX_DB - MASTER_MIN_DB)
  return Math.min(1, Math.max(0, share))
}

/** Linear amplitude → meter position 0..1 on a −60…+6 dBFS scale. */
export function meterPosition(linear: number): number {
  if (!(linear > 0)) return 0
  const db = 20 * Math.log10(linear)
  return Math.min(1, Math.max(0, (db - FLOOR_DB) / (CEIL_DB - FLOOR_DB)))
}

/** A gain in dB, one decimal, typographic minus; zero is never signed. */
export function formatDb(db: number): string {
  const text = Math.abs(db).toFixed(1)
  if (Number(text) === 0) return '0.0 dB'
  return db < 0 ? `−${text} dB` : `+${text} dB`
}

/** How long the header's peak tick stays at its highest reading, and its limiter mark stays lit. */
export const PEAK_HOLD_MS = 1000
export const LIMIT_HOLD_MS = 1500

/** A reading kept at its highest for a while, so a short peak can be seen. */
export interface PeakHold {
  value: number
  at: number
}

/**
 * The peak to show at `now`: the highest of the last PEAK_HOLD_MS, then the
 * current one. `hold` is the caller's, kept between frames and updated here.
 */
export function heldPeak(hold: PeakHold, peak: number, now: number): number {
  if (peak >= hold.value || now - hold.at > PEAK_HOLD_MS) {
    hold.value = peak
    hold.at = now
  }
  return hold.value
}
