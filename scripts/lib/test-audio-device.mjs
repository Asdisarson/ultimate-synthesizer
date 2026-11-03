/**
 * Every smoke that boots SuperCollider runs it on BlackHole 16ch, pinned (#65,
 * 65.7 tightened 10-26). This is the smokes' half; the integration suite's is
 * tests/setup/test-audio-device.ts (same device name, checked by a unit test).
 *
 * - requireTestAudioDevice / requireTestAudioDeviceInstalled: fail fast, before
 *   anything boots, when BlackHole 16ch is not installed. No fallback.
 * - seedTestAudioOutput: a hermetic app instance's settings.json pins
 *   `audioOutput: "BlackHole 16ch"` (app-instance.mjs, every launch). It
 *   refuses the user's real support dir and any dir that is not hermetic
 *   (requireHermeticSupportDir), and never overwrites a settings.json it can't
 *   read as a JSON object.
 * - checkRunOnTestDevice: the device guard. Run after each SC boot, while
 *   scsynth is up: every scsynth whose `-P` (its audio dir) lies under the
 *   run's hermetic dir must have been started with `-H BlackHole 16ch` and
 *   nothing after it — the one-device pin. Default mode (`-H "<donor>" ""`)
 *   fails even with BlackHole as the donor: its output is macOS's default.
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** The one output device tests and smokes boot SC on (`brew install blackhole-16ch`). */
export const TEST_AUDIO_DEVICE_NAME = 'BlackHole 16ch'

/** Read by the headless MCP server (packages/mcp/src/headless.ts) and ScSession: test runs only. */
export const TEST_AUDIO_DEVICE_ENV = 'USYN_TEST_AUDIO_DEVICE'

/** Throws, naming what is there, unless `outputs` (listAudioOutputs()) holds BlackHole 16ch. */
export function requireTestAudioDevice(outputs) {
  if (outputs.some((output) => output.name === TEST_AUDIO_DEVICE_NAME)) return
  const names = outputs
    .map((output) => (output.transport ? `${output.name} (${output.transport})` : output.name))
    .join(', ')
  throw new Error(
    `${TEST_AUDIO_DEVICE_NAME} is not installed, and every smoke that boots SuperCollider runs ` +
      `on it (#65): brew install blackhole-16ch. Outputs found: ${names || '(none)'}`,
  )
}

/** requireTestAudioDevice on this machine's outputs (the built @usyn/sc-core's listAudioOutputs). */
export async function requireTestAudioDeviceInstalled() {
  const { listAudioOutputs } = await import('@usyn/sc-core')
  requireTestAudioDevice(await listAudioOutputs())
}

/** `settings` (settings.json's parsed content, or anything unreadable) with the output pinned to BlackHole. */
export function withTestAudioOutput(settings) {
  const base = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}
  return { ...base, version: 1, audioOutput: TEST_AUDIO_DEVICE_NAME }
}

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/**
 * The user's real support dir, as the app resolves it with no
 * USYN_APP_SUPPORT_DIR (sc-core `defaultAppSupportDir`; a unit test keeps the
 * two equal). `home` is a seam for tests.
 */
export function realAppSupportDir(home = homedir()) {
  return join(home, 'Library', 'Application Support', 'ultimate-synthesizer')
}

/** `path` with symlinks resolved, as far as it exists; the rest appended as given. */
async function realpathAsFar(path) {
  const absolute = resolve(path)
  const real = await realpath(absolute).catch(() => null)
  if (real !== null) return real
  const parent = dirname(absolute)
  if (parent === absolute) return absolute
  return join(await realpathAsFar(parent), basename(absolute))
}

/** Whether `child` is `parent` or under it; case-insensitive, as APFS is by default. */
function within(child, parent) {
  const c = child.toLowerCase()
  const p = parent.toLowerCase().replace(/\/+$/, '')
  return c === p || c.startsWith(`${p}${sep}`)
}

/**
 * Throws unless `supportDir` is a hermetic dir a test may write: never the
 * user's real support dir (or a dir holding it, or one inside it), and only
 * under the OS temp dir or this checkout's `.run/` (app-instance.mjs's
 * default, the run-app skill's dirs). `home` and `roots` are seams for tests.
 */
export async function requireHermeticSupportDir(
  supportDir,
  { home = homedir(), roots = [tmpdir(), join(repoRoot, '.run')] } = {},
) {
  const dir = await realpathAsFar(supportDir)
  const real = await realpathAsFar(realAppSupportDir(home))
  if (within(dir, real) || within(real, dir)) {
    throw new Error(
      `refusing ${supportDir}: it is (or holds) the user's real support dir ${real}, and a test must never write there`,
    )
  }
  const allowed = await Promise.all(roots.map(realpathAsFar))
  if (!allowed.some((root) => within(dir, root))) {
    throw new Error(
      `refusing ${supportDir}: not a hermetic dir (it must be under ${allowed.join(' or ')})`,
    )
  }
}

/**
 * Pins `<supportDir>/settings.json`'s audioOutput to BlackHole 16ch, keeping
 * every other setting. Only in a hermetic dir (requireHermeticSupportDir). A
 * missing file is created; one that can't be read, or isn't a JSON object, is
 * left as it is and the call throws, naming it. `guard` passes to the check.
 */
export async function seedTestAudioOutput(supportDir, guard = {}) {
  await requireHermeticSupportDir(supportDir, guard)
  const file = join(supportDir, 'settings.json')
  let current = null
  let text = null
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new Error(`can't read ${file} (${err?.code ?? err}); not overwriting it`)
    }
  }
  if (text !== null) {
    try {
      current = JSON.parse(text)
    } catch (err) {
      throw new Error(
        `${file} is not valid JSON (${err.message}); not overwriting it — fix or delete it`,
      )
    }
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      throw new Error(`${file} is not a JSON object; not overwriting it — fix or delete it`)
    }
  }
  await mkdir(supportDir, { recursive: true })
  await writeFile(file, `${JSON.stringify(withTestAudioOutput(current), null, 2)}\n`, 'utf8')
}

/** argv[0] is scsynth (sclang starts it with `-u` or `-t` first), never a path in an argument. */
const SCSYNTH_COMMAND = /^(?:.*\/)?scsynth -[ut] /

/**
 * What `-H` holds in a scsynth command line (`ps -o command=`, argv joined by
 * single spaces), and whether that is BlackHole 16ch alone: exactly
 * ` -H BlackHole 16ch ` followed by the next option. Default mode's empty
 * output argument shows as a second space and fails.
 */
export function checkScsynthCommand(command) {
  const at = command.indexOf(' -H ')
  if (at === -1) return { ok: false, h: null }
  const rest = command.slice(at + 4)
  const next = rest.search(/ {1,2}-[A-Za-z] /)
  const name = next === -1 ? rest : rest.slice(0, next)
  // Two spaces before the next option: an empty second argument (default mode's output).
  const h = next !== -1 && rest.startsWith('  ', next) ? `${name} ""` : name
  const ok = rest.startsWith(`${TEST_AUDIO_DEVICE_NAME} -`) && h === TEST_AUDIO_DEVICE_NAME
  return { ok, h }
}

/**
 * The scsynth processes in `psOutput` (`ps -axww -o pid=,command=`) whose `-P`
 * path lies under one of `dirs` (a run's hermetic dir in each spelling: as
 * given, and its realpath).
 */
export function scsynthLinesForDir(psOutput, dirs) {
  const prefixes = dirs.map((dir) => ` -P ${dir.replace(/\/+$/, '')}/`)
  return psOutput
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ pid: Number(match[1]), command: match[2] }))
    .filter(({ command }) => SCSYNTH_COMMAND.test(command))
    .filter(({ command }) => prefixes.some((prefix) => command.includes(prefix)))
}

/** The guard's failure for the scsynth processes found, or null: at least `min`, each on BlackHole alone. */
export function describeRunDevices(found, { min = 1 } = {}) {
  if (found.length < min) {
    return `no scsynth found under the run's dir (expected at least ${min}): the device guard checked nothing`
  }
  const bad = found
    .map((entry) => ({ ...entry, check: checkScsynthCommand(entry.command) }))
    .filter((entry) => !entry.check.ok)
  if (bad.length === 0) return null
  return bad
    .map(({ pid, check }) =>
      check.h === null
        ? `scsynth pid ${pid} has no -H (the default devices, the mic included)`
        : `scsynth pid ${pid} runs on -H ${JSON.stringify(check.h)}, not ${TEST_AUDIO_DEVICE_NAME} alone`,
    )
    .join('; ')
}

/** Every scsynth now running under `dir` (as given and its realpath). */
export async function scsynthUnder(dir) {
  const dirs = [dir]
  const real = await realpath(dir).catch(() => null)
  if (real && real !== dir) dirs.push(real)
  const { stdout } = await run('ps', ['-axww', '-o', 'pid=,command='], {
    maxBuffer: 16 * 1024 * 1024,
  })
  return scsynthLinesForDir(stdout, dirs)
}

/**
 * The device guard: `ok` when at least `min` scsynth run under `dir` and each is
 * pinned to BlackHole 16ch; `detail` says what was found or why not. Call it while SC is up (after a boot).
 */
export async function checkRunOnTestDevice(dir, { min = 1 } = {}) {
  const found = await scsynthUnder(dir)
  const failure = describeRunDevices(found, { min })
  return {
    ok: failure === null,
    detail:
      failure ??
      found.map((entry) => `scsynth pid ${entry.pid} on -H ${TEST_AUDIO_DEVICE_NAME}`).join('; '),
  }
}
