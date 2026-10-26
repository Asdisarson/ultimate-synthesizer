import { describe, expect, it } from 'vitest'
import type { AudioOutput } from '../packages/sc-core/src/audio/devices.js'
import { TEST_AUDIO_DEVICE_ENV } from '../packages/sc-core/src/session.js'
import { TEST_AUDIO_DEVICE_NAME as SCRIPTS_DEVICE_NAME } from '../scripts/lib/test-audio-device.mjs'
import {
  chooseTestAudioDevice,
  describeAudioDeviceTrouble,
  describeDeviceViolation,
  MISSING_DEVICE_PREFIX,
  resolveTestAudioDevice,
  TEST_AUDIO_DEVICE_NAME,
} from './setup/test-audio-device.js'

function output(name: string, transport: string, isDefault = false): AudioOutput {
  return { name, outputChannels: 2, inputChannels: 0, transport, isDefault }
}

const speakers = output('MacBook Pro Speakers', 'builtin')
const blackHole = output(TEST_AUDIO_DEVICE_NAME, 'virtual')
const airpods = output('Owner’s AirPods Max', 'bluetooth', true)

describe('chooseTestAudioDevice (#65, 65.7: BlackHole 16ch only)', () => {
  it('picks BlackHole 16ch when it is listed, wherever it sits', () => {
    expect(chooseTestAudioDevice([airpods, speakers, blackHole])).toBe('BlackHole 16ch')
  })

  it('never falls back to the built-in output: it fails fast, listing the outputs and the install', () => {
    expect(() => chooseTestAudioDevice([airpods, speakers])).toThrow(
      /BlackHole 16ch is not installed.*brew install blackhole-16ch.*Outputs found: Owner’s AirPods Max \(bluetooth\), MacBook Pro Speakers \(builtin\)/s,
    )
  })

  it('never picks another BlackHole size', () => {
    expect(() => chooseTestAudioDevice([output('BlackHole 2ch', 'virtual')])).toThrow(
      /BlackHole 2ch \(virtual\)/,
    )
  })

  it('fails fast on an empty list, saying so', () => {
    expect(() => chooseTestAudioDevice([])).toThrow(/Outputs found: \(none\)/)
  })

  it('names the same device as the smokes’ helper (scripts/lib)', () => {
    expect(SCRIPTS_DEVICE_NAME).toBe(TEST_AUDIO_DEVICE_NAME)
  })
})

describe('resolveTestAudioDevice', () => {
  it('BlackHole 16ch, unset or already set to it', () => {
    expect(resolveTestAudioDevice([blackHole], undefined)).toBe('BlackHole 16ch')
    expect(resolveTestAudioDevice([blackHole], '')).toBe('BlackHole 16ch')
    expect(resolveTestAudioDevice([blackHole], 'BlackHole 16ch')).toBe('BlackHole 16ch')
  })

  it('still checks BlackHole is installed when the variable names it', () => {
    expect(() => resolveTestAudioDevice([speakers], 'BlackHole 16ch')).toThrow(/brew install/)
  })

  it('refuses any other device the run set', () => {
    expect(() => resolveTestAudioDevice([speakers, blackHole], 'MacBook Pro Speakers')).toThrow(
      /USYN_TEST_AUDIO_DEVICE="MacBook Pro Speakers".*BlackHole 16ch only/,
    )
  })
})

describe('describeDeviceViolation (the integration device guard)', () => {
  const pinnedEnv = { [TEST_AUDIO_DEVICE_ENV]: 'BlackHole 16ch' }

  it('passes BlackHole 16ch, pinned or through the env', () => {
    expect(describeDeviceViolation('BlackHole 16ch', {})).toBeNull()
    expect(describeDeviceViolation(undefined, pinnedEnv)).toBeNull()
  })

  it('fails the default output (null, or undefined with no env) and any other device', () => {
    expect(describeDeviceViolation(null, pinnedEnv)).toMatch(
      /macOS's default output, not BlackHole 16ch/,
    )
    expect(describeDeviceViolation(undefined, {})).toMatch(/macOS's default output/)
    expect(describeDeviceViolation('MacBook Pro Speakers', pinnedEnv)).toMatch(
      /"MacBook Pro Speakers", not BlackHole 16ch/,
    )
  })

  it('lets a reserved missing name through: sclang refuses it before scsynth starts', () => {
    expect(describeDeviceViolation(`${MISSING_DEVICE_PREFIX} 123`, {})).toBeNull()
  })

  it('has no opt-in: no environment variable lets another device through (10-26)', () => {
    const env = { ...pinnedEnv, USYN_ALLOW_DEFAULT_OUTPUT: '1' }
    expect(describeDeviceViolation(null, env)).toMatch(/macOS's default output/)
    expect(describeDeviceViolation('MacBook Pro Speakers', env)).toMatch(/"MacBook Pro Speakers"/)
    expect(describeDeviceViolation(null, env)).not.toMatch(/opt in|USYN_ALLOW/)
  })
})

describe('describeAudioDeviceTrouble (the rate guard)', () => {
  it('fails on stalled and rateChanged events, with what moved', () => {
    expect(
      describeAudioDeviceTrouble([
        { kind: 'rateChanged', nominal: 48000, actual: 24000 },
        { kind: 'stalled', nominal: 48000, actual: 0 },
      ]),
    ).toBe('audio device changed or stalled (rateChanged 48000 → 24000 Hz; stalled 48000 → 0 Hz)')
  })

  it('ignores degraded and nothing at all', () => {
    expect(describeAudioDeviceTrouble([{ kind: 'degraded', reason: 'no donor' }])).toBeNull()
    expect(describeAudioDeviceTrouble([])).toBeNull()
  })
})
