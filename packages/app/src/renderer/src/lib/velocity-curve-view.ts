/**
 * The velocity curve pick's words and its fixed velocity field (#168), beside
 * the MIDI input pick. Main checks the value again; this only keeps a stray
 * entry from becoming a refused command.
 */
import {
  SOFT_DEPTH_MAX,
  SOFT_DEPTH_MIN,
  VELOCITY_MAX,
  VELOCITY_MIN,
  type VelocityCurve,
} from '@usyn/sc-core/engines'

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

export interface SoftDepthOption {
  /** The select's value: the depth as text. */
  readonly value: string
  readonly depth: number
  readonly label: string
}

/**
 * The soft pedal's depths to pick from (#169): 10% to 100% in tens, and the
 * one that holds when a file put it between two, so the select can show it.
 */
export function softDepthOptions(current: number): SoftDepthOption[] {
  const steps = Math.round((SOFT_DEPTH_MAX - SOFT_DEPTH_MIN) * 10)
  const depths = Array.from(
    { length: steps + 1 },
    (_, i) => Math.round(SOFT_DEPTH_MIN * 10 + i) / 10,
  )
  if (!depths.includes(current)) depths.push(current)
  return depths
    .sort((a, b) => a - b)
    .map((depth) => ({ value: String(depth), depth, label: `${Math.round(depth * 100)}%` }))
}
