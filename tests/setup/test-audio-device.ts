import type { AudioDeviceEvent } from '../../packages/sc-core/src/audio/device-monitor.js'
import type { AudioOutput } from '../../packages/sc-core/src/audio/devices.js'

/**
 * The integration suite's audio device (#65, decision 65.7), pure: the setup
 * file (`audio-device.ts`) feeds it `listAudioOutputs()`, and the unit suite
 * tests it without touching the machine's devices.
 */

/** The virtual device integration tests play on when it is installed (`brew install blackhole-16ch`). */
export const TEST_AUDIO_DEVICE_NAME = 'BlackHole 16ch'

/** Overrides the Bluetooth-default skip of the default-mode integration test. */
export const ALLOW_BT_DEFAULT_ENV = 'USYN_ALLOW_BT_DEFAULT'

/**
 * BlackHole 16ch if listed, else the built-in output (a positive pick: never
 * Bluetooth, never another virtual device). Neither: throws, naming what is there.
 */
export function chooseTestAudioDevice(outputs: readonly AudioOutput[]): string {
  const chosen =
    outputs.find((output) => output.name === TEST_AUDIO_DEVICE_NAME) ??
    outputs.find((output) => output.transport === 'builtin')
  if (chosen) return chosen.name
  const names = outputs.map((output) => `${output.name} (${output.transport})`).join(', ')
  throw new Error(
    `no ${TEST_AUDIO_DEVICE_NAME} or built-in output to run the integration suite on; ` +
      `outputs: ${names || '(none)'}. Install BlackHole 16ch (brew install blackhole-16ch) ` +
      'or set USYN_TEST_AUDIO_DEVICE to a non-Bluetooth output.',
  )
}

/** The default output's name when it is a Bluetooth (or Bluetooth LE) device, else null. */
export function bluetoothDefaultOutput(outputs: readonly AudioOutput[]): string | null {
  const found = outputs.find((output) => output.isDefault)
  return found?.transport.startsWith('bluetooth') ? found.name : null
}

/**
 * The rate guard's failure message for what a test's sessions reported, or
 * null when nothing fails it: `stalled` and `rateChanged` fail, `degraded` doesn't.
 */
export function describeAudioDeviceTrouble(events: readonly AudioDeviceEvent[]): string | null {
  const details = events.flatMap((event) =>
    event.kind === 'degraded' ? [] : [`${event.kind} ${event.nominal} → ${event.actual} Hz`],
  )
  return details.length === 0 ? null : `audio device changed or stalled (${details.join('; ')})`
}
