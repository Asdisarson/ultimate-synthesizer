import { afterAll, afterEach } from 'vitest'
import type { AudioDeviceEvent } from '../../packages/sc-core/src/audio/device-monitor.js'
import { listAudioOutputs } from '../../packages/sc-core/src/audio/devices.js'
import { ScSession, TEST_AUDIO_DEVICE_ENV } from '../../packages/sc-core/src/session.js'
import { chooseTestAudioDevice, describeAudioDeviceTrouble } from './test-audio-device.js'

/**
 * The integration projects' setup (#65, decision 65.7), after
 * test-port-lease-dir.ts. Never in the unit projects: it asks system_profiler
 * and fails fast on a machine with no device to test on.
 *
 * 1. The device. Sessions created without an `outputDevice` boot on
 *    `USYN_TEST_AUDIO_DEVICE` (ScSessionOptions.outputDevice); this pins it to
 *    BlackHole 16ch, else the built-in output (test-audio-device.ts), unless the
 *    run already set it. Never the macOS default, which may be a Bluetooth
 *    headset another app moves between rates.
 *
 * 2. The rate guard. Every session this file's tests create reports its
 *    `audioDevice` events here, and a `stalled` or `rateChanged` one fails the
 *    test it happened in ("audio device changed or stalled (…)"): a recording
 *    made across a device change measures the change, not the engine.
 *    `degraded` never fails. The hook wraps `ScSession.create` — the only way to
 *    make a session (the constructor is private) — so sc-core carries no
 *    test-only code and no call site changes. It must patch the module the
 *    tests import (packages/sc-core/src/session.ts, through the same path), or
 *    it guards nothing. A session in a forked child (the concurrent test's,
 *    from `dist`) is outside it; it still inherits the pinned device's env.
 */

if (!process.env[TEST_AUDIO_DEVICE_ENV]) {
  process.env[TEST_AUDIO_DEVICE_ENV] = chooseTestAudioDevice(await listAudioOutputs())
  console.info(`[usyn] integration audio device: ${process.env[TEST_AUDIO_DEVICE_ENV]}`)
}

const events: AudioDeviceEvent[] = []

const create = ScSession.create.bind(ScSession)
ScSession.create = (opts, attach) =>
  create(opts, (session) => {
    // Listening before the boot, ahead of the caller's attach: nothing is missed.
    session.on('audioDevice', (event) => events.push(event))
    attach?.(session)
  })

/** Throws the guard's failure for what was reported since the last check. */
function checkAudioDevice(): void {
  const message = describeAudioDeviceTrouble(events.splice(0))
  if (message !== null) throw new Error(message)
}

afterEach(checkAudioDevice)
// What landed outside any test: a file-level beforeAll/afterAll boot or dispose.
afterAll(checkAudioDevice)
