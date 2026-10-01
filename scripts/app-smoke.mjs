#!/usr/bin/env node
/**
 * App smoke: launches the BUILT Electron app as hermetic instances — each with
 * its own support dir, userData (so its own single-instance lock), lockfile and
 * debug port — so they run beside the user's own app, and drives them over CDP.
 * Three launches, one after another, each quit with SIGTERM (a graceful quit):
 *
 *   drive          USYN_NO_AUTOBOOT=1. The instrument shell renders (7 engines in
 *                  the rail, knobs, the keyboard strip), the renderer logged no
 *                  errors, a screenshot lands in .run/screens/, every driver
 *                  command works against real Chromium, and at 1280×800 every
 *                  engine panel fits without scrolling. Then a setting changed
 *                  immediately before the quit must be on disk afterwards: with
 *                  no SC to dispose, the app exits well inside the settings
 *                  writer's 250 ms debounce, so only will-quit's flush saves it.
 *   auto-boot      No USYN_NO_AUTOBOOT. SC boots on launch with no click and the
 *                  header's session pill reaches data-state "ready", reading
 *                  "Ready"; window.open is denied and navigation away is
 *                  cancelled; after the quit, the sclang and scsynth that
 *                  pids.json named are gone.
 *   quit-mid-boot  The quit lands once sclang and scsynth exist but before ready.
 *                  The boot is aborted, not waited for: pids.json (written at
 *                  ready) never appears, and no sclang/scsynth survives.
 *
 * The SC launches boot real SuperCollider (no sound is played). SC processes
 * are found by pid — from pids.json, or from the app's process tree while
 * booting — and polled until gone, never given a guessed number of seconds.
 *
 * Beside the user's instance: when the user's app is running (a live pid in
 * its control lockfile), the smoke checks that instance is still alive and its
 * lockfile untouched afterwards. With no live user instance that clause is
 * reported NOT EXERCISED — never "ok" — and --require-user-instance turns it
 * into a failure.
 *
 * An overall deadline (USYN_SMOKE_DEADLINE_MS, default 240 s) bounds the run:
 * if anything hangs, the smoke reports where, tears every instance (and its
 * SC) down and exits 1.
 *
 * Run: npm run build && npm run smoke:app [-- --require-user-instance]
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, watch } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { APP_TITLE, connectApp } from './app-driver.mjs'
import { besideUserInstance, snapshotInstance } from './user-instance.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const appDir = join(repoRoot, 'packages/app')
const screenshotPath = join(repoRoot, '.run/screens/app-smoke.png')
const readyScreenshotPath = join(repoRoot, '.run/screens/app-smoke-ready.png')
const LAUNCH_DEADLINE_MS = 30_000
const QUIT_DEADLINE_MS = 10_000
const CALL_TIMEOUT_MS = 10_000
/** Failure bound for a real SC boot (cold class-library compile included). */
const BOOT_DEADLINE_MS = 60_000
/** Failure bound for a quit's SC processes to disappear; they are polled, not waited out. */
const SC_GONE_DEADLINE_MS = 10_000
const PID_POLL_MS = 25
/**
 * How long a cancelled navigation gets to (not) take the page away. Proving an
 * absence needs a window; the cancel itself happens at navigation start.
 */
const NAVIGATION_SETTLE_MS = 1_000
/** Not the default octave (4), so the file can only hold it if the change was saved. */
const FLUSH_OCTAVE = 6
const QUIT_MID_BOOT_LINE = '[usyn] quit while SC was booting; aborting the boot'
/** The header's session pill label at data-state "ready" (Header.tsx SESSION_LABELS). */
const READY_LABEL = 'Ready'
const USAGE = 'usage: node scripts/app-smoke.mjs [--require-user-instance]'

const args = process.argv.slice(2)
if (args.some((arg) => arg !== '--require-user-instance')) {
  console.error(USAGE)
  process.exit(2)
}
const requireUserInstance = args.includes('--require-user-instance')
const runDeadlineMs = Number(process.env.USYN_SMOKE_DEADLINE_MS || 240_000)
if (!Number.isInteger(runDeadlineMs) || runDeadlineMs <= 0) {
  console.error(
    `USYN_SMOKE_DEADLINE_MS must be a positive integer of ms, got '${process.env.USYN_SMOKE_DEADLINE_MS}'`,
  )
  process.exit(2)
}

let failures = 0
let notExercised = 0

function check(label, condition, detail) {
  const mark = condition ? 'ok ' : 'FAIL'
  console.log(`[app-smoke] ${mark} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures += 1
}

function skipped(label, detail) {
  console.log(`[app-smoke] NOT EXERCISED ${label} — ${detail}`)
  notExercised += 1
}

const run = promisify(execFile)

/** pgrep (default -fl: full command lines): matching "pid command" lines, [] when none. */
async function pgrep(pattern, flags = ['-fl']) {
  try {
    const { stdout } = await run('pgrep', [...flags, pattern])
    return stdout.trim().split('\n').filter(Boolean)
  } catch {
    return [] // exit 1 = no match
  }
}

/** Pids of `name` processes whose parent is `parentPid`. */
async function childPids(parentPid, name) {
  return (await pgrep(name, ['-P', String(parentPid), '-x'])).map(Number)
}

/**
 * Add the instance's SC processes — sclang (the app's child) and scsynth
 * (sclang's) — to the pids its teardown must see gone. Found while the app
 * lives: once sclang dies, scsynth is reparented and only its pid finds it.
 */
async function recordScTree(instance) {
  const appPid = instance.child?.pid
  if (appPid === undefined) return
  for (const sclang of await childPids(appPid, 'sclang')) {
    instance.scPids.add(sclang)
    for (const scsynth of await childPids(sclang, 'scsynth')) instance.scPids.add(scsynth)
  }
}

/** pid alive? EPERM means it exists but belongs to someone else — still alive. */
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Poll until every pid is gone, failing at `deadlineMs`. Survivors are
 * SIGKILLed so the smoke never leaves SC behind — and returned, so it fails.
 */
async function waitGone(pids, deadlineMs = SC_GONE_DEADLINE_MS) {
  const deadline = Date.now() + deadlineMs
  let alive = pids.filter(pidAlive)
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(PID_POLL_MS)
    alive = alive.filter(pidAlive)
  }
  for (const pid of alive) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* gone at the last moment */
    }
  }
  return alive
}

/** Resolves with the DevTools port Electron reports on stderr (launched with port 0). */
function devToolsPort(child, log) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no DevTools line within ${LAUNCH_DEADLINE_MS} ms`)),
      LAUNCH_DEADLINE_MS,
    )
    child.stderr.on('data', () => {
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(log.text)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`app exited during launch (code ${code}, signal ${signal})`))
    })
  })
}

function waitForExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

/** Poll a page expression until it is truthy; its value, or null at the deadline. */
async function waitFor(app, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await app.eval(expression)
    if (value) return value
    if (Date.now() >= deadline) return null
    await sleep(100)
  }
}

/** Has `name` appeared in `dir` since now? Watched (fs events), and checked on every ask. */
function watchForFile(dir, name) {
  let seen = existsSync(join(dir, name))
  const watcher = watch(dir, (_event, filename) => {
    if (filename === name) seen = true
  })
  return {
    seen: () => seen || existsSync(join(dir, name)),
    close: () => watcher.close(),
  }
}

if (!existsSync(join(appDir, 'out/main/index.js'))) {
  console.error('[app-smoke] no app build — run `npm run build` first')
  process.exit(1)
}

// The user's own instance (if any) must come through untouched.
const userLockfile = join(defaultAppSupportDir(), 'run', 'control.json')
const userBefore = await snapshotInstance(userLockfile)
console.log(
  userBefore.alive
    ? `[app-smoke] beside live user instance pid ${userBefore.pid} (${userLockfile})`
    : `[app-smoke] no live user instance (${userBefore.raw === null ? 'no lockfile' : `stale lockfile, pid ${userBefore.pid} dead`}) — "beside a user instance" will be NOT EXERCISED`,
)

const electronPath = createRequire(join(appDir, 'package.json'))('electron')
/** Launched and not yet torn down — what the deadline (or a signal) must kill. */
const instances = new Set()
let phase = 'start'
let finishing = null

const killAllOnSignal = () => {
  for (const instance of instances) instance.child?.kill('SIGKILL')
}
process.once('SIGINT', killAllOnSignal)
process.once('SIGTERM', killAllOnSignal)

// Every driver call is bounded, but a hang anywhere else must not stall CI:
// past the deadline, report where it stuck, tear down and exit 1.
const runDeadline = setTimeout(() => {
  check(`smoke finished within its ${runDeadlineMs} ms deadline`, false, `stuck in: ${phase}`)
  void finish()
}, runDeadlineMs)

/** A drive result — dropped once the deadline fired: the teardown is what breaks a late call. */
function driveCheck(label, condition, detail) {
  if (!finishing) check(label, condition, detail)
}

/**
 * Launch a hermetic instance into `instance` (filled as it goes, so a launch
 * that dies half-way is still torn down) and connect the driver to its page.
 */
async function launch(instance, { autoBoot }) {
  instance.supportDir = await mkdtemp(join(tmpdir(), `usyn-app-smoke-${instance.label}-`))
  const env = { ...process.env, USYN_APP_SUPPORT_DIR: instance.supportDir }
  if (autoBoot) delete env.USYN_NO_AUTOBOOT
  else env.USYN_NO_AUTOBOOT = '1'
  delete env.ELECTRON_RENDERER_URL // always the built renderer
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electronPath, [appDir, '--remote-debugging-port=0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  instance.child = child
  child.stdout.on('data', (chunk) => {
    instance.log.text += chunk
  })
  child.stderr.on('data', (chunk) => {
    instance.log.text += chunk
  })
  // Electron opens its debug port before main runs, so an instance that loses the
  // single-instance lock still announces a port — then quits. Fail fast on that.
  const exitedEarly = new Promise((_, reject) => {
    child.once('exit', (code, signal) =>
      reject(
        new Error(
          `app exited before its page appeared (code ${code}, signal ${signal}) — another instance holding its single-instance lock?`,
        ),
      ),
    )
  })
  exitedEarly.catch(() => {}) // only ever observed through the race below
  instance.port = await devToolsPort(child, instance.log)
  console.log(
    `[app-smoke] ${instance.label}: app pid ${child.pid}, debug port ${instance.port}, support dir ${instance.supportDir}`,
  )
  instance.app = await Promise.race([
    connectApp({ port: instance.port, callTimeoutMs: CALL_TIMEOUT_MS }),
    exitedEarly,
  ])
  const waited = await instance.app.waitText(APP_TITLE).catch(() => null)
  driveCheck(
    `${instance.label}: page shows "${APP_TITLE}"`,
    waited !== null,
    waited !== null ? `${waited} ms` : '',
  )
}

/** SIGTERM — a graceful quit: will-quit flushes settings, disposes SC, removes the lockfile. */
async function quit(instance) {
  instance.app?.close()
  instance.child.kill('SIGTERM')
  let exit = await waitForExit(instance.child, QUIT_DEADLINE_MS)
  if (!exit) {
    instance.child.kill('SIGKILL')
    exit = await waitForExit(instance.child, QUIT_DEADLINE_MS)
  }
  return exit
}

/** What every launch ends with, once its app has exited: nothing of it is left. */
async function checkTornDown(instance, exit) {
  const { label } = instance
  check(`${label}: app quit cleanly on SIGTERM`, exit?.code === 0, JSON.stringify(exit))
  if (instance.port !== undefined) {
    const portOpen = await fetch(`http://127.0.0.1:${instance.port}/json/version`, {
      signal: AbortSignal.timeout(2_000),
    }).then(
      () => true,
      () => false,
    )
    check(`${label}: debug port closed`, !portOpen, `port ${instance.port}`)
  }
  check(
    `${label}: quit removed the hermetic lockfile`,
    !existsSync(join(instance.supportDir, 'run/control.json')),
  )
  if (instance.scPids.size > 0) {
    const pids = [...instance.scPids]
    const survivors = await waitGone(pids)
    check(
      `${label}: its sclang and scsynth are gone after the quit`,
      survivors.length === 0,
      survivors.length === 0 ? `pids ${pids.join(', ')}` : `still alive: ${survivors.join(', ')}`,
    )
  }
  const leftovers = await pgrep(instance.supportDir)
  check(
    `${label}: no process left from the hermetic instance`,
    leftovers.length === 0,
    leftovers.join('; '),
  )
  instances.delete(instance)
  await rm(instance.supportDir, { recursive: true, force: true })
}

/** Launch, drive (`body` may quit the app itself), tear down — failures reported, never thrown. */
async function scenario(label, opts, body) {
  const instance = { label, log: { text: '' }, scPids: new Set(), exit: undefined }
  instances.add(instance)
  const failuresBefore = failures
  try {
    phase = `${label}: launch`
    await launch(instance, opts)
    await body(instance)
  } catch (err) {
    driveCheck(`${label}: drive the app`, false, err instanceof Error ? err.message : String(err))
  }
  if (finishing) return
  phase = `${label}: teardown`
  if (!instance.child) {
    instances.delete(instance)
    return
  }
  const exit = instance.exit ?? (await quit(instance))
  await checkTornDown(instance, exit)
  if (failures > failuresBefore) {
    console.log(
      `[app-smoke] ${label}: app log tail:\n${instance.log.text.split('\n').slice(-20).join('\n')}`,
    )
  }
}

/** USYN_NO_AUTOBOOT=1: render, errors, screenshot, every driver command, then flush-on-quit. */
async function drive(instance) {
  const { app, child, supportDir } = instance

  const hermeticLock = await snapshotInstance(join(supportDir, 'run/control.json'))
  driveCheck(
    'drive: control lockfile is in the hermetic run dir, owned by this instance',
    hermeticLock.pid === child.pid,
    `pid ${hermeticLock.pid}`,
  )
  // Checked while running: a quit removes the lockfile, which would hide a leak.
  const userDuring = await snapshotInstance(userLockfile)
  driveCheck(
    "drive: user's control lockfile not taken by this instance",
    userDuring.pid !== child.pid,
    userDuring.pid === null ? 'none' : `held by pid ${userDuring.pid}`,
  )

  phase = 'drive: shell'
  const shell = await app.eval(`({
    rail: [...document.querySelectorAll('.rail-item')].map((el) => el.innerText.trim()),
    knobs: document.querySelectorAll('.engine-panel .knob-face').length,
    keys: document.querySelectorAll('.keyboard-strip .key').length,
  })`)
  driveCheck(
    'drive: instrument shell renders: 7 engines in the rail, knobs, keyboard strip',
    shell?.rail.length === 7 && shell.knobs > 0 && shell.keys > 0,
    JSON.stringify(shell),
  )

  phase = 'drive: errors'
  const startupErrors = await app.errors()
  driveCheck(
    'drive: no renderer errors after launch',
    startupErrors?.length === 0,
    JSON.stringify(startupErrors),
  )

  phase = 'drive: ss'
  await app.screenshot(screenshotPath)
  const png = await readFile(screenshotPath)
  driveCheck(
    'drive: screenshot written',
    png.length > 1000 && png.subarray(1, 4).toString() === 'PNG',
    `${screenshotPath} (${png.length} bytes)`,
  )

  // Every driver command, against real Chromium (the unit tests use a fake).
  phase = 'drive: key'
  await app.eval(
    `window.__smokeKeys = []; for (const type of ['keydown', 'keyup']) addEventListener(type, (e) => __smokeKeys.push(e.type + ':' + e.code))`,
  )
  await app.key('KeyA', 'press')
  const keys = await app.eval('__smokeKeys')
  driveCheck(
    'drive: key KeyA press reaches the page',
    keys?.join() === 'keydown:KeyA,keyup:KeyA',
    keys?.join(),
  )

  phase = 'drive: click-text'
  await app.eval(`(() => {
    const button = document.createElement('button')
    button.textContent = 'Smoke click target'
    button.style.cssText = 'position:fixed;left:40px;top:40px;z-index:99999'
    button.onclick = () => { window.__smokeClicked = true; button.remove() }
    document.body.append(button)
  })()`)
  await app.clickText('Smoke click target')
  driveCheck(
    'drive: click-text clicks a real button',
    (await app.eval('window.__smokeClicked === true')) === true,
  )

  phase = 'drive: size'
  const size = await app.size(1280, 800)
  driveCheck(
    'drive: size 1280 800 resizes the window',
    size?.outerWidth === 1280 && size?.outerHeight === 800,
    JSON.stringify(size),
  )

  // The layout floor: at the minimum window every engine's panel fits without
  // scrolling — granular (sample module + two rows) is the tallest.
  phase = 'drive: panel fit'
  const fit = await app.eval(`(async () => {
    const scrolls = []
    for (const item of document.querySelectorAll('.rail-item')) {
      item.click()
      await new Promise((resolve) => setTimeout(resolve, 50))
      const area = document.querySelector('.panel-area')
      if (area.scrollHeight > area.clientHeight) {
        scrolls.push(item.innerText.trim().split('\\n')[0] + ' +' + (area.scrollHeight - area.clientHeight) + 'px')
      }
    }
    document.querySelector('.rail-item')?.click()
    return scrolls
  })()`)
  driveCheck(
    'drive: every engine panel fits 1280×800 without scrolling',
    Array.isArray(fit) && fit.length === 0,
    JSON.stringify(fit),
  )

  phase = 'drive: errors'
  const finalErrors = await app.errors()
  driveCheck(
    'drive: no renderer errors after driving',
    finalErrors?.length === 0,
    JSON.stringify(finalErrors),
  )

  // Flush-on-quit: change a setting, then quit before the writer's debounce fires.
  phase = 'drive: set a setting, then quit at once'
  const settingsFile = join(supportDir, 'settings.json')
  const applied = await app.eval(
    `window.usyn.invoke('sc:setSettings', { qwertyOctave: ${FLUSH_OCTAVE} })`,
  )
  const writtenBeforeQuit = existsSync(settingsFile)
  instance.exit = await quit(instance)
  const onDisk = await readFile(settingsFile, 'utf8').then(JSON.parse, () => null)
  driveCheck('drive: sc:setSettings applied the change', applied?.qwertyOctave === FLUSH_OCTAVE)
  if (writtenBeforeQuit) {
    // The debounced write beat the quit, so this run can't tell whether will-quit flushed.
    skipped(
      'drive: a setting changed just before quit is on disk (will-quit flush)',
      'the debounced write landed before the quit began — re-run',
    )
  } else {
    driveCheck(
      'drive: a setting changed just before quit is on disk (will-quit flush)',
      onDisk?.qwertyOctave === FLUSH_OCTAVE,
      `settings.json: ${JSON.stringify(onDisk)}`,
    )
  }
}

/** Auto-boot on launch: ready with no click, hardening, then SC gone after the quit. */
async function autoBoot(instance) {
  const { app, supportDir } = instance

  // Never clicked: the app boots SC itself. The header's session pill decides —
  // its data-state, not body text that SC's own post lines could also supply.
  phase = 'auto-boot: session pill ready'
  const pill = await waitFor(
    app,
    `(() => {
      const pill = document.querySelector('.session-pill')
      return pill?.dataset.state === 'ready' && pill.textContent.trim()
    })()`,
    BOOT_DEADLINE_MS,
  )
  // The user-visible word, through the driver's wait-text: there by now, or never.
  phase = 'auto-boot: wait-text Ready'
  const waited = await app.waitText(READY_LABEL, CALL_TIMEOUT_MS).catch(() => null)
  const state = await app.eval(`window.usyn.invoke('sc:getState')`)
  // Whatever SC exists is checked at teardown — even one that never got as far as pids.json.
  await recordScTree(instance)
  driveCheck(
    `auto-boot: SC boots on launch with no click — the session pill reads "${READY_LABEL}"`,
    pill === READY_LABEL && waited !== null && state?.sessionState === 'ready' && state.booted,
    `session pill ${JSON.stringify(pill)}, wait-text ${waited} ms, state ${JSON.stringify(state)}`,
  )

  const pids = await readFile(join(supportDir, 'run/pids.json'), 'utf8').then(
    JSON.parse,
    () => null,
  )
  for (const pid of [pids?.sclang, pids?.scsynth]) {
    if (Number.isInteger(pid) && pid > 0) instance.scPids.add(pid)
  }
  driveCheck(
    'auto-boot: pids.json names a live sclang and scsynth',
    instance.scPids.size === 2 && [...instance.scPids].every(pidAlive),
    JSON.stringify(pids),
  )
  await app.screenshot(readyScreenshotPath)

  phase = 'auto-boot: window.open'
  const opened = await app.eval(`window.open('https://example.com/') === null`)
  driveCheck('auto-boot: window.open is denied', opened === true)

  for (const target of ['https://example.com/', pathToFileURL('/etc/hosts').href]) {
    phase = `auto-boot: navigate to ${target}`
    const before = await app.eval('location.href')
    await app.eval(`window.__smokeStayed = true; location.href = ${JSON.stringify(target)}; true`)
    await sleep(NAVIGATION_SETTLE_MS)
    const after = await app
      .eval(`({ href: location.href, stayed: window.__smokeStayed === true })`)
      .catch((err) => ({ error: err.message }))
    driveCheck(
      `auto-boot: navigation to ${target} is cancelled`,
      after?.href === before && after.stayed === true,
      JSON.stringify(after),
    )
  }

  phase = 'auto-boot: errors'
  const errors = await app.errors()
  driveCheck('auto-boot: no renderer errors', errors?.length === 0, JSON.stringify(errors))
}

/** Quit once sclang and scsynth exist but SC is not ready: the boot is aborted, nothing leaks. */
async function quitMidBoot(instance) {
  const { app, child, supportDir } = instance
  const runDir = join(supportDir, 'run')

  phase = 'quit-mid-boot: wait for sclang and scsynth'
  const deadline = Date.now() + BOOT_DEADLINE_MS
  let sclang
  let scsynth
  while (!scsynth && Date.now() < deadline) {
    sclang ??= (await childPids(child.pid, 'sclang'))[0]
    if (sclang) scsynth = (await childPids(sclang, 'scsynth'))[0]
    if (!scsynth) await sleep(PID_POLL_MS)
  }
  // Recorded now: once sclang dies, scsynth would be reparented and unfindable by tree.
  for (const pid of [sclang, scsynth]) if (pid) instance.scPids.add(pid)
  if (!sclang || !scsynth) {
    throw new Error(`sclang (${sclang}) and scsynth (${scsynth}) never both appeared`)
  }

  // pids.json is written at ready: if it appears after this point, the quit waited for the boot.
  const reachedReady = watchForFile(runDir, 'pids.json')
  const state = await app.eval(`window.usyn.invoke('sc:getState')`)
  const midBoot = state?.sessionState === 'booting' && !reachedReady.seen()
  driveCheck(
    'quit-mid-boot: quitting with sclang and scsynth up, SC not yet ready',
    midBoot,
    `sclang ${sclang}, scsynth ${scsynth}, state ${state?.sessionState}`,
  )

  // The teardown then polls sclang and scsynth until gone (checkTornDown).
  phase = 'quit-mid-boot: quit'
  try {
    instance.exit = await quit(instance)
    driveCheck(
      'quit-mid-boot: main saw the quit land mid-boot',
      instance.log.text.includes(QUIT_MID_BOOT_LINE),
      QUIT_MID_BOOT_LINE,
    )
    // A quit that waits for the boot lets it write pids.json at ready (and remove it at dispose).
    driveCheck(
      'quit-mid-boot: the boot was aborted, not waited for — SC never reached ready',
      !reachedReady.seen(),
      reachedReady.seen() ? 'pids.json appeared after the quit' : 'no pids.json',
    )
  } finally {
    reachedReady.close()
  }
}

await scenario('drive', { autoBoot: false }, drive)
await scenario('auto-boot', { autoBoot: true }, autoBoot)
await scenario('quit-mid-boot', { autoBoot: true }, quitMidBoot)
await finish()

/** The final report, exactly once — from the normal path or the deadline. */
function finish() {
  finishing ??= teardownAndReport()
  return finishing
}

async function teardownAndReport() {
  clearTimeout(runDeadline)
  phase = 'teardown'
  // Only after the deadline: instances a stuck scenario never tore down.
  for (const instance of instances) {
    await recordScTree(instance)
    instance.app?.close()
    instance.child?.kill('SIGKILL')
    const survivors = await waitGone([...instance.scPids], 0)
    console.log(
      `[app-smoke] ${instance.label}: killed after the deadline${survivors.length > 0 ? ` (SIGKILLed SC ${survivors.join(', ')})` : ''}`,
    )
    if (instance.supportDir) await rm(instance.supportDir, { recursive: true, force: true })
  }
  process.off('SIGINT', killAllOnSignal)
  process.off('SIGTERM', killAllOnSignal)

  const userAfter = await snapshotInstance(userLockfile)
  const beside = besideUserInstance(userBefore, userAfter)
  if (beside.status === 'not-exercised') {
    if (requireUserInstance) check('ran beside a live user instance', false, beside.detail)
    else skipped('ran beside a live user instance', beside.detail)
    if (userAfter.alive) {
      console.log(
        `[app-smoke] note: an instance (pid ${userAfter.pid}) took the user's lockfile during the run — not this smoke's`,
      )
    }
  } else {
    check('ran beside a live user instance', beside.status === 'ok', beside.detail)
  }

  // By process name: -f would also match other agents' shell lines that mention SC.
  const sc = await pgrep('sclang|scsynth', ['-lx'])
  if (sc.length > 0) {
    console.log(
      `[app-smoke] note: SC processes from elsewhere (this smoke's own were checked by pid): ${sc.join('; ')}`,
    )
  }

  if (failures > 0) console.log(`[app-smoke] ${failures} FAILURE(S)`)
  else if (notExercised > 0) {
    console.log(
      `[app-smoke] GREEN, but ${notExercised} clause(s) NOT EXERCISED — see above (a user instance: start the app normally and re-run; --require-user-instance makes that a failure)`,
    )
  } else console.log('[app-smoke] ALL GREEN')
  process.exit(failures === 0 ? 0 : 1)
}
