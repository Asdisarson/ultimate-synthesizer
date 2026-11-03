import { describe, expect, it } from 'vitest'
import type {
  AudioOutputInfo,
  AudioOutputList,
  DeviceNotice,
} from '../../../shared/ipc-contract.js'
import {
  deviceNoticeView,
  outputLabel,
  outputOptions,
  pickedOutput,
  SYSTEM_DEFAULT,
  selectedOutputValue,
} from './audio-output.js'

/** The Settings Output picker and the header's device notice (#65), as pure data. */

const out = (name: string, extra: Partial<AudioOutputInfo> = {}): AudioOutputInfo => ({
  name,
  outputChannels: 2,
  inputChannels: 0,
  transport: 'builtin',
  isDefault: false,
  ...extra,
})

const SPEAKERS = out('MacBook Pro Speakers', { isDefault: true })
const BLACKHOLE = out('BlackHole 16ch', {
  outputChannels: 16,
  inputChannels: 16,
  transport: 'virtual',
})
const AIRPODS = out('AirPods Pro', { transport: 'bluetooth', inputChannels: 1 })

const list = (outputs: AudioOutputInfo[], defaultName: string | null = null): AudioOutputList => ({
  outputs,
  defaultName,
})

describe('outputLabel', () => {
  it('names a wired or virtual output as it is', () => {
    expect(outputLabel(SPEAKERS)).toBe('MacBook Pro Speakers')
    expect(outputLabel(BLACKHOLE)).toBe('BlackHole 16ch')
  })

  it('marks a Bluetooth output (classic or LE): it plays only while it is the macOS output', () => {
    expect(outputLabel(AIRPODS)).toBe('AirPods Pro (Bluetooth)')
    expect(outputLabel(out('Beats', { transport: 'bluetoothle' }))).toBe('Beats (Bluetooth)')
  })
})

describe('outputOptions', () => {
  it('starts with System default, naming the current macOS default, then every output', () => {
    expect(outputOptions(list([SPEAKERS, BLACKHOLE, AIRPODS], SPEAKERS.name), null)).toEqual([
      { value: SYSTEM_DEFAULT, label: 'System default (MacBook Pro Speakers)' },
      { value: 'MacBook Pro Speakers', label: 'MacBook Pro Speakers' },
      { value: 'BlackHole 16ch', label: 'BlackHole 16ch' },
      { value: 'AirPods Pro', label: 'AirPods Pro (Bluetooth)' },
    ])
  })

  it('reads plain "System default" when the default is unknown, or the list has not loaded', () => {
    expect(outputOptions(list([BLACKHOLE]), null)[0]).toEqual({
      value: SYSTEM_DEFAULT,
      label: 'System default',
    })
    expect(outputOptions(null, null)).toEqual([{ value: SYSTEM_DEFAULT, label: 'System default' }])
  })

  it('lists a Bluetooth headset once: its input and output twins share one name', () => {
    const twins = [AIRPODS, out('AirPods Pro', { transport: 'bluetooth', outputChannels: 1 })]
    const values = outputOptions(list(twins), null).map((option) => option.value)
    expect(values).toEqual([SYSTEM_DEFAULT, 'AirPods Pro'])
  })

  it('keeps a saved output that is not connected, saying so, at the end', () => {
    const options = outputOptions(list([SPEAKERS], SPEAKERS.name), 'Studio Display Speakers')
    expect(options.at(-1)).toEqual({
      value: 'Studio Display Speakers',
      label: 'Saved: Studio Display Speakers (not connected)',
    })
  })

  it('shows a connected saved output in its place, once', () => {
    const options = outputOptions(list([SPEAKERS, BLACKHOLE], SPEAKERS.name), 'BlackHole 16ch')
    expect(options.filter((option) => option.value === 'BlackHole 16ch')).toHaveLength(1)
    expect(options.some((option) => option.label.startsWith('Saved:'))).toBe(false)
  })

  it('names the saved output plainly while the list is loading or failed: whether it is connected is unknown', () => {
    expect(outputOptions(null, 'BlackHole 16ch')).toEqual([
      { value: SYSTEM_DEFAULT, label: 'System default' },
      { value: 'BlackHole 16ch', label: 'BlackHole 16ch' },
    ])
  })
})

describe('the select value', () => {
  it('maps System default to null and back; a device to its name', () => {
    expect(selectedOutputValue(null)).toBe(SYSTEM_DEFAULT)
    expect(selectedOutputValue('BlackHole 16ch')).toBe('BlackHole 16ch')
    expect(pickedOutput(SYSTEM_DEFAULT)).toBeNull()
    expect(pickedOutput('BlackHole 16ch')).toBe('BlackHole 16ch')
  })
})

describe('deviceNoticeView', () => {
  const view = (notice: DeviceNotice) => deviceNoticeView(notice)
  const actions = (notice: DeviceNotice) => view(notice).actions

  it('a pinned output missing at boot: "<device> isn\'t connected", use the default once or change it', () => {
    const notice: DeviceNotice = {
      kind: 'missingAtBoot',
      device: 'Studio Display Speakers',
      reason: 'missing',
      fallback: 'MacBook Pro Speakers',
    }
    expect(view(notice).text).toBe("Studio Display Speakers isn't connected")
    expect(actions(notice)).toEqual([
      { action: 'useDefault', label: 'Use MacBook Pro Speakers this time' },
      { action: 'changeDevice', label: 'Change device…' },
    ])
  })

  it('a Bluetooth headset macOS is not routing to: it must be the macOS output', () => {
    const notice: DeviceNotice = {
      kind: 'missingAtBoot',
      device: 'AirPods Pro',
      reason: 'notSelectable',
      fallback: 'MacBook Pro Speakers',
    }
    expect(view(notice).text).toBe('AirPods Pro must be the macOS output to use it')
    expect(actions(notice).map((a) => a.action)).toEqual(['useDefault', 'changeDevice'])
  })

  it('names "the system default" when the default output could not be listed', () => {
    const notice: DeviceNotice = {
      kind: 'missingAtBoot',
      device: 'X',
      reason: 'missing',
      fallback: null,
    }
    expect(actions(notice)[0]).toEqual({
      action: 'useDefault',
      label: 'Use the system default this time',
    })
  })

  it('an output gone mid-session: "<device> disconnected" with Reboot', () => {
    const notice: DeviceNotice = { kind: 'disconnected', device: 'BlackHole 16ch' }
    expect(view(notice).text).toBe('BlackHole 16ch disconnected')
    expect(actions(notice)).toEqual([{ action: 'reboot', label: 'Reboot' }])
    expect(view({ kind: 'disconnected', device: null }).text).toBe('Audio output disconnected')
  })

  it('a device that would not start: "Couldn\'t start <device>" with Reboot', () => {
    expect(view({ kind: 'startFailed', device: 'BlackHole 16ch' }).text).toBe(
      "Couldn't start BlackHole 16ch",
    )
    expect(view({ kind: 'startFailed', device: null }).text).toBe("Couldn't start the audio output")
    expect(actions({ kind: 'startFailed', device: null })).toEqual([
      { action: 'reboot', label: 'Reboot' },
    ])
  })

  it('degraded: a short warning, the detail as its tooltip, and a dismiss', () => {
    const notice: DeviceNotice = { kind: 'degraded', detail: 'macOS may open a microphone' }
    expect(view(notice).text).toBe('Audio input may use the microphone')
    expect(view(notice).detail).toBe('macOS may open a microphone')
    expect(actions(notice)).toEqual([{ action: 'dismiss', label: 'Dismiss' }])
  })

  it('stops audio for every kind but degraded (the tone the header shows)', () => {
    expect(view({ kind: 'degraded', detail: 'd' }).tone).toBe('warn')
    expect(view({ kind: 'disconnected', device: 'X' }).tone).toBe('danger')
    expect(view({ kind: 'startFailed', device: 'X' }).tone).toBe('danger')
    expect(
      view({ kind: 'missingAtBoot', device: 'X', reason: 'missing', fallback: null }).tone,
    ).toBe('danger')
  })
})
