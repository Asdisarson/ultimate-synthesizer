/**
 * The velocity curve pick's words and its fixed velocity field (#168), beside
 * the MIDI input pick. Main checks the value again; this only keeps a stray
 * entry from becoming a refused command.
 */
import { VELOCITY_MAX, VELOCITY_MIN, type VelocityCurve } from '@usyn/sc-core/engines'

export const VELOCITY_CURVE_LABELS = {
  soft: 'Soft',
  linear: 'Linear',
  hard: 'Hard',
  fixed: 'Fixed',
} as const satisfies Record<VelocityCurve, string>

/** The fixed velocity a field's text means: whole, clamped into 1–127; null for nothing or not a number. */
export function fixedVelocityFrom(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return null
  return Math.min(VELOCITY_MAX, Math.max(VELOCITY_MIN, Math.round(value)))
}
