import { afterAll, afterEach } from 'vitest'
import type { AudioDeviceEvent } from '../../packages/sc-core/src/audio/device-monitor.js'
import { listAudioOutputs } from '../../packages/sc-core/src/audio/devices.js'
import { ScSession, TEST_AUDIO_DEVICE_ENV } from '../../packages/sc-core/src/session.js'
import {
  describeAudioDeviceTrouble,
  describeDeviceViolation,
  resolveTestAudioDevice,
} from './test-audio-device.js'

/**
 * The integration projects' setup (#65, decision 65.7), after
 * test-port-lease-dir.ts. Never in the unit projects: it asks system_profiler
 * and fails fast on a machine without BlackHole 16ch.
 *
 * 1. The device. Every session boots on BlackHole 16ch: sessions created
 *    without an `outputDevice` read `USYN_TEST_AUDIO_DEVICE`
 *    (ScSessionOptions.outputDevice), set here. It must be installed (no
 *    fallback: `brew install blackhole-16ch`), and a run that set the variable
 *    to another device is refused (test-audio-device.ts).
 *
 * 2. The device guard. A session created on anything but BlackHole 16ch —
 *    `outputDevice: null` (macOS's default) or another name — fails its test,
 *    unless the run opts in with `USYN_ALLOW_DEFAULT_OUTPUT=1`; a reserved
 *    missing name (`MISSING_DEVICE_PREFIX`) passes, sclang refusing it before
 *    scsynth starts. The create is refused before anything boots, and the
 *    test fails at its end even if it caught that.
 *
 * 3. The rate guard. Every session this file's tests create reports its
 *    `audioDevice` events here, and a `stalled` or `rateChanged` one fails the
 *    test it happened in ("audio device changed or stalled (…)"): a recording
 *    made across a device change measures the change, not the engine.
 *    `degraded` never fails.
 *
 * Both guards wrap `ScSession.create` — the only way to make a session (the
 * constructor is private) — so sc-core carries no test-only code and no call
 * site changes. It must patch the module the tests import
 * (packages/sc-core/src/session.ts, through the same path), or it guards
 * nothing. A session in a forked child (the concurrent test's, from `dist`) is
 * outside it; it inherits the pinned device's env. A scsynth a test starts by
 * hand passes `-H BlackHole 16ch` itself (session.concurrent.integration.test.ts).
 */

process.env[TEST_AUDIO_DEVICE_ENV] = resolveTestAudioDevice(
  await listAudioOutputs(),
  process.env[TEST_AUDIO_DEVICE_ENV],
)
console.info(`[usyn] integration audio device: ${process.env[TEST_AUDIO_DEVICE_ENV]}`)

const events: AudioDeviceEvent[] = []
const violations: string[] = []

const create = ScSession.create.bind(ScSession)
ScSession.create = (opts, attach) => {
  const violation = describeDeviceViolation(opts.outputDevice, process.env)
  if (violation !== null) {
    violations.push(violation)
    return Promise.reject(new Error(violation))
  }
  return create(opts, (session) => {
    // Listening before the boot, ahead of the caller's attach: nothing is missed.
    session.on('audioDevice', (event) => events.push(event))
    attach?.(session)
  })
}

/** Throws the guards' failure for what happened since the last check. */
function checkAudioDevice(): void {
  const refused = violations.splice(0)
  if (refused.length > 0) throw new Error(refused.join('; '))
  const message = describeAudioDeviceTrouble(events.splice(0))
  if (message !== null) throw new Error(message)
}

afterEach(checkAudioDevice)
// What landed outside any test: a file-level beforeAll/afterAll boot or dispose.
afterAll(checkAudioDevice)
