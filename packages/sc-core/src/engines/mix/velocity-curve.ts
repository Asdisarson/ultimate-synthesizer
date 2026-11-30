import { z } from 'zod'
import { clamped, oneOf, record } from '../tolerant.js'

/**
 * The velocity curve (#168): how a MIDI key's velocity is shaped before it
 * becomes a voice's amp. One global setting, the hardware setup's like the
 * MIDI learn mappings (never a preset's), kept in the mix's `velocity` part.
 * It shapes live notes of a MIDI input only (`isMidiNoteSource`): typing, the
 * MCP, the surface, phrases and the arp's own steps keep what they send.
 * Beside it, the soft pedal's depth (#169): a live note started while its
 * source's soft pedal is down plays at its velocity times the depth, after the
 * curve. Browser-safe: zod and the tolerant reads.
 */

export const VELOCITY_CURVES = ['soft', 'linear', 'hard', 'fixed'] as const
export type VelocityCurve = (typeof VELOCITY_CURVES)[number]

export interface VelocityCurveSetting {
  readonly curve: VelocityCurve
  /** The velocity a `fixed` curve plays, 1–127; kept on the other curves so a switch back remembers it. */
  readonly fixed: number
  /** What the soft pedal (#169) scales a note's velocity by, 0.1–1. */
  readonly softDepth: number
}

export const VELOCITY_MIN = 1
export const VELOCITY_MAX = 127

export const SOFT_DEPTH_MIN = 0.1
export const SOFT_DEPTH_MAX = 1
/** About what a piano's una corda takes off. */
export const DEFAULT_SOFT_DEPTH = 0.6

export const DEFAULT_VELOCITY_CURVE: VelocityCurveSetting = {
  curve: 'linear',
  fixed: 100,
  softDepth: DEFAULT_SOFT_DEPTH,
}

/** The power each bending curve raises the normalized velocity to: below 1 lifts light touches, above 1 needs a harder strike. */
const EXPONENTS = { soft: 0.5, hard: 2 } as const

const fixedVelocity = z.int().min(VELOCITY_MIN).max(VELOCITY_MAX)

/** A `velocityCurve` command's fields, each optional: what a patch leaves out is kept. */
export const velocityCurvePatchSchema = z.strictObject({
  curve: z.enum(VELOCITY_CURVES).exactOptional(),
  fixed: fixedVelocity.exactOptional(),
  softDepth: z.number().min(SOFT_DEPTH_MIN).max(SOFT_DEPTH_MAX).exactOptional(),
})
export type VelocityCurvePatch = z.infer<typeof velocityCurvePatchSchema>

/** `velocity` (1–127) as `setting` plays it: always a whole velocity in 1–127, never lower for a harder strike. */
export function applyVelocityCurve(velocity: number, setting: VelocityCurveSetting): number {
  switch (setting.curve) {
    case 'linear':
      return velocity
    case 'fixed':
      return setting.fixed
    case 'soft':
    case 'hard': {
      const shaped = VELOCITY_MAX * (velocity / VELOCITY_MAX) ** EXPONENTS[setting.curve]
      // Rounded and kept at 1 or more: the rack refuses anything else, and a struck key always sounds.
      return Math.min(VELOCITY_MAX, Math.max(VELOCITY_MIN, Math.round(shaped)))
    }
  }
}

/** `velocity` (1–127) under the soft pedal: scaled by `depth`, whole, never below 1. */
export function applySoftPedal(velocity: number, depth: number): number {
  return Math.max(VELOCITY_MIN, Math.round(velocity * depth))
}

/**
 * Whether a live note's source is a MIDI input: each input plays as `midi:<n>`
 * (the renderer's web-midi.ts), and `midi` is their shared pedal.
 */
export function isMidiNoteSource(source: string): boolean {
  return source === 'midi' || source.startsWith('midi:')
}

/** The setting from what a file holds, each field on its own (tolerant.ts). */
export function normalizeVelocityCurve(raw: unknown): VelocityCurveSetting {
  const setting = record(raw)
  return {
    curve: oneOf(setting.curve, VELOCITY_CURVES, DEFAULT_VELOCITY_CURVE.curve),
    fixed: clamped(setting.fixed, VELOCITY_MIN, VELOCITY_MAX, DEFAULT_VELOCITY_CURVE.fixed, true),
    softDepth: clamped(setting.softDepth, SOFT_DEPTH_MIN, SOFT_DEPTH_MAX, DEFAULT_SOFT_DEPTH),
  }
}

export function isDefaultVelocityCurve(setting: VelocityCurveSetting): boolean {
  return (
    setting.curve === DEFAULT_VELOCITY_CURVE.curve &&
    setting.fixed === DEFAULT_VELOCITY_CURVE.fixed &&
    setting.softDepth === DEFAULT_SOFT_DEPTH
  )
}

/** The setting as a file keeps it: the depth only off its default, so a #168 file reads the same. */
export function storedVelocityCurve(
  setting: VelocityCurveSetting,
): Omit<VelocityCurveSetting, 'softDepth'> & { softDepth?: number } {
  const { softDepth, ...curve } = setting
  return softDepth === DEFAULT_SOFT_DEPTH ? curve : setting
}
