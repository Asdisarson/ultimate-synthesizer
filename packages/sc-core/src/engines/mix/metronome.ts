import { z } from 'zod'
import { bool, clamped, record } from '../tolerant.js'

/**
 * The metronome's stored setting (#133): one small global part of the mix
 * (`metronome`), the hardware setup's like the velocity curve and never a
 * preset's. `on` is whether the click sounds while the transport plays; the
 * count-in's bar (perform/sequencer.ts) sounds whatever `on` is. `level` is the
 * click's peak in dB, 0 at the loudest; the click bypasses the master section
 * (server/layout.ts, CLICK_GROUP), so it is the one level the click has.
 * Browser-safe: zod and the tolerant reads.
 */

export interface MetronomeSettings {
  readonly on: boolean
  /** The accented click's peak, in dB (full scale = 0). */
  readonly level: number
}

export const METRONOME_LEVEL_MIN_DB = -48
export const METRONOME_LEVEL_MAX_DB = 0
/** Modest by default: the click is added after the master's limiter, so a loud mix plus a loud click could pass full scale. */
export const DEFAULT_METRONOME_LEVEL_DB = -12

export const DEFAULT_METRONOME: MetronomeSettings = {
  on: false,
  level: DEFAULT_METRONOME_LEVEL_DB,
}

/** A `setMetronome` patch: each field optional, what it leaves out is kept. */
export const metronomePatchSchema = z.strictObject({
  on: z.boolean().exactOptional(),
  level: z.number().min(METRONOME_LEVEL_MIN_DB).max(METRONOME_LEVEL_MAX_DB).exactOptional(),
})
export type MetronomePatch = z.infer<typeof metronomePatchSchema>

/** The click's pitch on the first beat of a bar and on the others. */
export const CLICK_ACCENT_HZ = 1500
export const CLICK_BEAT_HZ = 1000
/** An unaccented click is this much quieter than the accent. */
export const CLICK_BEAT_GAIN_DB = -4

/** The def's own ceiling on `amp` (`usyn-click` clips there): the top of the level range, 0 dB. */
export const CLICK_AMP_CEILING = 0.5

/** What one click is played with: its pitch and its peak amplitude (linear, at most `CLICK_AMP_CEILING`). */
export function clickVoice(level: number, accent: boolean): { freq: number; amp: number } {
  const db = Math.min(METRONOME_LEVEL_MAX_DB, level) + (accent ? 0 : CLICK_BEAT_GAIN_DB)
  return {
    freq: accent ? CLICK_ACCENT_HZ : CLICK_BEAT_HZ,
    amp: CLICK_AMP_CEILING * 10 ** (db / 20),
  }
}

/** Each field of a file on its own: a missing part is the defaults, a bad field its default. */
export function normalizeMetronome(raw: unknown): MetronomeSettings {
  const setting = record(raw)
  return {
    on: bool(setting.on, DEFAULT_METRONOME.on),
    level: clamped(
      setting.level,
      METRONOME_LEVEL_MIN_DB,
      METRONOME_LEVEL_MAX_DB,
      DEFAULT_METRONOME.level,
    ),
  }
}

export function isDefaultMetronome(setting: MetronomeSettings): boolean {
  return setting.on === DEFAULT_METRONOME.on && setting.level === DEFAULT_METRONOME.level
}
