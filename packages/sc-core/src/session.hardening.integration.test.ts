import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { escapeScString } from './lang/eval-protocol.js'
import { isDecodedBundle } from './osc/types.js'
import { OscUdpPort } from './osc/udp.js'
import { isPidAlive, ScSession } from './session.js'

/**
 * Real SuperCollider: what another local user can no longer do through
 * scsynth's open command port (#37). scsynth's file commands are confined to
 * the session's audio dir, and sclang neither runs the user's startup files
 * nor compiles the Extensions dirs, whether HOME or XDG_CONFIG_HOME and
 * XDG_DATA_HOME point at them. Gated behind SC_INTEGRATION=1.
 *
 * The root has a space in it, like `~/Library/Application Support`: sclang
 * builds scsynth's command line as a shell string.
 */

let root: string
let runDir: string
let audioDir: string
let markers: string
let session: ScSession
/** Whoever sends scsynth commands without any credentials: here, a fresh local socket. */
let stranger: OscUdpPort
const replies: { address: string; args: unknown[] }[] = []

/** What a planted sclang file does when it runs: leave a marker file behind. */
function markerCode(name: string): string {
  return `File.use("${escapeScString(join(markers, name))}", "w", { |f| f.write("${name}") });`
}

/**
 * Plant the files sclang loads at boot the way another user would leave them
 * after writing files as you through scsynth: the startup file in `configDir`,
 * and in `dataDir` the class archive sclang reads at startup and a class in the
 * Extensions dir. Each leaves a marker named `<prefix><file>` when it runs.
 */
async function plantScDirs(configDir: string, dataDir: string, prefix: string): Promise<void> {
  await mkdir(configDir, { recursive: true })
  await mkdir(join(dataDir, 'Extensions'), { recursive: true })
  await writeFile(join(configDir, 'startup.scd'), markerCode(`${prefix}startup.scd`), 'utf8')
  await writeFile(
    join(dataDir, 'archive.sctxar'),
    `${markerCode(`${prefix}archive.sctxar`)} nil`,
    'utf8',
  )
  const className = prefix === '' ? 'UsynPlantedClass' : 'UsynXdgPlantedClass'
  await writeFile(
    join(dataDir, 'Extensions', `${className}.sc`),
    `${className} {\n\t*initClass {\n\t\t${markerCode(`${prefix}extension-class`)}\n\t}\n}\n`,
    'utf8',
  )
}

/** Set `values` in process.env; the function returned puts every one back as it was. */
function setEnv(values: Readonly<Record<string, string>>): () => void {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, values)
  return () => {
    for (const [name, value] of saved) {
      // Assigning undefined would store the string "undefined".
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'usyn hardening '))
  runDir = join(root, 'run')
  audioDir = join(root, 'audio')
  markers = join(root, 'markers')
  await mkdir(markers)
  // A dir whose name starts with the audio dir's: scsynth's -P check is a plain prefix match.
  await mkdir(join(root, 'audio-sibling'))
  // Two ways the user's environment points SuperCollider at its files, each
  // planted with its own markers. With HOME pointing at `home`, an unhardened
  // sclang runs all three of its files at boot. XDG_CONFIG_HOME and
  // XDG_DATA_HOME, when set, win over HOME (SC_Filesystem_macos.cpp): the
  // startup file is then `$XDG_CONFIG_HOME/SuperCollider/startup.scd`, the
  // archive and the Extensions dir are under `$XDG_DATA_HOME/SuperCollider`.
  const home = join(root, 'home')
  const homeScDir = join(home, 'Library', 'Application Support', 'SuperCollider')
  await plantScDirs(homeScDir, homeScDir, '')
  const xdgConfig = join(root, 'xdg-config')
  const xdgData = join(root, 'xdg-data')
  await plantScDirs(join(xdgConfig, 'SuperCollider'), join(xdgData, 'SuperCollider'), 'xdg-')
  const restoreEnv = setEnv({ HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData })
  try {
    session = await ScSession.create({ runDir, audioDir })
  } finally {
    restoreEnv()
  }
  stranger = new OscUdpPort()
  await stranger.open()
  stranger.on('message', (packet) => {
    if (!isDecodedBundle(packet)) {
      replies.push({ address: packet.address, args: packet.args.map((arg) => arg.value) })
    }
  })
})

afterAll(async () => {
  await stranger?.close()
  await session?.dispose()
  await rm(root, { recursive: true, force: true })
})

/** Send scsynth a command from the stranger socket: true on its /done, false on its /fail. */
async function command(address: string, args: (string | number)[]): Promise<boolean> {
  const seen = replies.length
  stranger.send({ address, args }, { port: session.scsynthPort, host: '127.0.0.1' })
  for (let waited = 0; waited < 3000; waited += 20) {
    const reply = replies
      .slice(seen)
      .find((r) => (r.address === '/done' || r.address === '/fail') && r.args[0] === address)
    if (reply) return reply.address === '/done'
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`no /done or /fail for ${address}`)
}

const BUFNUM = 1000
/** "Hi!\n": with header `raw` and samples `int8`, /b_write puts exactly these bytes in a file. */
const PAYLOAD = [72, 105, 33, 10]

/** The attack: fill a buffer with chosen bytes, then /b_write it to `path`. */
function writeBytes(path: string): Promise<boolean> {
  return command('/b_write', [BUFNUM, path, 'raw', 'int8', -1, 0, 0])
}

describe('ScSession hardened against other local users (real SuperCollider)', () => {
  it('boots to ready and installs every engine SynthDef', () => {
    expect(session.state).toBe('ready')
    expect(session.synthDefFailures).toEqual([])
  })

  it('scsynth writes the chosen bytes inside the audio dir (the control for the refusals below)', async () => {
    expect(await command('/b_alloc', [BUFNUM, PAYLOAD.length, 1])).toBe(true)
    stranger.send(
      {
        address: '/b_setn',
        args: [
          BUFNUM,
          0,
          PAYLOAD.length,
          ...PAYLOAD.map((b) => ({ type: 'f' as const, value: b / 128 })),
        ],
      },
      { port: session.scsynthPort, host: '127.0.0.1' },
    )
    const inside = join(audioDir, 'recordings', 'stranger.raw')
    expect(await writeBytes(inside)).toBe(true)
    expect([...(await readFile(inside))]).toEqual(PAYLOAD)
  })

  it.each([
    ['the run dir (eval scratch file, bootstrap, pids)', () => join(runDir, 'eval-planted.scd')],
    ['the support dir root', () => join(root, 'planted.scd')],
    [
      'a sibling dir that shares the audio dir’s name as a prefix',
      () => join(root, 'audio-sibling', 'planted.scd'),
    ],
    ['a path that climbs out of the audio dir with ..', () => `${audioDir}/../run/climbed.scd`],
  ])('scsynth refuses a /b_write into %s', async (_where, target) => {
    const path = target()
    expect(await writeBytes(path)).toBe(false)
    // existsSync resolves `..` the way the kernel would have.
    expect(existsSync(path)).toBe(false)
  })

  it('scsynth refuses to read a sound file outside the audio dir, even SuperCollider’s own sample', async () => {
    // So the sampler copies every sample, the bundled default included, into the audio dir first.
    const bundled = join(session.resourceDir as string, 'sounds', 'a11wlk01.wav')
    expect(existsSync(bundled)).toBe(true)
    expect(await command('/b_allocReadChannel', [BUFNUM + 1, bundled, 0, -1, 0])).toBe(false)
  })

  it('recording still lands a WAV in <audioDir>/recordings', async () => {
    const tone = session.playTestTone(440, 0.1)
    try {
      const { path, analysis } = await session.record({ seconds: 0.5, name: 'hardened' })
      expect(path).toBe(join(audioDir, 'recordings', 'hardened.wav'))
      expect(existsSync(path)).toBe(true)
      expect(analysis.silent).toBe(false)
    } finally {
      tone.release()
    }
  })

  it.each([
    ['HOME', ''],
    ['XDG_CONFIG_HOME and XDG_DATA_HOME', 'xdg-'],
  ])(
    'sclang ran neither the user’s startup file nor the archive it reads at startup, under %s',
    (_where, prefix) => {
      const ran = ['startup.scd', 'archive.sctxar']
        .map((file) => `${prefix}${file}`)
        .filter((marker) => existsSync(join(markers, marker)))
      expect(ran).toEqual([])
    },
  )

  it('sclang compiled no class from an Extensions dir: every class is from the core class library', async () => {
    const ran = ['extension-class', 'xdg-extension-class'].filter((marker) =>
      existsSync(join(markers, marker)),
    )
    expect(ran).toEqual([])
    expect((await session.eval('\\UsynPlantedClass.asClass.isNil')).result).toBe('true')
    expect((await session.eval('\\UsynXdgPlantedClass.asClass.isNil')).result).toBe('true')
    const foreign = await session.eval(
      'Class.allClasses.reject { |c| c.filenameSymbol.asString.beginsWith(Platform.classLibraryDir) }.size',
    )
    expect(foreign.result).toBe('0')
  })

  it('disposes cleanly leaving no SC processes behind', async () => {
    const pids = JSON.parse(await readFile(join(runDir, 'pids.json'), 'utf8')) as {
      sclang: number | null
      scsynth: number | null
    }
    await session.dispose()
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (pids.sclang) expect(isPidAlive(pids.sclang)).toBe(false)
    if (pids.scsynth) expect(isPidAlive(pids.scsynth)).toBe(false)
  })
})
