import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  defaultOutputName,
  defaultOutputOf,
  deviceFailureLine,
  listAudioOutputs,
  parseAudioOutputs,
  ScDeviceError,
  SYSTEM_PROFILER_ARGS,
  SYSTEM_PROFILER_PATH,
} from './devices.js'

const fixture = readFileSync(
  join(import.meta.dirname, '__fixtures__/system-profiler-audio.json'),
  'utf8',
)

/** One `_items` entry list wrapped the way system_profiler prints it. */
const profile = (items: readonly Record<string, unknown>[]) =>
  JSON.stringify({ SPAudioDataType: [{ _items: items, _name: 'coreaudio_device' }] })

describe('parseAudioOutputs', () => {
  it('lists the devices with output channels only, in order, from the captured fixture', () => {
    expect(parseAudioOutputs(fixture)).toEqual([
      {
        name: 'BlackHole 16ch',
        outputChannels: 16,
        inputChannels: 16,
        transport: 'virtual',
        isDefault: false,
      },
      {
        name: 'MacBook Pro Speakers',
        outputChannels: 2,
        inputChannels: 0,
        transport: 'builtin',
        isDefault: true,
      },
    ])
  })

  it('accepts the parsed object as well as the JSON text', () => {
    expect(parseAudioOutputs(JSON.parse(fixture))).toEqual(parseAudioOutputs(fixture))
  })

  it('keeps the output twin of a Bluetooth headset and drops its same-named input twin (#65)', () => {
    // AirPods active: the input-only HFP object is listed first, under the same name.
    const outputs = parseAudioOutputs(
      profile([
        {
          _name: 'Owner’s AirPods Max',
          coreaudio_device_input: 1,
          coreaudio_device_srate: 24000,
          coreaudio_device_transport: 'coreaudio_device_type_bluetooth',
        },
        {
          _name: 'Owner’s AirPods Max',
          coreaudio_default_audio_output_device: 'spaudio_yes',
          coreaudio_device_output: 2,
          coreaudio_device_srate: 48000,
          coreaudio_device_transport: 'coreaudio_device_type_bluetooth',
        },
      ]),
    )
    expect(outputs).toEqual([
      {
        name: 'Owner’s AirPods Max',
        outputChannels: 2,
        inputChannels: 0,
        transport: 'bluetooth',
        isDefault: true,
      },
    ])
  })

  it('normalises known transports and keeps an unknown value raw', () => {
    const transports = parseAudioOutputs(
      profile(
        [
          'coreaudio_device_type_builtin',
          'coreaudio_device_type_virtual',
          'coreaudio_device_type_unknown',
          'coreaudio_device_type_bluetooth',
          'coreaudio_device_type_usb',
          'coreaudio_device_type_hdmi',
          'coreaudio_device_type_something_new',
        ].map((transport, i) => ({
          _name: `Out ${i}`,
          coreaudio_device_output: 2,
          coreaudio_device_transport: transport,
        })),
      ),
    ).map((output) => output.transport)
    expect(transports).toEqual([
      'builtin',
      'virtual',
      'unknown',
      'bluetooth',
      'usb',
      'hdmi',
      'coreaudio_device_type_something_new',
    ])
  })

  it('skips entries without a name or output channels, and a missing transport reads unknown', () => {
    expect(
      parseAudioOutputs(
        profile([
          { coreaudio_device_output: 2 },
          { _name: '', coreaudio_device_output: 2 },
          { _name: 'Zero', coreaudio_device_output: 0 },
          { _name: 'Text', coreaudio_device_output: '2' },
          { _name: 'Plain', coreaudio_device_output: 2 },
        ]),
      ),
    ).toEqual([
      {
        name: 'Plain',
        outputChannels: 2,
        inputChannels: 0,
        transport: 'unknown',
        isDefault: false,
      },
    ])
  })

  it('reads an empty or foreign document as no outputs', () => {
    expect(parseAudioOutputs('{}')).toEqual([])
    expect(parseAudioOutputs({ SPAudioDataType: [] })).toEqual([])
    expect(parseAudioOutputs({ SPAudioDataType: [{}] })).toEqual([])
    expect(parseAudioOutputs(null)).toEqual([])
  })

  it('throws on text that is not JSON', () => {
    expect(() => parseAudioOutputs('not json')).toThrow()
  })
})

describe('listAudioOutputs / defaultOutputName', () => {
  it('asks the runner (never a shell) for system_profiler’s audio JSON', async () => {
    const calls: { file: string; args: readonly string[] }[] = []
    const run = async (file: string, args: readonly string[]) => {
      calls.push({ file, args })
      return fixture
    }
    expect((await listAudioOutputs(run)).map((output) => output.name)).toEqual([
      'BlackHole 16ch',
      'MacBook Pro Speakers',
    ])
    expect(calls).toEqual([{ file: SYSTEM_PROFILER_PATH, args: SYSTEM_PROFILER_ARGS }])
    expect(SYSTEM_PROFILER_PATH).toBe('/usr/sbin/system_profiler')
    expect(SYSTEM_PROFILER_ARGS).toEqual(['SPAudioDataType', '-json'])
  })

  it('names the default output device', async () => {
    expect(await defaultOutputName(async () => fixture)).toBe('MacBook Pro Speakers')
  })

  it('is null when no output is the default', async () => {
    const none = profile([{ _name: 'BlackHole 2ch', coreaudio_device_output: 2 }])
    expect(await defaultOutputName(async () => none)).toBeNull()
  })

  it('passes a runner failure through', async () => {
    await expect(
      listAudioOutputs(async () => {
        throw new Error('spawn failed')
      }),
    ).rejects.toThrow('spawn failed')
  })
})

describe('ScDeviceError', () => {
  it('names the device and carries why it could not be used', () => {
    const err = new ScDeviceError('Spike “Q”', 'missing', 'no output device matches it')
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ScDeviceError')
    expect(err.device).toBe('Spike “Q”')
    expect(err.reason).toBe('missing')
    expect(err.message).toContain('"Spike “Q”"')
    expect(err.message).toContain('no output device matches it')
  })

  it('names the system default output when no device was pinned', () => {
    const err = new ScDeviceError(null, 'startFailed', 'scsynth could not start it')
    expect(err.device).toBeNull()
    expect(err.reason).toBe('startFailed')
    expect(err.message).toMatch(/^the system default audio output: scsynth could not start it/)
  })
})

describe('defaultOutputOf: the default in a listing (pure; the app and defaultOutputName share it)', () => {
  const out = (name: string, isDefault: boolean) => ({
    name,
    outputChannels: 2,
    inputChannels: 0,
    transport: 'builtin',
    isDefault,
  })
  it('names the output marked the default, or null when none is', () => {
    expect(defaultOutputOf([out('A', false), out('B', true)])).toBe('B')
    expect(defaultOutputOf([out('A', false)])).toBeNull()
    expect(defaultOutputOf([])).toBeNull()
  })
})

describe('deviceFailureLine: scsynth\u2019s words about its device, for a message only (#65)', () => {
  it('finds a device that would not start, or one without an output stream', () => {
    for (const line of [
      "ERROR: AudioDeviceStart failed '!dev'",
      'AudioDeviceStart failed',
      'ERROR: start audio failed.',
      "couldn't start: '!dev'",
      'get kAudioDevicePropertyStreamFormat error ?ohw',
    ]) {
      expect(deviceFailureLine(['Booting server', `  ${line} `, 'Server exited'])).toBe(line)
    }
  })

  it('is null when scsynth said nothing about its device', () => {
    expect(deviceFailureLine(['ERROR: failed to open UDP socket: address in use.'])).toBeNull()
    expect(deviceFailureLine([])).toBeNull()
  })

  it('takes the first device line when there are several', () => {
    expect(
      deviceFailureLine(['get kAudioDevicePropertyStreamFormat error ?ohw', 'start audio failed']),
    ).toBe('get kAudioDevicePropertyStreamFormat error ?ohw')
  })
})
