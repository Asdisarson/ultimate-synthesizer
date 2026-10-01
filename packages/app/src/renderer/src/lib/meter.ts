const FLOOR_DB = -60
const CEIL_DB = 6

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
