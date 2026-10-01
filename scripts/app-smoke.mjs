#!/usr/bin/env node
/**
 * App smoke: launches the BUILT Electron app as a hermetic instance — its own
 * support dir, userData (so its own single-instance lock), lockfile and debug
 * port — so it runs beside the user's own app, then drives it over CDP: the
 * page renders, the renderer logged no errors, a screenshot lands in
 * .run/screens/, and every driver command works against real Chromium.
 * Never boots SC: USYN_NO_AUTOBOOT=1 and Boot is never clicked.
 *
 * Run: npm run build && npm run smoke:app
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { APP_TITLE, connectApp } from './app-driver.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const appDir = join(repoRoot, 'packages/app')
const screenshotPath = join(repoRoot, '.run/screens/app-smoke.png')
const LAUNCH_DEADLINE_MS = 30_000
const QUIT_DEADLINE_MS = 10_000
let failures = 0

function check(label, condition, detail) {
  const mark = condition ? 'ok ' : 'FAIL'
  console.log(`[app-smoke] ${mark} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures += 1
}

async function statOrNull(path) {
  return stat(path).catch(() => null)
}

async function readJsonOrNull(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

/** pgrep -f <pattern>: matching "pid command" lines, [] when none. */
async function pgrep(pattern) {
  try {
    const { stdout } = await promisify(execFile)('pgrep', ['-fl', pattern])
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
const userLockBefore = await statOrNull(userLockfile)
const userInstance = await readJsonOrNull(userLockfile)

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
try {
  port = await devToolsPort(child, log)
  app = await Promise.race([connectApp({ port }), exitedEarly])
  console.log(`[app-smoke] app pid ${child.pid}, debug port ${port}, support dir ${supportDir}`)

  const waited = await app.waitText(APP_TITLE).catch(() => null)
  check(`page shows "${APP_TITLE}"`, waited !== null, waited !== null ? `${waited} ms` : '')

  const hermeticLock = await readJsonOrNull(join(supportDir, 'run/control.json'))
  check(
    'control lockfile is in the hermetic run dir, owned by this instance',
    hermeticLock?.pid === child.pid,
    JSON.stringify(hermeticLock && { pid: hermeticLock.pid, port: hermeticLock.port }),
  )

  const startupErrors = await app.errors()
  check(
    'no renderer errors after launch',
    startupErrors?.length === 0,
    JSON.stringify(startupErrors),
  )

  await app.screenshot(screenshotPath)
  const png = await readFile(screenshotPath)
  check(
    'screenshot written',
    png.length > 1000 && png.subarray(1, 4).toString() === 'PNG',
    `${screenshotPath} (${png.length} bytes)`,
  )

  // Every driver command, against real Chromium (the unit tests use a fake).
  await app.eval(
    `window.__smokeKeys = []; for (const type of ['keydown', 'keyup']) addEventListener(type, (e) => __smokeKeys.push(e.type + ':' + e.code))`,
  )
  await app.key('KeyA', 'press')
  const keys = await app.eval('__smokeKeys')
  check('key KeyA press reaches the page', keys?.join() === 'keydown:KeyA,keyup:KeyA', keys?.join())

  await app.eval(`(() => {
    const button = document.createElement('button')
    button.textContent = 'Smoke click target'
    button.style.cssText = 'position:fixed;left:40px;top:40px;z-index:99999'
    button.onclick = () => { window.__smokeClicked = true; button.remove() }
    document.body.append(button)
  })()`)
  await app.clickText('Smoke click target')
  check(
    'click-text clicks a real button',
    (await app.eval('window.__smokeClicked === true')) === true,
  )

  const size = await app.size(1280, 800)
  check(
    'size 1280 800 resizes the window',
    size?.outerWidth === 1280 && size?.outerHeight === 800,
    JSON.stringify(size),
  )

  const finalErrors = await app.errors()
  check('no renderer errors after driving', finalErrors?.length === 0, JSON.stringify(finalErrors))
} catch (err) {
  check('drive the app', false, err instanceof Error ? err.message : String(err))
} finally {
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
}

if (port !== undefined) {
  const portOpen = await fetch(`http://127.0.0.1:${port}/json/version`).then(
    () => true,
    () => false,
  )
  check('debug port closed', !portOpen, `port ${port}`)
}
check('quit removed the hermetic lockfile', !existsSync(join(supportDir, 'run/control.json')))
const leftovers = await pgrep(supportDir)
check('no process left from the hermetic instance', leftovers.length === 0, leftovers.join('; '))

const userLockAfter = await statOrNull(userLockfile)
check(
  "user's own control lockfile untouched",
  userLockBefore?.mtimeMs === userLockAfter?.mtimeMs,
  userInstance ? `ran beside live user instance pid ${userInstance.pid}` : 'no user instance',
)

const sc = await pgrep('sclang|scsynth')
if (sc.length > 0) {
  console.log(
    `[app-smoke] note: SC processes from elsewhere (this smoke never boots SC): ${sc.join('; ')}`,
  )
}

await rm(supportDir, { recursive: true, force: true })
if (failures > 0)
  console.log(`[app-smoke] app log tail:\n${log.text.split('\n').slice(-20).join('\n')}`)
console.log(failures === 0 ? '[app-smoke] ALL GREEN' : `[app-smoke] ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
