import { existsSync, readdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPidAlive, ScSession, type SessionState } from './session.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-session-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** An executable that is not sclang: it posts a little, then dies mid-boot. CI-safe — no SC. */
async function fakeSclang(): Promise<string> {
  const path = join(dir, 'fake-sclang')
  await writeFile(
    path,
    '#!/bin/sh\necho "compiling class library..."\necho "ERROR: not really sclang" >&2\nexit 3\n',
    'utf8',
  )
  await chmod(path, 0o755)
  return path
}

/**
 * A fake sclang that fires a datagram that is not OSC at the session's socket (the
 * port the bootstrap hands NetAddr) from an ephemeral port — any sender reaches the
 * drop log, and the `-u` port is left alone so parallel test files that play sclang
 * on it (session.auth.test.ts) can't collide with it. It never proves its port with
 * /usyn/ready, so dispose() kills it rather than sending /usyn/shutdown; the timer
 * bounds its life if a test dies mid-way. No SC.
 *
 * The executable is a `#!/bin/sh` wrapper that execs node on a separate script: a
 * shebang can't quote, so `#!<node path>` would break on a node path with a space.
 */
async function garbageSendingSclang(): Promise<string> {
  const path = join(dir, 'garbage-sclang')
  const scriptPath = join(dir, 'garbage-sclang.cjs')
  const script = `const { readFileSync } = require('node:fs')
const { createSocket } = require('node:dgram')
const args = process.argv.slice(2)
const nodePort = Number(/NetAddr\\("127\\.0\\.0\\.1", (\\d+)\\)/.exec(readFileSync(args.at(-1), 'utf8'))[1])
const socket = createSocket('udp4')
socket.bind(0, '127.0.0.1', () => socket.send(Buffer.from('not OSC'), nodePort, '127.0.0.1'))
setTimeout(() => process.exit(0), 30_000)
`
  await writeFile(scriptPath, script, 'utf8')
  await writeFile(
    path,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(scriptPath)} "$@"\n`,
    'utf8',
  )
  await chmod(path, 0o755)
  return path
}

/** One single-quoted sh word: spaces and quotes in `value` stay literal. */
function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

describe('isPidAlive', () => {
  // kill(2) reads 0 as "my process group" and -1 as "every process I may
  // signal": `kill -0` succeeds on both, and the SIGKILL dispose() sends next
  // once ended every process the user owned (a fake sclang's pid -1).
  it.each([-1, 0, 1, -process.pid, 1.5, Number.NaN])('never calls %s one live process', (pid) => {
    expect(isPidAlive(pid)).toBe(false)
  })

  it('still sees a live process', () => {
    expect(isPidAlive(process.pid)).toBe(true)
  })
})

describe('ScSession OSC drop log', () => {
  it('posts a dropped-OSC line for a garbage datagram on its socket', async () => {
    const sclangPath = await garbageSendingSclang()
    const posts: string[] = []
    const created = ScSession.create(
      {
        sclangPath,
        runDir: join(dir, 'run'),
        audioDir: join(dir, 'audio'),
        bootTimeoutMs: 5_000,
      },
      (session) => {
        session.on('post', (line) => {
          posts.push(line)
          if (line.startsWith('[usyn] dropped OSC')) void session.dispose()
        })
      },
    )

    // The fake never sends /usyn/ready, so the boot ends either way; the line is the point.
    await expect(created).rejects.toThrow()
    expect(posts).toContainEqual(
      expect.stringMatching(
        /^\[usyn\] dropped OSC packet from 127\.0\.0\.1:\d+ \(7 bytes\): unterminated OSC string$/,
      ),
    )
  }, 15_000)
})

/** A fake sclang that records its pid in `marker` the moment it starts, then idles (bounded). */
async function markerSclang(marker: string): Promise<string> {
  const path = join(dir, 'marker-sclang')
  await writeFile(path, `#!/bin/sh\necho $$ > "${marker}"\nexec sleep 10\n`, 'utf8')
  await chmod(path, 0o755)
  return path
}

describe('ScSession.dispose during boot', () => {
  it('never spawns sclang once dispose() has run, even before the boot reached the spawn', async () => {
    const marker = join(dir, 'spawned.pid')
    const created = ScSession.create(
      {
        sclangPath: await markerSclang(marker),
        runDir: join(dir, 'run'),
        audioDir: join(dir, 'audio'),
        bootTimeoutMs: 2_000,
      },
      // Quit lands while the boot is still preparing (dirs, ports, bootstrap).
      (session) => void session.dispose(),
    )

    try {
      await expect(created).rejects.toThrow(/disposed during boot/)
      expect(existsSync(marker)).toBe(false)
    } finally {
      // Only on failure: never leave the fake behind.
      if (existsSync(marker)) killQuietly(Number(await readFile(marker, 'utf8')))
    }
  })
})

function killQuietly(pid: number): void {
  // A pid file read before its write lands is '' → 0: kill(0) is our process
  // group and kill(-1) every process the user owns, never one stray child.
  if (!Number.isInteger(pid) || pid <= 1) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* already gone */
  }
}

describe('ScSession.create', () => {
  it('attaches listeners before booting, so a failed boot still delivers its output', async () => {
    const posts: string[] = []
    const states: SessionState[] = []
    const created = ScSession.create(
      {
        sclangPath: await fakeSclang(),
        runDir: join(dir, 'run'),
        audioDir: join(dir, 'audio'),
        bootTimeoutMs: 10_000,
      },
      (session) => {
        session.on('post', (line) => posts.push(line))
        session.on('state', (state) => states.push(state))
      },
    )

    await expect(created).rejects.toThrow(/sclang exited \(code 3\) during boot/)
    expect(posts).toEqual(
      expect.arrayContaining(['compiling class library...', 'ERROR: not really sclang']),
    )
    expect(states[0]).toBe('booting')
  })
})

/**
 * What SuperCollider 3.14.1 reads, ahead of HOME or beside it, to find files it
 * loads at boot: XDG_CONFIG_HOME (startup.scd) and XDG_DATA_HOME (archive.sctxar,
 * the user Extensions dir, scsynth's synthdefs dir) win over HOME when set;
 * SC_PLUGIN_PATH and SC_SYNTHDEF_PATH name more dirs of UGen plugins and SynthDefs.
 */
const SC_PATH_VARIABLES = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'SC_PLUGIN_PATH',
  'SC_SYNTHDEF_PATH',
] as const

/**
 * A fake sclang that writes what it was started with to `marker` — its HOME,
 * each of SC_PATH_VARIABLES as `NAME=value` (`NAME=<unset>` when unset, so an
 * empty value shows), then its HOME's listing — and dies mid-boot. No SC.
 */
async function homeReportingSclang(marker: string): Promise<string> {
  const path = join(dir, 'home-sclang')
  const variables = SC_PATH_VARIABLES.map(
    (name) => `printf '%s\\n' "${name}=\${${name}-<unset>}" >> ${shQuote(marker)}\n`,
  ).join('')
  await writeFile(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$HOME" > ${shQuote(marker)}\n${variables}ls -A "$HOME" >> ${shQuote(marker)}\nexit 3\n`,
    'utf8',
  )
  await chmod(path, 0o755)
  return path
}

/** Run `body` with `values` set in process.env, then put every variable back as it was. */
async function withEnv(
  values: Readonly<Record<string, string>>,
  body: () => Promise<void>,
): Promise<void> {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, values)
  try {
    await body()
  } finally {
    for (const [name, value] of saved) {
      // Assigning undefined would store the string "undefined".
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

describe('ScSession hardening (#37)', () => {
  const unsetLines = SC_PATH_VARIABLES.map((name) => `${name}=<unset>\n`).join('')

  it('starts sclang with HOME = a dir of its own under the run dir, emptied on every boot', async () => {
    // HOME decides where sclang looks for the user's startup.scd, archive.sctxar and
    // Extensions — files another user could once write as you through scsynth.
    const runDir = join(dir, 'run')
    const sandbox = join(runDir, 'sclang-home')
    await mkdir(join(sandbox, 'Library'), { recursive: true })
    await writeFile(join(sandbox, 'startup.scd'), '"left from an earlier boot".postln;', 'utf8')
    const marker = join(dir, 'home-seen')
    const created = ScSession.create({
      sclangPath: await homeReportingSclang(marker),
      runDir,
      audioDir: join(dir, 'audio'),
      bootTimeoutMs: 10_000,
    })

    await expect(created).rejects.toThrow(/sclang exited \(code 3\) during boot/)
    expect(await readFile(marker, 'utf8')).toBe(`${sandbox}\n${unsetLines}`)
  })

  it('starts sclang without the variables SuperCollider reads ahead of HOME or beside it', async () => {
    // Set, XDG_CONFIG_HOME and XDG_DATA_HOME would send sclang (and the scsynth it
    // starts) back to the user's own startup.scd, archive.sctxar and Extensions
    // dir past the sandboxed HOME; SC_PLUGIN_PATH and SC_SYNTHDEF_PATH would load
    // more UGen plugins and SynthDefs.
    const runDir = join(dir, 'run')
    const marker = join(dir, 'env-seen')
    const sclangPath = await homeReportingSclang(marker)
    await withEnv(
      Object.fromEntries(SC_PATH_VARIABLES.map((name) => [name, join(dir, 'user', name)])),
      async () => {
        await expect(
          ScSession.create({
            sclangPath,
            runDir,
            audioDir: join(dir, 'audio'),
            bootTimeoutMs: 10_000,
          }),
        ).rejects.toThrow(/sclang exited \(code 3\) during boot/)
      },
    )

    expect(await readFile(marker, 'utf8')).toBe(`${join(runDir, 'sclang-home')}\n${unsetLines}`)
  })

  it('confines scsynth’s file commands to the audio dir and compiles only the class library beside sclang', async () => {
    const base = await realpath(dir)
    const sclangPath = join(base, 'Fake.app', 'Contents', 'MacOS', 'sclang')
    await mkdir(join(sclangPath, '..'), { recursive: true })
    await writeFile(sclangPath, '#!/bin/sh\nexit 3\n', 'utf8')
    await chmod(sclangPath, 0o755)
    const runDir = join(base, 'run')
    const audioDir = join(base, 'audio')

    await expect(
      ScSession.create({ sclangPath, runDir, audioDir, bootTimeoutMs: 10_000 }),
    ).rejects.toThrow(/sclang exited \(code 3\) during boot/)
    const bootstrap = await readFile(join(runDir, 'bootstrap.scd'), 'utf8')
    expect(bootstrap).toContain(`opts.restrictedPath = "${audioDir}/".shellQuote;`)
    expect(bootstrap).toContain(
      `opts.ugenPluginsPath = ["${join(base, 'Fake.app', 'Contents', 'Resources', 'plugins')}"];`,
    )
    const conf = await readFile(join(runDir, 'sclang_conf.yaml'), 'utf8')
    expect(conf).toContain('excludeDefaultPaths: true')
    expect(conf).toContain(
      `includePaths:\n  - "${join(base, 'Fake.app', 'Contents', 'Resources', 'SCClassLibrary')}"\n`,
    )
  })

  it('loads UGen plugins from the ugenPluginsDir it is given instead, when one is', async () => {
    const runDir = join(dir, 'run')
    const ugenPluginsDir = join(dir, 'core plugins')
    let seen: string | undefined
    await expect(
      ScSession.create(
        {
          sclangPath: await fakeSclang(),
          runDir,
          audioDir: join(dir, 'audio'),
          ugenPluginsDir,
          bootTimeoutMs: 10_000,
        },
        (session) => {
          seen = session.ugenPluginsDir
        },
      ),
    ).rejects.toThrow(/sclang exited \(code 3\) during boot/)
    expect(seen).toBe(ugenPluginsDir)
    expect(await readFile(join(runDir, 'bootstrap.scd'), 'utf8')).toContain(
      `opts.ugenPluginsPath = ["${ugenPluginsDir}"];`,
    )
  })

  it('records into <audioDir>/recordings, the one dir scsynth may write', async () => {
    const audioDir = join(dir, 'audio')
    let recordingsDir: string | undefined
    const created = ScSession.create(
      {
        sclangPath: await fakeSclang(),
        runDir: join(dir, 'run'),
        audioDir,
        bootTimeoutMs: 10_000,
      },
      (session) => {
        recordingsDir = session.recordingsDir
      },
    )

    await expect(created).rejects.toThrow(/sclang exited/)
    expect(recordingsDir).toBe(join(audioDir, 'recordings'))
    expect(existsSync(join(audioDir, 'recordings'))).toBe(true)
  })

  it('refuses the removed recordingsDir option by name, before it writes or spawns anything', async () => {
    // A caller still passing recordingsDir (and no audioDir) would otherwise boot
    // with the default audio dir — the real support dir under HOME — and record
    // there. HOME is a scratch dir here, so a regression can't touch the real one.
    const home = join(dir, 'home')
    await mkdir(home)
    const marker = join(dir, 'spawned.pid')
    const runDir = join(dir, 'run')
    const sclangPath = await markerSclang(marker)
    let attached = false

    try {
      await withEnv({ HOME: home }, async () => {
        await expect(
          ScSession.create(
            {
              sclangPath,
              runDir,
              recordingsDir: join(dir, 'recordings'),
              bootTimeoutMs: 2_000,
            } as never,
            () => {
              attached = true
            },
          ),
        ).rejects.toThrow(/recordingsDir.*audioDir/)
      })

      expect(existsSync(marker)).toBe(false)
      expect(attached).toBe(false)
      expect(existsSync(runDir)).toBe(false)
      expect(existsSync(join(dir, 'recordings'))).toBe(false)
      expect(readdirSync(home)).toEqual([])
    } finally {
      // Only on failure: never leave the fake behind.
      if (existsSync(marker)) killQuietly(Number(await readFile(marker, 'utf8')))
    }
  })
})
