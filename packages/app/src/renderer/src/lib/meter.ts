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
