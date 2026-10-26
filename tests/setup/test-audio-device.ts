import type { AudioDeviceEvent } from '../../packages/sc-core/src/audio/device-monitor.js'
import type { AudioOutput } from '../../packages/sc-core/src/audio/devices.js'

/**
 * The integration suite's audio device (#65, decision 65.7, tightened 10-26):
 * BlackHole 16ch, and nothing else. Pure: the setup file (`audio-device.ts`)
 * feeds it `listAudioOutputs()` and the environment, and the unit suite tests
 * it without touching the machine's devices. The smokes' twin is
 * `scripts/lib/test-audio-device.mjs`.
 */

/** The one device every test and smoke that boots SC plays on (`brew install blackhole-16ch`). */
export const TEST_AUDIO_DEVICE_NAME = 'BlackHole 16ch'

/** Read by ScSession when a session is given no `outputDevice` (session.ts TEST_AUDIO_DEVICE_ENV). */
const TEST_AUDIO_DEVICE_ENV = 'USYN_TEST_AUDIO_DEVICE'

/**
 * `=1` opts a run in to the boots that can't be pinned to BlackHole: the live
 * default-output boot and a pin on another real device (the built-in speakers'
 * `Streams: 0`). Unset, those tests skip and the device guard fails any other boot.
 */
export const ALLOW_DEFAULT_OUTPUT_ENV = 'USYN_ALLOW_DEFAULT_OUTPUT'

/**
 * Pinned names that start with this match no device on any machine: sclang
 * refuses them before scsynth starts (ScDeviceError `missing`), so the device
 * guard lets a test create a session with one.
 */
export const MISSING_DEVICE_PREFIX = 'usyn bogus device'

export function defaultOutputAllowed(env: NodeJS.ProcessEnv): boolean {
  return env[ALLOW_DEFAULT_OUTPUT_ENV] === '1'
}

/**
 * BlackHole 16ch when it is listed. Otherwise throws, naming every output that
 * is there, with the install command: there is no fallback to another device.
 */
export function chooseTestAudioDevice(outputs: readonly AudioOutput[]): string {
  if (outputs.some((output) => output.name === TEST_AUDIO_DEVICE_NAME)) {
    return TEST_AUDIO_DEVICE_NAME
  }
  const names = outputs.map((output) => `${output.name} (${output.transport})`).join(', ')
  throw new Error(
    `${TEST_AUDIO_DEVICE_NAME} is not installed, and every test that boots SuperCollider runs ` +
      `on it (#65): brew install blackhole-16ch. Outputs found: ${names || '(none)'}`,
  )
}

/**
 * The value the setup gives `USYN_TEST_AUDIO_DEVICE`: BlackHole 16ch, which
 * must be listed. A run that set the variable to anything else is refused.
 */
export function resolveTestAudioDevice(
  outputs: readonly AudioOutput[],
  current: string | undefined,
): string {
  if (current !== undefined && current !== '' && current !== TEST_AUDIO_DEVICE_NAME) {
    throw new Error(
      `${TEST_AUDIO_DEVICE_ENV}=${JSON.stringify(current)}: the integration suite runs on ` +
        `${TEST_AUDIO_DEVICE_NAME} only (#65). Unset it.`,
    )
  }
  return chooseTestAudioDevice(outputs)
}

/**
 * The device guard (integration side): the failure for a session created with
 * `outputDevice` (ScSessionOptions; undefined reads `USYN_TEST_AUDIO_DEVICE`
 * as session.ts does), or null when it is allowed: BlackHole 16ch, a reserved
 * missing name, or anything at all once `USYN_ALLOW_DEFAULT_OUTPUT=1`.
 */
export function describeDeviceViolation(
  outputDevice: string | null | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const resolved = outputDevice === undefined ? env[TEST_AUDIO_DEVICE_ENV] || null : outputDevice
  if (resolved === TEST_AUDIO_DEVICE_NAME) return null
  if (resolved?.startsWith(MISSING_DEVICE_PREFIX)) return null
  if (defaultOutputAllowed(env)) return null
  const what = resolved === null ? "macOS's default output" : JSON.stringify(resolved)
  return (
    `a session was created on ${what}, not ${TEST_AUDIO_DEVICE_NAME}: every test that boots ` +
    `SC runs on ${TEST_AUDIO_DEVICE_NAME} (#65). Pin it, or opt in with ${ALLOW_DEFAULT_OUTPUT_ENV}=1`
  )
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
