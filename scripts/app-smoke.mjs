#!/usr/bin/env node
/**
 * App smoke: launches the BUILT Electron app as a hermetic instance — its own
 * support dir, userData (so its own single-instance lock), lockfile and debug
 * port — so it runs beside the user's own app, then drives it over CDP: the
 * page renders, the renderer logged no errors, a screenshot lands in
 * .run/screens/, and every driver command works against real Chromium.
 * Never boots SC: USYN_NO_AUTOBOOT=1 and Boot is never clicked.
 *
 * Beside the user's instance: when the user's app is running (a live pid in
 * its control lockfile), the smoke checks that instance is still alive and its
 * lockfile untouched afterwards. With no live user instance that clause is
 * reported NOT EXERCISED — never "ok" — and --require-user-instance turns it
 * into a failure.
 *
 * An overall deadline (USYN_SMOKE_DEADLINE_MS, default 120 s) bounds the run:
 * if anything hangs, the smoke reports where, tears the app down and exits 1.
 *
 * Run: npm run build && npm run smoke:app [-- --require-user-instance]
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { APP_TITLE, connectApp } from './app-driver.mjs'
import { besideUserInstance, snapshotInstance } from './user-instance.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const appDir = join(repoRoot, 'packages/app')
const screenshotPath = join(repoRoot, '.run/screens/app-smoke.png')
const LAUNCH_DEADLINE_MS = 30_000
const QUIT_DEADLINE_MS = 10_000
const CALL_TIMEOUT_MS = 10_000
const USAGE = 'usage: node scripts/app-smoke.mjs [--require-user-instance]'

const args = process.argv.slice(2)
if (args.some((arg) => arg !== '--require-user-instance')) {
  console.error(USAGE)
  process.exit(2)
}
const requireUserInstance = args.includes('--require-user-instance')
const runDeadlineMs = Number(process.env.USYN_SMOKE_DEADLINE_MS || 120_000)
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

/** pgrep (default -fl: full command lines): matching "pid command" lines, [] when none. */
async function pgrep(pattern, flags = ['-fl']) {
  try {
    const { stdout } = await promisify(execFile)('pgrep', [...flags, pattern])
    return stdout.trim().split('\n').filter(Boolean)
  } catch {
    return [] // exit 1 = no match
  }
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

const supportDir = await mkdtemp(join(tmpdir(), 'usyn-app-smoke-'))
const env = { ...process.env, USYN_APP_SUPPORT_DIR: supportDir, USYN_NO_AUTOBOOT: '1' }
delete env.ELECTRON_RENDERER_URL // always the built renderer
delete env.ELECTRON_RUN_AS_NODE

const electronPath = createRequire(join(appDir, 'package.json'))('electron')
const child = spawn(electronPath, [appDir, '--remote-debugging-port=0'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
})
const log = { text: '' }
child.stdout.on('data', (chunk) => {
  log.text += chunk
})
child.stderr.on('data', (chunk) => {
  log.text += chunk
})
const killOnSignal = () => child.kill('SIGKILL')
process.once('SIGINT', killOnSignal)
process.once('SIGTERM', killOnSignal)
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

let app
let port
let phase = 'launch'
let finishing = null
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

try {
  port = await devToolsPort(child, log)
  console.log(`[app-smoke] app pid ${child.pid}, debug port ${port}, support dir ${supportDir}`)
  phase = 'connect'
  app = await Promise.race([connectApp({ port, callTimeoutMs: CALL_TIMEOUT_MS }), exitedEarly])

  phase = `wait-text "${APP_TITLE}"`
  const waited = await app.waitText(APP_TITLE).catch(() => null)
  driveCheck(`page shows "${APP_TITLE}"`, waited !== null, waited !== null ? `${waited} ms` : '')

  const hermeticLock = await snapshotInstance(join(supportDir, 'run/control.json'))
  driveCheck(
    'control lockfile is in the hermetic run dir, owned by this instance',
    hermeticLock.pid === child.pid,
    `pid ${hermeticLock.pid}`,
  )
  // Checked while running: a quit removes the lockfile, which would hide a leak.
  const userDuring = await snapshotInstance(userLockfile)
  driveCheck(
    "user's control lockfile not taken by this instance",
    userDuring.pid !== child.pid,
    userDuring.pid === null ? 'none' : `held by pid ${userDuring.pid}`,
  )

  phase = 'shell'
  const shell = await app.eval(`({
    rail: [...document.querySelectorAll('.rail-item')].map((el) => el.innerText.trim()),
    knobs: document.querySelectorAll('.engine-panel .knob-face').length,
    keys: document.querySelectorAll('.keyboard-strip .key').length,
  })`)
  driveCheck(
    'instrument shell renders: 7 engines in the rail, knobs, keyboard strip',
    shell?.rail.length === 7 && shell.knobs > 0 && shell.keys > 0,
    JSON.stringify(shell),
  )

  phase = 'errors'
  const startupErrors = await app.errors()
  driveCheck(
    'no renderer errors after launch',
    startupErrors?.length === 0,
    JSON.stringify(startupErrors),
  )

  phase = 'ss'
  await app.screenshot(screenshotPath)
  const png = await readFile(screenshotPath)
  driveCheck(
    'screenshot written',
    png.length > 1000 && png.subarray(1, 4).toString() === 'PNG',
    `${screenshotPath} (${png.length} bytes)`,
  )

  // Every driver command, against real Chromium (the unit tests use a fake).
  phase = 'key'
  await app.eval(
    `window.__smokeKeys = []; for (const type of ['keydown', 'keyup']) addEventListener(type, (e) => __smokeKeys.push(e.type + ':' + e.code))`,
  )
  await app.key('KeyA', 'press')
  const keys = await app.eval('__smokeKeys')
  driveCheck(
    'key KeyA press reaches the page',
    keys?.join() === 'keydown:KeyA,keyup:KeyA',
    keys?.join(),
  )

  phase = 'click-text'
  await app.eval(`(() => {
    const button = document.createElement('button')
    button.textContent = 'Smoke click target'
    button.style.cssText = 'position:fixed;left:40px;top:40px;z-index:99999'
    button.onclick = () => { window.__smokeClicked = true; button.remove() }
    document.body.append(button)
  })()`)
  await app.clickText('Smoke click target')
  driveCheck(
    'click-text clicks a real button',
    (await app.eval('window.__smokeClicked === true')) === true,
  )

  phase = 'size'
  const size = await app.size(1280, 800)
  driveCheck(
    'size 1280 800 resizes the window',
    size?.outerWidth === 1280 && size?.outerHeight === 800,
    JSON.stringify(size),
  )

  // The layout floor: at the minimum window every engine's panel fits without
  // scrolling — granular (sample module + two rows) is the tallest.
  phase = 'panel fit'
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
    'every engine panel fits 1280×800 without scrolling',
    Array.isArray(fit) && fit.length === 0,
    JSON.stringify(fit),
  )

  phase = 'errors'
  const finalErrors = await app.errors()
  driveCheck(
    'no renderer errors after driving',
    finalErrors?.length === 0,
    JSON.stringify(finalErrors),
  )
} catch (err) {
  driveCheck('drive the app', false, err instanceof Error ? err.message : String(err))
}
await finish()

/** Teardown + the after-checks, exactly once — from the normal path or the deadline. */
function finish() {
  finishing ??= teardownAndReport()
  return finishing
}

async function teardownAndReport() {
  clearTimeout(runDeadline)
  phase = 'teardown'
  app?.close()
  child.kill('SIGTERM') // graceful: will-quit closes the control server and removes the lockfile
  let exit = await waitForExit(child, QUIT_DEADLINE_MS)
  if (!exit) {
    child.kill('SIGKILL')
    exit = await waitForExit(child, QUIT_DEADLINE_MS)
  }
  check('app quit cleanly on SIGTERM', exit?.code === 0, JSON.stringify(exit))
  process.off('SIGINT', killOnSignal)
  process.off('SIGTERM', killOnSignal)

  if (port !== undefined) {
    const portOpen = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2_000),
    }).then(
      () => true,
      () => false,
    )
    check('debug port closed', !portOpen, `port ${port}`)
  }
  check('quit removed the hermetic lockfile', !existsSync(join(supportDir, 'run/control.json')))
  const leftovers = await pgrep(supportDir)
  check('no process left from the hermetic instance', leftovers.length === 0, leftovers.join('; '))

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
      `[app-smoke] note: SC processes from elsewhere (this smoke never boots SC): ${sc.join('; ')}`,
    )
  }

  await rm(supportDir, { recursive: true, force: true })
  if (failures > 0) {
    console.log(`[app-smoke] app log tail:\n${log.text.split('\n').slice(-20).join('\n')}`)
  }
  if (failures > 0) console.log(`[app-smoke] ${failures} FAILURE(S)`)
  else if (notExercised > 0) {
    console.log(
      `[app-smoke] GREEN, but ${notExercised} clause NOT EXERCISED — start the app normally and re-run to cover it (--require-user-instance makes it a failure)`,
    )
  } else console.log('[app-smoke] ALL GREEN')
  process.exit(failures === 0 ? 0 : 1)
}
