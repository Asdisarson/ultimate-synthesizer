/**
 * Voice modes and glide (#49): how an engine allocates voices to notes, and
 * the pitch slide time between successive notes of one voice. #53's slice of
 * the performance state, one per engine; the store ticket (#57) persists it in
 * the preset's `performance` block. Browser-safe: zod only.
 */
import { z } from 'zod'

/**
 * `poly`: a voice per note. `mono`: one voice, retriggered on every pitch
 * change (49.2). `legato`: one voice, retuned while a key is held and
 * retriggered only from silence.
 */
export const VOICE_MODES = ['poly', 'mono', 'legato'] as const
export type VoiceMode = (typeof VOICE_MODES)[number]

/** The longest glide, in seconds (49.3). 0 = no glide. */
export const GLIDE_MAX_SECONDS = 2

export interface VoiceModeSettings {
  readonly voiceMode: VoiceMode
  /** Seconds, 0-2: constant time, linear in semitones (49.3). */
  readonly glide: number
}

export const DEFAULT_VOICE_MODE_SETTINGS: VoiceModeSettings = { voiceMode: 'poly', glide: 0 }

/** A change to the settings: omit a field to keep it (one sent as `undefined` is refused). */
export const voiceModeSettingsPatchSchema = z
  .object({
    voiceMode: z.enum(VOICE_MODES).exactOptional(),
    glide: z.number().min(0).max(GLIDE_MAX_SECONDS).exactOptional(),
  })
  .strict()
export type VoiceModeSettingsPatch = z.infer<typeof voiceModeSettingsPatchSchema>
