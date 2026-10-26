import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VOICE_MODE_SETTINGS,
  GLIDE_MAX_SECONDS,
  VOICE_MODES,
  voiceModeSettingsPatchSchema,
} from './voice-mode.js'

describe('voice mode settings (#49)', () => {
  it('default to poly with no glide; the modes are poly, mono and legato', () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS).toEqual({ voiceMode: 'poly', glide: 0 })
    expect(VOICE_MODES).toEqual(['poly', 'mono', 'legato'])
    expect(GLIDE_MAX_SECONDS).toBe(2)
  })

  it('a patch takes a mode and a glide time in 0-2 s, each optional', () => {
    expect(voiceModeSettingsPatchSchema.parse({})).toEqual({})
    expect(voiceModeSettingsPatchSchema.parse({ voiceMode: 'legato' })).toEqual({
      voiceMode: 'legato',
    })
    expect(voiceModeSettingsPatchSchema.parse({ glide: 0 })).toEqual({ glide: 0 })
    expect(voiceModeSettingsPatchSchema.parse({ glide: 2 })).toEqual({ glide: 2 })
    expect(voiceModeSettingsPatchSchema.parse({ voiceMode: 'mono', glide: 0.25 })).toEqual({
      voiceMode: 'mono',
      glide: 0.25,
    })
  })

  it('a patch refuses anything else', () => {
    for (const bad of [
      null,
      'mono',
      { voiceMode: 'unison' },
      { glide: -0.01 },
      { glide: 2.01 },
      { glide: Number.NaN },
      { glide: Number.POSITIVE_INFINITY },
      { glide: '0.5' },
      { glide: undefined },
      { voiceMode: 'mono', extra: 1 },
    ]) {
      expect(voiceModeSettingsPatchSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })
})
