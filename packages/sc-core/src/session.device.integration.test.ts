import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  chooseTestAudioDevice,
  MISSING_DEVICE_PREFIX,
} from '../../../tests/setup/test-audio-device.js'
import { listAudioOutputs, ScDeviceError } from './audio/devices.js'
import { escapeScString } from './lang/eval-protocol.js'
import { ScSession } from './session.js'

/**
 * Real SuperCollider's audio devices (#65): scsynth never opens the default
 * input — the mic, so a Bluetooth headset stays out of call mode. Default
 * mode: a donor device with no inputs holds the input side, and the output is
 * macOS's default. Pinned: that one device both ways. A name no output device
 * matches boots nothing. And the bootstrap's pick, run in real sclang on the
 * device lists of the machines that matter. Gated behind SC_INTEGRATION=1.
 * Every boot here is pinned to BlackHole 16ch (tests/setup/test-audio-device.ts,
 * 65.7), the sclang pick's cases included. Two boots can't be: the live
 * default-mode boot (macOS's real default output) and the output-only pin
 * (the built-in speakers' `Streams: 0`). They are skipped, with no opt-in:
 * the user's 10-26 decision is BlackHole 16ch only, and the device guard
 * (tests/setup/audio-device.ts) would fail them. The donor pick they relied on
 * is still covered by the sclang pick cases below, on known device lists.
 */

const execFileAsync = promisify(execFile)

/** Why a boot that can't be pinned to BlackHole 16ch is skipped. */
const REAL_OUTPUT_ONLY =
  'plays on a real output, not BlackHole 16ch (#65, decided 10-26): every test boots on ' +
  'BlackHole 16ch only, with no opt-in'

let device: string
/** An output-only device (no input channels at all), when there is one: the built-in speakers. */
let outputOnly: string | undefined
let root: string
let sessions: ScSession[]

beforeAll(async () => {
  const outputs = await listAudioOutputs()
  device = chooseTestAudioDevice(outputs)
  outputOnly = outputs.find(
    (output) => output.transport === 'builtin' && output.inputChannels === 0,
  )?.name
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'usyn-device-'))
  sessions = []
})

afterEach(async () => {
  for (const session of sessions) await session.dispose().catch(() => {})
  await rm(root, { recursive: true, force: true })
})

/** Boot on `outputDevice` (null: default mode) in this test's own dirs, collecting every post line from the start. */
async function boot(outputDevice: string | null, posts: string[]): Promise<ScSession> {
  return ScSession.create(
    {
      runDir: join(root, 'run'),
      audioDir: join(root, 'audio'),
      stateDir: join(root, 'state'),
      outputDevice,
    },
    (booting) => {
      sessions.push(booting)
      booting.on('post', (line) => posts.push(line))
    },
  )
}

/** Every process whose command line names this test's dirs (sclang's run dir, scsynth's -P audio dir). */
async function processesUsing(dir: string): Promise<string[]> {
  const { stdout } = await execFileAsync('ps', ['-axww', '-o', 'pid=,command='])
  return stdout.split('\n').filter((line) => line.includes(dir))
}

/** The lines scsynth printed for one direction: `"<name>" <Input|Output> Device` and what follows. */
function deviceSection(posts: readonly string[], direction: 'Input' | 'Output'): string[] {
  const start = posts.findIndex((line) => line.trim().endsWith(`" ${direction} Device`))
  if (start === -1) return []
  const section = [posts[start] as string]
  for (const line of posts.slice(start + 1)) {
    if (!/^\s/.test(line) || line.trim() === '') break
    section.push(line)
  }
  return section
}

/** An sclang array of string literals. */
const scList = (names: readonly string[]) =>
  `[${names.map((name) => `"${escapeScString(name)}"`).join(', ')}]`

/** sclang's answer to `code`, which must evaluate to a String. */
async function evalString(session: ScSession, code: string): Promise<string> {
  const result = await session.eval(code)
  if (!result.ok) throw new Error(`eval failed: ${result.error}`)
  return result.result ?? ''
}

describe('ScSession in default mode (#65)', () => {
  it('opens the donor for input, with no input streams, and the default output; never the mic', async (context) => {
    context.skip(REAL_OUTPUT_ONLY)
    const posts: string[] = []
    const session = await boot(null, posts)
    expect(session.state).toBe('ready')
    const log = posts.join('\n')
    const donor = await evalString(
      session,
      '~usynPickDonor.value(ServerOptions.devices, ServerOptions.inDevices, ServerOptions.outDevices).asString',
    )
    expect(donor, log).not.toBe('nil')
    const donorHasInputs = await evalString(
      session,
      `~usynHasName.value(ServerOptions.inDevices, "${escapeScString(donor)}").asString`,
    )
    expect(['true', 'false']).toContain(donorHasInputs)
    const input = deviceSection(posts, 'Input').map((line) => line.trim())
    expect(input[0], log).toBe(`"${donor}" Input Device`)
    if (donorHasInputs === 'false') expect(input, log).toContain('Streams: 0')
    expect(deviceSection(posts, 'Output')[0], log).toMatch(/" Output Device$/)
    expect(log.match(/" Input Device$/gm), log).toHaveLength(1)
    expect(log).not.toMatch(/audio device degraded/)
  })
})

describe('the bootstrap’s device pick, in real sclang, on known device lists (#65)', () => {
  const AIRPODS = 'Owner’s AirPods M'
  const HOSTILE = 'Spike "Q" $HOME \'x\' `echo INJ` \\ end'
  /** The AirPods experiment's list (#65): the input-only twin first, both truncated alike. */
  const airpods = {
    devices: [
      AIRPODS,
      AIRPODS,
      'Owner’s iPhone Micropho',
      'BlackHole 16ch',
      'MacBook Pro Microphone',
      'MacBook Pro Speakers',
    ],
    ins: [AIRPODS, 'Owner’s iPhone Micropho', 'BlackHole 16ch', 'MacBook Pro Microphone'],
    outs: [AIRPODS, 'BlackHole 16ch', 'MacBook Pro Speakers'],
  }
  /** A Mac mini-like machine: no built-in output-only device, only a display's HDMI audio. */
  const macMini = {
    devices: ['DELL U2720Q', 'BlackHole 2ch', AIRPODS, AIRPODS],
    ins: ['BlackHole 2ch', AIRPODS],
    outs: ['DELL U2720Q', 'BlackHole 2ch', AIRPODS],
  }
  const blackHoleOnly = {
    devices: ['BlackHole 16ch'],
    ins: ['BlackHole 16ch'],
    outs: ['BlackHole 16ch'],
  }
  const virtualOnly = {
    devices: ['Microsoft Teams Audio', 'BlackHole 16ch'],
    ins: ['BlackHole 16ch'],
    outs: ['Microsoft Teams Audio', 'BlackHole 16ch'],
  }
  const wired = {
    devices: ['DELL U2720Q', 'External Headphones'],
    ins: [],
    outs: ['DELL U2720Q', 'External Headphones'],
  }
  const nothing = { devices: [], ins: [], outs: [] }
  const hostile = { devices: [HOSTILE], ins: [], outs: [HOSTILE] }

  const cases: readonly [
    string,
    typeof airpods | typeof nothing,
    string | null,
    boolean,
    string,
  ][] = [
    ['AirPods default mode', airpods, null, false, 'default|MacBook Pro Speakers'],
    [
      'AirPods pinned while the default output',
      airpods,
      'Owner’s AirPods Max',
      true,
      'default|MacBook Pro Speakers',
    ],
    [
      'AirPods pinned while not the default output',
      airpods,
      'Owner’s AirPods Max',
      false,
      'nodevice|notSelectable',
    ],
    ['AirPods list, BlackHole pinned', airpods, 'BlackHole 16ch', false, 'device|BlackHole 16ch'],
    [
      'AirPods list, speakers pinned',
      airpods,
      'MacBook Pro Speakers',
      true,
      'device|MacBook Pro Speakers',
    ],
    [
      'AirPods list, an input-only device pinned',
      airpods,
      'Owner’s iPhone Microphone',
      false,
      'nodevice|missing',
    ],
    ['AirPods list, a bogus pin', airpods, 'usyn bogus', false, 'nodevice|missing'],
    [
      'Mac mini, default mode: the HDMI output donates',
      macMini,
      null,
      false,
      'default|DELL U2720Q',
    ],
    [
      'BlackHole only: the unique BlackHole donates',
      blackHoleOnly,
      null,
      false,
      'default|BlackHole 16ch',
    ],
    [
      'a virtual output-only device never donates',
      virtualOnly,
      null,
      false,
      'default|BlackHole 16ch',
    ],
    ['wired names donate first', wired, null, false, 'default|External Headphones'],
    ['nothing at all: degraded', nothing, null, false, 'degraded|'],
    ['nothing at all, a pin: missing', nothing, 'X', false, 'nodevice|missing'],
    ['a hostile name is compared raw', hostile, HOSTILE, false, `device|${HOSTILE}`],
  ]

  it('picks as #65 designed for every list', async () => {
    const posts: string[] = []
    const session = await boot(device, posts)
    for (const [label, list, want, isDefault, expected] of cases) {
      const wantCode = want === null ? 'nil' : `"${escapeScString(want)}"`
      const answer = await evalString(
        session,
        `~usynPickDevices.value(${wantCode}, ${isDefault}, ${scList(list.devices)}, ${scList(list.ins)}, ${scList(list.outs)}).collect(_.asString).join("|")`,
      )
      if (expected === 'degraded|') expect(answer, label).toMatch(/^degraded\|.+/)
      else expect(answer, label).toBe(expected)
    }
  })
})

describe('ScSession on a pinned output device (#65)', () => {
  it('opens that one device both ways: the output it was given, and no other device (no mic) for input', async () => {
    const posts: string[] = []
    const session = await boot(device, posts)
    expect(session.state).toBe('ready')
    const log = posts.join('\n')
    expect(deviceSection(posts, 'Output')[0]?.trim(), log).toBe(`"${device}" Output Device`)
    expect(deviceSection(posts, 'Input')[0]?.trim(), log).toBe(`"${device}" Input Device`)
    expect(log.match(/" Input Device$/gm), log).toHaveLength(1)
  })

  it('opens no input stream at all on an output-only device', async (context) => {
    context.skip(REAL_OUTPUT_ONLY)
    if (outputOnly === undefined) context.skip('no output-only device on this machine')
    const name = outputOnly as string
    const posts: string[] = []
    await boot(name, posts)
    const log = posts.join('\n')
    expect(deviceSection(posts, 'Output')[0]?.trim(), log).toBe(`"${name}" Output Device`)
    const input = deviceSection(posts, 'Input').map((line) => line.trim())
    expect(input[0], log).toBe(`"${name}" Input Device`)
    expect(input, log).toContain('Streams: 0')
  })

  it('rejects a name no output device matches with ScDeviceError missing, booting nothing and leaving no process behind', async () => {
    const bogus = `${MISSING_DEVICE_PREFIX} ${process.pid}`
    const posts: string[] = []
    const err = await boot(bogus, posts).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).device).toBe(bogus)
    expect((err as ScDeviceError).reason).toBe('missing')
    expect(posts.join('\n')).not.toMatch(/Booting server/)
    expect(await processesUsing(root)).toEqual([])
  })
})
