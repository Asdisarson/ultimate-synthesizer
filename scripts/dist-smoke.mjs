#!/usr/bin/env node
/**
 * The packaged app's smoke (README, Standalone app): `npm run dist` first.
 *
 * Copies release/mac-<arch>/Ultimate Synthesizer.app to a temp dir outside the repo,
 * launches that copy as a hermetic instance (its own support dir, SC on BlackHole
 * 16ch like every smoke) and checks what packaging could break: the window's page
 * loads from the asar, the control surface's files are read from it, SuperCollider
 * boots, a typed key makes sound (the master meter moves), a quit writes state.json,
 * and no process of the run was started from the repo.
 *
 * It does not cover Gatekeeper, notarization or a launch from Finder.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { APP_TITLE, connectApp } from './app-driver.mjs'
import { launchInstance, teardownInstance } from './app-instance.mjs'
import { waitFor } from './app-smoke-panel.mjs'
import { checkRunOnTestDevice, requireTestAudioDeviceInstalled } from './lib/test-audio-device.mjs'

const run = promisify(execFile)
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const APP_NAME = 'Ultimate Synthesizer'
const BOOT_TIMEOUT_MS = 60_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failed = 0
function check(label, ok, detail = '') {
  if (!ok) failed += 1
  console.log(`[dist-smoke] ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
}

/** The one packaged .app under release/ (mac, mac-arm64 or mac-universal). */
async function builtApp() {
  const release = join(repoRoot, 'release')
  const dirs = existsSync(release) ? await readdir(release) : []
  for (const dir of dirs.filter((name) => name.startsWith('mac'))) {
    const app = join(release, dir, `${APP_NAME}.app`)
    if (existsSync(app)) return app
  }
  throw new Error('no packaged app under release/: run `npm run dist` first')
}

async function main() {
  await requireTestAudioDeviceInstalled()
  // The real path: the page's URL and `ps` both show it (/var is /private/var).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'usyn-dist-smoke-')))
  const appPath = join(root, `${APP_NAME}.app`)
  const supportDir = join(root, 'support')
  await cp(await builtApp(), appPath, { recursive: true, verbatimSymlinks: true })
  const resources = join(appPath, 'Contents', 'Resources')
  const executable = join(appPath, 'Contents', 'MacOS', APP_NAME)

  let launched = null
  try {
    launched = await launchInstance({
      supportDir,
      executable,
      // A packaged app takes no app dir: it loads its own asar (the fuses allow nothing else).
      appDir: null,
      env: {
        ...process.env,
        USYN_NO_AUTOBOOT: '0',
        USYN_TEST_SURFACE_ADDRESS: '127.0.0.1',
      },
      timeoutMs: 60_000,
    })
    const app = await connectApp({
      port: launched.port,
      rendererUrl: pathToFileURL(join(resources, 'app.asar/out/renderer/index.html')).href,
      callTimeoutMs: BOOT_TIMEOUT_MS,
    })
    check(
      `the page loads from the asar and shows "${APP_TITLE}"`,
      (await app.waitText(APP_TITLE).catch(() => null)) !== null,
    )

    await app.eval(`(() => {
      window.__distPeak = 0
      window.usyn.onEvent((e) => {
        if (e.kind === 'meter') __distPeak = Math.max(__distPeak, ...e.meter.peaks)
      })
    })()`)
    const booted = await waitFor(
      app,
      `window.usyn.invoke('sc:getSnapshot').then((s) => s.status !== null)`,
      BOOT_TIMEOUT_MS,
    )
    check('SuperCollider boots from the packaged app', booted === true)

    // Auto-boot's own notes are over once the meter rests; then a typed key must move it.
    await sleep(1_500)
    await app.eval('window.__distPeak = 0')
    await app.key('KeyA', 'down')
    const heard = await waitFor(app, 'window.__distPeak > 0.001', 5_000)
    const peak = await app.eval('window.__distPeak')
    await app.key('KeyA', 'up')
    check('a typed key makes sound (the master meter moves)', heard === true, `peak ${peak}`)

    // A changed knob is what the quit must save.
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'setParams', engine: 'subtractive', params: { cutoff: 1234 } })`,
    )

    const device = await checkRunOnTestDevice(supportDir)
    check('its scsynth plays on BlackHole 16ch', device.ok, device.detail ?? '')

    // The control surface's page is served from files main read out of the asar.
    const yes = `[...document.querySelectorAll('.surface-notice button')].find((b) => b.textContent === 'Yes')`
    const asked = await waitFor(app, `!!${yes}`, 10_000)
    if (asked) await app.eval(`${yes}.click()`)
    const address = await waitFor(
      app,
      `document.querySelector('.surface-notice-url')?.textContent`,
      30_000,
    )
    const page = address
      ? await fetch(address, { signal: AbortSignal.timeout(5_000) }).then(
          async (res) => ({ status: res.status, body: await res.text() }),
          (err) => ({ status: 0, body: String(err) }),
        )
      : { status: 0, body: 'the surface never came up' }
    check(
      'the control surface serves its page from the packaged files',
      page.status === 200 && page.body.includes('<html'),
      `${address} -> ${page.status}`,
    )

    const { stdout } = await run('ps', ['-axo', 'pid=,command='])
    const ours = stdout.split('\n').filter((line) => line.includes(root))
    const fromRepo = ours.filter((line) => line.includes(repoRoot))
    check(
      'no process of the run was started from the repo',
      ours.length > 0 && fromRepo.length === 0,
      `${ours.length} processes under ${root}`,
    )
    const errors = await app.errors()
    check(
      'the page logged no errors',
      !errors || errors.length === 0,
      JSON.stringify(errors?.slice(0, 3) ?? []),
    )
    app.close()
  } finally {
    if (launched) {
      // `appCommand`: the teardown signals a pid only when it runs this executable.
      const result = await teardownInstance(supportDir, {
        appPid: launched.pid,
        appCommand: executable,
      })
      check(
        'the quit stopped the app and left no process behind',
        result.appPid === launched.pid &&
          result.leftovers.length === 0 &&
          result.killed.length === 0,
        result.note,
      )
      const state = await readFile(join(supportDir, 'state.json'), 'utf8').catch(() => null)
      check(
        'the quit saved the changed knob to state.json under its support dir',
        state?.includes('1234') === true,
      )
      if (failed > 0) {
        console.log(await readFile(launched.logFile, 'utf8').catch(() => '(no app log)'))
      }
    }
    await rm(root, { recursive: true, force: true })
  }
  if (failed > 0) process.exit(1)
  console.log('[dist-smoke] all checks passed')
}

await main()
