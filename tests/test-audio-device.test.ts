import { describe, expect, it } from 'vitest'
import type { AudioOutput } from '../packages/sc-core/src/audio/devices.js'
import {
  bluetoothDefaultOutput,
  chooseTestAudioDevice,
  describeAudioDeviceTrouble,
  TEST_AUDIO_DEVICE_NAME,
} from './setup/test-audio-device.js'

function output(name: string, transport: string, isDefault = false): AudioOutput {
  return { name, outputChannels: 2, inputChannels: 0, transport, isDefault }
}

const speakers = output('MacBook Pro Speakers', 'builtin')
const blackHole = output(TEST_AUDIO_DEVICE_NAME, 'virtual')
const airpods = output('Owner’s AirPods Max', 'bluetooth', true)

describe('chooseTestAudioDevice (#65, 65.7)', () => {
  it('picks BlackHole 16ch when it is listed, wherever it sits', () => {
    expect(chooseTestAudioDevice([airpods, speakers, blackHole])).toBe('BlackHole 16ch')
  })

  it('falls back to the built-in output', () => {
    expect(chooseTestAudioDevice([airpods, speakers])).toBe('MacBook Pro Speakers')
  })

  it('never picks another BlackHole size, a Bluetooth or a virtual output', () => {
    expect(() =>
      chooseTestAudioDevice([
        airpods,
        output('BlackHole 2ch', 'virtual'),
        output('Microsoft Teams Audio', 'virtual'),
      ]),
    ).toThrow(/no BlackHole 16ch or built-in output.*BlackHole 2ch.*brew install/s)
  })

  it('fails fast on an empty list, saying so', () => {
    expect(() => chooseTestAudioDevice([])).toThrow(/outputs: \(none\)/)
  })
})

describe('bluetoothDefaultOutput', () => {
  it('names a Bluetooth (or Bluetooth LE) default output', () => {
    expect(bluetoothDefaultOutput([speakers, airpods])).toBe('Owner’s AirPods Max')
    expect(bluetoothDefaultOutput([output('Buds', 'bluetoothle', true)])).toBe('Buds')
  })

  it('is null on a built-in or virtual default, a Bluetooth non-default, or no default', () => {
    expect(bluetoothDefaultOutput([output('MacBook Pro Speakers', 'builtin', true)])).toBeNull()
    expect(bluetoothDefaultOutput([output('BlackHole 16ch', 'virtual', true)])).toBeNull()
    expect(bluetoothDefaultOutput([speakers, { ...airpods, isDefault: false }])).toBeNull()
    expect(bluetoothDefaultOutput([])).toBeNull()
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
