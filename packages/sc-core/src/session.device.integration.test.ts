import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { listAudioOutputs, ScDeviceError } from './audio/devices.js'
import { ScSession } from './session.js'

/**
 * Real SuperCollider on one explicit output device (#65): scsynth opens that
 * device for output and nothing for input — no mic, so a Bluetooth headset
 * stays out of call mode — and a name no output device matches boots nothing.
 * Gated behind SC_INTEGRATION=1. The device: BlackHole 16ch when installed,
 * else the built-in output. Never a Bluetooth one.
 */

const execFileAsync = promisify(execFile)

let device: string
/** An output-only device (no input channels at all), when there is one: the built-in speakers. */
let outputOnly: string | undefined
let root: string
let sessions: ScSession[]

beforeAll(async () => {
  const outputs = await listAudioOutputs()
  const chosen =
    outputs.find((output) => output.name === 'BlackHole 16ch') ??
    outputs.find((output) => output.transport === 'builtin')
  if (!chosen) {
    throw new Error(
      `no BlackHole 16ch or built-in output to test on: ${outputs.map((o) => o.name).join(', ')}`,
    )
  }
  device = chosen.name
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

/** Boot on `outputDevice` in this test's own dirs, collecting every post line from the start. */
async function boot(outputDevice: string, posts: string[]): Promise<ScSession> {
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

describe('ScSession on an explicit output device (#65)', () => {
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
    if (outputOnly === undefined) context.skip()
    const name = outputOnly as string
    const posts: string[] = []
    await boot(name, posts)
    const log = posts.join('\n')
    expect(deviceSection(posts, 'Output')[0]?.trim(), log).toBe(`"${name}" Output Device`)
    const input = deviceSection(posts, 'Input').map((line) => line.trim())
    expect(input[0], log).toBe(`"${name}" Input Device`)
    expect(input, log).toContain('Streams: 0')
  })

  it('rejects a name no output device matches with ScDeviceError, booting nothing and leaving no process behind', async () => {
    const bogus = `usyn bogus device ${process.pid}`
    const posts: string[] = []
    const err = await boot(bogus, posts).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScDeviceError)
    expect((err as ScDeviceError).device).toBe(bogus)
    expect(posts.join('\n')).not.toMatch(/Booting server/)
    expect(await processesUsing(root)).toEqual([])
  })
})
