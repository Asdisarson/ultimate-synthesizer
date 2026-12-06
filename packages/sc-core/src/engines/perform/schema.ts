/**
 * The preset's `performance` block (#50, 50.2): the per-engine slices of the
 * performance state that the stage tickets defined — `VoiceModeSettings`
 * (#53), `ScaleChordSettings` (#52) and `ArpSettings` (#56) — composed into
 * the one block a preset and an engine slot store (#57). Tempo, clock source
 * and transpose are global (D5) and live in `state.json`, not here.
 *
 * Two readings: `performanceSchema` / `performancePatchSchema` are strict,
 * for what a caller sends; `normalizePerformance` is the tolerant load of
 * what a file holds (50.1): every field falls back on its own, unknown fields
 * are dropped, numbers are clamped (and whole-number fields rounded) as params
 * are, so drift never resets a whole block or sets a file aside.
 * Browser-safe: zod only.
 */
import { z } from 'zod'
import { bool, clamped, oneOf, record } from '../tolerant.js'
import {
  ARP_GATE_MAX,
  ARP_GATE_MIN,
  ARP_MODES,
  ARP_OCTAVES_MAX,
  type ArpSettings,
  applyArpPatch,
  arpSettingsPatchSchema,
  DEFAULT_ARP_SETTINGS,
} from './arp.js'
import { arpPatternSchema, normalizeArpPattern } from './arp-pattern.js'
import {
  CHORD_SHAPES,
  type ChordVoicing,
  chordSchema,
  SPREAD_MAX,
  USER_OFFSET_MAX,
  USER_SHAPE_MAX,
} from './chord.js'
import { isDivision, SWING_MAX, SWING_MIN } from './divisions.js'
import {
  DEFAULT_SCALE_CHORD_SETTINGS,
  type ScaleChordSettings,
  scaleChordSettingsPatchSchema,
} from './pipeline.js'
import { CHROMATIC_MASK, SCALE_NAMES, type Scale, scaleSchema } from './scale.js'
import {
  DEFAULT_VOICE_MODE_SETTINGS,
  GLIDE_MAX_SECONDS,
  VOICE_MODES,
  type VoiceModeSettings,
  voiceModeSettingsPatchSchema,
} from './voice-mode.js'

/** `{voiceMode, glide, scale, stepWheel, chord, arp}`: one engine's performance state, as a preset stores it. */
export interface PerformanceBlock extends VoiceModeSettings, ScaleChordSettings {
  readonly arp: ArpSettings
}

/** Poly, no glide, chromatic, no chord, arp off: what a preset without a block plays. */
export const DEFAULT_PERFORMANCE: PerformanceBlock = {
  ...DEFAULT_VOICE_MODE_SETTINGS,
  ...DEFAULT_SCALE_CHORD_SETTINGS,
  arp: DEFAULT_ARP_SETTINGS,
}

/**
 * A whole block, strictly: every field present and in range, nothing else.
 * The arp pattern alone may be absent (no row, #135): a block from before it
 * existed is a whole block still.
 */
export const performanceSchema = z
  .object({
    voiceMode: z.enum(VOICE_MODES),
    glide: z.number().min(0).max(GLIDE_MAX_SECONDS),
    scale: scaleSchema,
    stepWheel: z.boolean(),
    chord: chordSchema,
    arp: z
      .object({
        on: z.boolean(),
        mode: z.enum(ARP_MODES),
        octaves: z.int().min(1).max(ARP_OCTAVES_MAX),
        division: z.custom<ArpSettings['division']>(isDivision),
        gate: z.number().min(ARP_GATE_MIN).max(ARP_GATE_MAX),
        swing: z.number().min(SWING_MIN).max(SWING_MAX),
        latch: z.boolean(),
        pattern: arpPatternSchema.exactOptional(),
      })
      .strict(),
  })
  .strict()

/**
 * A change to a block: omit a field to keep it. The arp and the chord change
 * field by field; a scale is replaced whole (a name and a mask are
 * alternatives), and so is the arp pattern (an empty row clears it).
 */
export const performancePatchSchema = z
  .object({
    ...voiceModeSettingsPatchSchema.shape,
    ...scaleChordSettingsPatchSchema.shape,
    arp: arpSettingsPatchSchema.exactOptional(),
  })
  .strict()
export type PerformancePatch = z.infer<typeof performancePatchSchema>

/** `block` with `patch` applied (already validated by the schema). */
export function applyPerformancePatch(
  block: PerformanceBlock,
  patch: PerformancePatch,
): PerformanceBlock {
  return {
    voiceMode: patch.voiceMode ?? block.voiceMode,
    glide: patch.glide ?? block.glide,
    scale: patch.scale ?? block.scale,
    stepWheel: patch.stepWheel ?? block.stepWheel,
    chord: { ...block.chord, ...patch.chord },
    arp: applyArpPatch(block.arp, patch.arp ?? {}),
  }
}

/** Two blocks that play the same: every field equal (a scale by its stored form). */
export function samePerformance(a: PerformanceBlock, b: PerformanceBlock): boolean {
  return canonical(a) === canonical(b)
}

export function isDefaultPerformance(block: PerformanceBlock): boolean {
  return samePerformance(block, DEFAULT_PERFORMANCE)
}

/** A block as one string with a fixed key order, for comparing. */
function canonical(block: PerformanceBlock): string {
  const { voiceMode, glide, scale, stepWheel, chord, arp } = block
  return JSON.stringify([
    voiceMode,
    glide,
    scale.root,
    'mask' in scale ? ['mask', scale.mask] : ['name', scale.name],
    stepWheel,
    [chord.shape, chord.spread, chord.user],
    [arp.on, arp.mode, arp.octaves, arp.division, arp.gate, arp.swing, arp.latch],
    // No row and an empty row are the same block.
    (arp.pattern ?? []).map((cell) => [cell.kind, cell.accent]),
  ])
}

/**
 * A block from what a file holds: missing or not an object = the defaults;
 * otherwise each field is read on its own (see the module comment).
 */
export function normalizePerformance(raw: unknown): PerformanceBlock {
  const block = record(raw)
  const defaults = DEFAULT_PERFORMANCE
  return {
    voiceMode: oneOf(block.voiceMode, VOICE_MODES, defaults.voiceMode),
    glide: clamped(block.glide, 0, GLIDE_MAX_SECONDS, defaults.glide),
    scale: normalizeScale(block.scale),
    // Additive (#170): a block saved before the switch plays the smooth wheel.
    stepWheel: bool(block.stepWheel, defaults.stepWheel),
    chord: normalizeChord(block.chord),
    arp: normalizeArp(block.arp),
  }
}

/** A mask (1-4095, whole) wins over a name (50.2); neither = chromatic. The root is clamped into 0-11. */
function normalizeScale(raw: unknown): Scale {
  const scale = record(raw)
  const root = clamped(scale.root, 0, 11, 0, true)
  const mask = scale.mask
  if (typeof mask === 'number' && Number.isInteger(mask) && mask >= 1 && mask <= CHROMATIC_MASK) {
    return { root, mask }
  }
  return { root, name: oneOf(scale.name, SCALE_NAMES, 'chromatic') }
}

function normalizeChord(raw: unknown): ChordVoicing {
  const chord = record(raw)
  const defaults = DEFAULT_PERFORMANCE.chord
  const offsets = Array.isArray(chord.user)
    ? chord.user
        .filter((offset): offset is number => typeof offset === 'number' && Number.isFinite(offset))
        .slice(0, USER_SHAPE_MAX)
        .map((offset) => clamped(offset, -USER_OFFSET_MAX, USER_OFFSET_MAX, 0, true))
    : []
  return {
    shape: oneOf(chord.shape, [...CHORD_SHAPES, 'user'] as const, defaults.shape),
    spread: clamped(chord.spread, 0, SPREAD_MAX, defaults.spread, true),
    user: offsets.length > 0 ? offsets : [...defaults.user],
  }
}

function normalizeArp(raw: unknown): ArpSettings {
  const arp = record(raw)
  const defaults = DEFAULT_ARP_SETTINGS
  const pattern = normalizeArpPattern(arp.pattern)
  return {
    on: bool(arp.on, defaults.on),
    mode: oneOf(arp.mode, ARP_MODES, defaults.mode),
    octaves: clamped(arp.octaves, 1, ARP_OCTAVES_MAX, defaults.octaves, true),
    division: isDivision(arp.division) ? arp.division : defaults.division,
    gate: clamped(arp.gate, ARP_GATE_MIN, ARP_GATE_MAX, defaults.gate),
    swing: clamped(arp.swing, SWING_MIN, SWING_MAX, defaults.swing),
    latch: bool(arp.latch, defaults.latch),
    // No row is no field: a block without one is stored as it always was.
    ...(pattern ? { pattern } : {}),
  }
}
