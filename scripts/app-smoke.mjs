#!/usr/bin/env node
/**
 * App smoke: launches the BUILT Electron app as hermetic instances — each with
 * its own support dir, userData (so its own single-instance lock), lockfile,
 * debug port and an ephemeral control port — so they run beside the user's own
 * app, and drives them over CDP. The launches below run one after another, each quit
 * with SIGTERM (a graceful quit):
 *
 *   drive          USYN_NO_AUTOBOOT=1. The instrument shell renders (11 engines in
 *                  the rail, knobs, the keyboard strip), the renderer logged no
 *                  errors, a screenshot lands in .run/screens/, every driver
 *                  command works against real Chromium, and at 1280×800 every
 *                  engine panel fits without scrolling. The Cutoff knob turns
 *                  under real keys, wheel and mouse, in exact real-unit
 *                  steps (app-smoke-knob.mjs). A second launch into its
 *                  live dir is refused without touching it, its control server
 *                  leaves the user's port alone, and a JS dialog a command opens
 *                  is dismissed. The engine command channel, with SC off: an
 *                  sc:engine select from the renderer reaches main and is
 *                  shown on the page (rail + panel) and sent to a WS (MCP-style)
 *                  client, a WS engine command and a namespaced setParams show
 *                  on the page (rail, panel, FM's Index knob), and the preload
 *                  refuses channels outside its allowlist. The live panel
 *                  (app-smoke-panel.mjs): a real click on FM and a real drag
 *                  on its Index knob reach main and a WS client; a held knob
 *                  ignores MCP changes until the drag ends, and window blur,
 *                  lost capture, a button-up move and an unmount mid-drag each
 *                  end it; a WS preset load and mod-wheel move show; a segment
 *                  click reaches main. A reloaded window starts from main's
 *                  snapshot (the engine an MCP client selected before the
 *                  reload, which no later event carries). Then a setting changed immediately before the
 *                  quit must be on disk afterwards: with no SC to dispose, the
 *                  app exits well inside the settings writer's 250 ms debounce,
 *                  so only will-quit's flush saves it.
 *                  The preset bar (app-smoke-presets.mjs): Init after a preset
 *                  and one edit never reads the old preset; Save as… with real
 *                  keys + Enter, a refused factory name, a replace confirm,
 *                  Save overwriting, Save on a factory preset opening Save
 *                  as, and a two-step Delete.
 *                  The keyboard strip (app-smoke-strip.mjs, #28): key KeyA
 *                  lights C4 with SC off and up clears it; KeyZ shifts the
 *                  layout-following labels; real clicks on octave −/+ move
 *                  them; a real mouse press lights its key and a release
 *                  clears it (#167); a note past C7 shows an edge
 *                  arrow; a blur clears a held key's light; real Option+Tab
 *                  and Option+Shift+Tab walk focus, wrapping, and a plain Tab
 *                  on a button moves none (#162). The live display
 *                  slot (app-smoke-scope.mjs, #38): hidden and unwatched on
 *                  every engine at 1280×800; at 1600×1000 shown (idle) on
 *                  engines without a sample, hidden on Sampler and Granular,
 *                  no panel scrolling. The performance strip
 *                  (app-smoke-perform.mjs, #60): a 32 px row of pills over the
 *                  keys; real clicks on the Arp label and Latch tag toggle the
 *                  arp and latch in main; a pill opens its panel, one at a
 *                  time, and Esc closes it with focus back on the pill; a
 *                  press outside closes one; KeyA still plays with a panel
 *                  open; with the strip, every engine panel fits 1280×800 and
 *                  1600×1000 without scrolling. The mixer (app-smoke-mixer.mjs,
 *                  #96): the rail's Mixer item swaps the panel for the
 *                  mixer (eleven strips, three returns, master, macro bank, no
 *                  current engine on the rail); both tabs fit both sizes; a
 *                  real click on M mutes in main and a WS client's mix event;
 *                  ArrowUp moves a fader one step; a chip opens the inline slot
 *                  editor (returns and master still in view), a type picked in
 *                  its select puts a chorus in, Later moves it, Bypassed and
 *                  Clear work, Esc closes it; the Modulation tab's Assign to…
 *                  adds an assignment and × removes it; a right-click on macro
 *                  M1 opens the learn menu without focus and Learn arms main;
 *                  KeyA still plays; the engine panel's effects row opens a
 *                  popover without focus and its Mixer button opens the mixer.
 *                  In auto-boot a note held on the rail's engine moves its
 *                  strip's stereo meter in the mixer and no other's, with the
 *                  mixer, App and Header never re-rendered.
 *                  Scale shading on the keyboard
 *                  strip (app-smoke-strip.mjs, #64): D major set through
 *                  sc:perform shades exactly the out-of-scale keys and marks
 *                  every D; held C4 (shaded) and D4 fill alike; a user mask
 *                  moves both; chromatic clears them.
 *   post-window   USYN_NO_AUTOBOOT=1, USYN_SCLANG = a fake sclang (a shell
 *                  script in its own temp dir) that prints in batches and
 *                  exits 3 (app-smoke-post.mjs, #6/#33): with the Code drawer
 *                  open the boot's output shows while the pill reads booting
 *                  and is followed; scrolled up (real wheel) new output
 *                  doesn't move it, scrolled back down it follows again; the
 *                  failed boot keeps every line plus "[usyn] boot failed";
 *                  a reloaded window shows them all again.
 *   presets       USYN_NO_AUTOBOOT=1, #30's acceptance: Save as… on FM, Index
 *                  turned past it, a quit inside the store's debounce (made
 *                  10 min long, USYN_STORE_DEBOUNCE_MS, so only the quit's
 *                  flush can write: #41), then a relaunch into the same
 *                  support dir: the page is back on FM with the preset
 *                  selected and listed, the last Index and the dirty dot. The
 *                  preset's name carries this run's tag; the user's own
 *                  state.json / presets.json must never hold it (and are
 *                  untouched, when the user's app didn't write them).
 *   audio-output   USYN_NO_AUTOBOOT=1, USYN_FAKE_AUDIO_OUTPUTS = a JSON file of
 *                  outputs main lists instead of system_profiler's, rewritten
 *                  mid-run (app-smoke-audio.mjs, #65): the Settings Output
 *                  picker lists them (Bluetooth marked, twins once) and keeps
 *                  an unlisted pin as "Saved: … (not connected)"; Boot SC on
 *                  that pin raises "<name> isn't connected" without taking
 *                  focus, "Change device…" opens Settings, "Use <default> this
 *                  time" boots (real SC, default mode, on the instance's test
 *                  device BlackHole 16ch) and keeps the pin; BlackHole 16ch
 *                  picked with the mouse reboots SC onto it; gone from the
 *                  file, SC stops with "<name> disconnected"; Reboot boots it
 *                  again. No renderer errors.
 *   ipad-surface   USYN_NO_AUTOBOOT=1, USYN_TEST_SURFACE_ADDRESS=127.0.0.1: main
 *                  acts as if a "Test iPad" were on the cable, on a loopback
 *                  address and an ephemeral port (app-smoke-surface.mjs, #111).
 *                  The header's notice reads "iPad connected. Use it to control
 *                  the instrument?" with [Yes] [Not now] and an "Always for this
 *                  iPad" box, takes no focus, and KeyA still lights C4 while it
 *                  is up; a real click on Yes leads to "Ready. Open the bookmark
 *                  on the iPad." with the address as selectable text, and that
 *                  port answers. Then, over real sockets as the iPad's page
 *                  would open them (#113): another site's Origin is refused; an
 *                  unknown browser's call is never answered; it pairs with the
 *                  four digits both sides show and a real click on They match,
 *                  and its claim sets the cookie once; with the cookie, Cutoff
 *                  set from the page is on the Mac and one set on the Mac is
 *                  heard by the page; eval, a note and sc:surface are refused.
 *                  Stop takes the notice away, closes the page's socket with
 *                  4410 and frees the port; Settings lists the remembered
 *                  "Test iPad" and Forget empties it. No SC boots. No renderer
 *                  errors.
 *   auto-boot      USYN_NO_AUTOBOOT=0. SC boots on launch with no click and the
 *                  header's session pill reaches data-state "ready", reading
 *                  "Ready"; a note sent over sc:engine becomes a voice (held,
 *                  then gone after scsynth's /n_end) in both the renderer and a
 *                  WS client, and so does a zero-gap tap (noteOn + noteOff in
 *                  one tick) and a WS playNotes of a 1 ms note — the WS client
 *                  gets no meter frames while the renderer does, and there they
 *                  re-render the meter bars but never the engine panel, App or
 *                  the Header; at 1600×1000 a held A4 shows live in the display
 *                  slot (drawn peak at 440 Hz) and goes quiet after, App,
 *                  Header, panel and slot never re-render meanwhile, the WS
 *                  client gets no scope frames, and at 1280×800 the slot
 *                  unwatches and main stops sending (#38); a held note lights its key and an engine switch
 *                  dots the engine still sounding; an sclang error badges the
 *                  Code button until the drawer opens, and so does a WS eval
 *                  that fails at run time (#33); a knob turned after Quit
 *                  SC survives Boot SC (both from the header); a WS (MCP)
 *                  playNotes lights its keys on the strip and a note held by
 *                  the sustain pedal shows outlined (#28), and so does a typed
 *                  C4 let go while Tab is held, until Tab is up (#162); typing a C-E-G
 *                  chord with the arp on (2 octaves) lights the upper octave's
 *                  C, E and G on the strip one after another, and nothing stays
 *                  lit once the keys are up (#56), and the performance strip's
 *                  step dots move one on per step, dark after (#60); the wavetable
 *                  engine becomes playable (its tables built over the session's
 *                  buffer commands), and so do the sampler and granular (each
 *                  loads SC's bundled a11wlk01.wav, from a copy in the
 *                  instance's audio dir, into a buffer of its own); window.open is
 *                  denied and navigation away is cancelled; the renderer is
 *                  crashed holding a key, the pedal and a bend (a MIDI wheel
 *                  moved and back at centre, then the typed 2 key, #163) — main releases
 *                  them and reloads the window, which comes back Ready and
 *                  follows main again (a WS select, meter frames: #33), and
 *                  main's "page is back" line says it sent the dead frame
 *                  nothing between the crash and the new page; quit by
 *                  app-instance.mjs's teardown, every pid it
 *                  recorded (the app, its tree, pids.json's SC) is gone with none
 *                  SIGKILLed, and the sclang and scsynth pids.json named are gone.
 *   quit-mid-boot  The quit lands once sclang and scsynth exist but before ready.
 *                  The boot is aborted, not waited for: main never logs that
 *                  the session reached ready, and no sclang/scsynth survives.
 *
 * Every launch goes through scripts/app-instance.mjs — the same code the run-app
 * skill uses. drive and quit-mid-boot send their SIGTERM themselves, the moment
 * their check needs it; teardown's recording first would cost that moment.
 * Every quit gets QUIT_DEADLINE_MS (20 s), past the app's own 15 s quit
 * deadline: a quit that hangs exits by itself and logs the step it cut, and
 * that line fails the scenario. Preset-bar clicks wait for the button to be
 * shown and enabled (clickBarButton, app-smoke-presets.mjs).
 *
 * The SC launches boot real SuperCollider, on BlackHole 16ch only (#65,
 * 65.7): app-instance.mjs pins every instance's settings.json to it and gives
 * the app USYN_TEST_AUDIO_DEVICE for its default-mode boots, the run fails
 * fast without it (brew install blackhole-16ch), and after each SC boot the
 * device guard (scripts/lib/test-audio-device.mjs) checks that every scsynth
 * under the instance's dir was started with `-H BlackHole 16ch` alone. No
 * sound reaches the speakers: auto-boot's notes (velocity 64, amp ≈ 0.15)
 * play with the master at −90 dB. SC processes
 * are found by pid — from pids.json, or from the app's process tree while
 * booting — and polled until gone, never given a guessed number of seconds.
 *
 * Beside the user's instance: when the user's app is running (its control
 * lockfile names an app that answers an authenticated status call), the smoke
 * checks that instance still answers and its lockfile is untouched afterwards.
 * With no live user instance that clause is reported NOT EXERCISED — never
 * "ok" — and --require-user-instance turns it into a failure.
 *
 * An overall deadline (USYN_SMOKE_DEADLINE_MS, default 300 s) bounds the run:
 * if anything hangs, the smoke reports where, tears every instance (and its
 * SC) down and exits 1.
 *
 * Run: npm run build && npm run smoke:app [-- --require-user-instance]
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { defaultAppSupportDir, listAudioOutputs } from '@usyn/sc-core'
import { DEFAULT_CONTROL_PORT, PROTOCOL_VERSION } from '@usyn/sc-core/protocol'
import { APP_TITLE, connectApp } from './app-driver.mjs'
import {
  InstanceBusyError,
  instancePaths,
  killRecordedSc,
  launchInstance,
  teardownInstance,
} from './app-instance.mjs'
import { driveAudioOutput } from './app-smoke-audio.mjs'
import { driveBenchOff } from './app-smoke-bench.mjs'
import { driveEnvelope } from './app-smoke-envelope.mjs'
import { driveKnob } from './app-smoke-knob.mjs'
import { driveMcpLive, driveMcpOff } from './app-smoke-mcp.mjs'
import {
  centreMidiBendForCrash,
  driveMidiLive,
  driveMidiPermissions,
  holdPedalForCrash,
  pedalResetAfterCrash,
} from './app-smoke-midi.mjs'
import { driveMixerLive, driveMixerOff } from './app-smoke-mixer.mjs'
import { click, driveLivePanel, KNOB, RAIL, TITLE } from './app-smoke-panel.mjs'
import { drivePerformOff } from './app-smoke-perform.mjs'
import { drivePostWindow, writeFakeSclang } from './app-smoke-post.mjs'
import {
  clickBarButton,
  DIRTY,
  drivePresetBar,
  NAME_FIELD,
  SELECT,
  typeText,
  USER_OPTIONS,
} from './app-smoke-presets.mjs'
import { driveRollBar } from './app-smoke-roll.mjs'
import { driveSampleDropLive, driveSampleDropOff } from './app-smoke-samples.mjs'
import { driveScopeLive, driveScopeOff } from './app-smoke-scope.mjs'
import { driveSequencerLive, driveSequencerOff } from './app-smoke-sequencer.mjs'
import { driveStripLive, driveStripOff, driveStripScale } from './app-smoke-strip.mjs'
import { driveSurface } from './app-smoke-surface.mjs'
import { driveEngineViews, ENGINE_VIEW, setEngineView } from './app-smoke-views.mjs'
import { driveWave } from './app-smoke-wave.mjs'
import {
  checkRunOnTestDevice,
  requireTestAudioDevice,
  TEST_AUDIO_DEVICE_NAME,
} from './lib/test-audio-device.mjs'
import { besideUserInstance, pidAlive, snapshotInstance } from './user-instance.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const appDir = join(repoRoot, 'packages/app')
const screenshotPath = join(repoRoot, '.run/screens/app-smoke.png')
const readyScreenshotPath = join(repoRoot, '.run/screens/app-smoke-ready.png')
const deviceNoticeScreenshotPath = join(repoRoot, '.run/screens/app-smoke-device-notice.png')
const LAUNCH_DEADLINE_MS = 30_000
/**
 * Longer than the app's own quit deadline (quit-sequence.ts QUIT_DEADLINE_MS, 15 s): a quit
 * that hangs then exits on its own and logs the step it cut, which fails the scenario below —
 * a SIGKILL first would leave no trace of where it hung.
 */
const QUIT_DEADLINE_MS = 20_000
/** quit-sequence.ts logs this when the quit ran past its deadline: a hang, wherever it was. */
const QUIT_CUT_SHORT = /\[usyn\] quit took longer than .*unfinished/
const CALL_TIMEOUT_MS = 10_000
/** The presets scenario's store debounce: longer than the scenario, so only the quit writes (#41). */
const PRESETS_DEBOUNCE_MS = 600_000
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
/**
 * Main logs it when a session reaches ready (instrument-host.ts SESSION_READY_LINE) —
 * the session's own reply-driven ready, even one the host then refuses.
 */
const SESSION_READY_LINE = '[usyn] SC session ready'
/**
 * Main logs it as a new page loads after a renderer crash (ipc.ts rendererBackLine):
 * [1] the events it held back from the dead frame, [2] the sends that reached it anyway.
 */
const RENDERER_BACK_LINE =
  /\[usyn\] the window's page is back: (\d+) events held back while its renderer was gone, (\d+) sent to it/g
/** Musical typing's voice source (renderer input/use-musical-typing.ts). */
const TYPING_SOURCE = 'typing'
/** The header's session pill label at data-state "ready" (Header.tsx SESSION_LABELS). */
const READY_LABEL = 'Ready'
const USAGE = 'usage: node scripts/app-smoke.mjs [--require-user-instance]'

const args = process.argv.slice(2)
if (args.some((arg) => arg !== '--require-user-instance')) {
  console.error(USAGE)
  process.exit(2)
}
const requireUserInstance = args.includes('--require-user-instance')
// 300 s: the audio-output scenario (#65) adds up to four real SC boots.
const runDeadlineMs = Number(process.env.USYN_SMOKE_DEADLINE_MS || 300_000)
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
 * Record an SC process the instance's teardown must see gone: `pid` as `role`,
 * learned at `learnedMs`. Only a pid that is still that process — its binary,
 * started no later than that (killRecordedSc) — is ever SIGKILLed, so a pid
 * reused since is left alone. The first record of a pid stands.
 */
function recordScPid(instance, pid, role, learnedMs = Date.now()) {
  if (!Number.isInteger(pid) || pid <= 1 || instance.scPids.has(pid)) return
  instance.scPids.set(pid, { pid, role, learnedMs })
}

/** The device guard, after an SC boot: every scsynth under the instance's dir on BlackHole 16ch alone. */
async function checkDevice(instance, when) {
  const guard = await checkRunOnTestDevice(instance.supportDir)
  driveCheck(
    `${instance.label}: device guard (${when}): scsynth runs on -H ${TEST_AUDIO_DEVICE_NAME}`,
    guard.ok,
    guard.detail,
  )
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
    recordScPid(instance, sclang, 'sclang')
    for (const scsynth of await childPids(sclang, 'scsynth')) {
      recordScPid(instance, scsynth, 'scsynth')
    }
  }
}

/**
 * Record the sclang and scsynth run/pids.json names, learned when it was last
 * written: its mtime (read first, stat second — a rewrite between only makes
 * it later). Resolves with what it read; null when there is no file.
 */
async function recordPidsFile(instance) {
  const file = instance.paths.pidsFile
  const pids = await readFile(file, 'utf8').then(JSON.parse, () => null)
  const writtenMs = await stat(file).then(
    (info) => info.mtimeMs,
    () => null,
  )
  if (pids !== null && writtenMs !== null) {
    recordScPid(instance, pids.sclang, 'sclang', writtenMs)
    recordScPid(instance, pids.scsynth, 'scsynth', writtenMs)
  }
  return pids
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Poll until every recorded SC process (recordScPid) is gone, failing at
 * `deadlineMs`. Survivors — each pid still the sclang or scsynth it was
 * recorded as (killRecordedSc; a pid reused since is gone, and never
 * signalled) — are SIGKILLed so the smoke never leaves SC behind, and their
 * pids returned, so it fails.
 */
async function waitGone(entries, deadlineMs = SC_GONE_DEADLINE_MS) {
  const deadline = Date.now() + deadlineMs
  let alive = entries.filter((entry) => pidAlive(entry.pid))
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(PID_POLL_MS)
    alive = alive.filter((entry) => pidAlive(entry.pid))
  }
  return (await killRecordedSc(alive)).map((entry) => entry.pid)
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

/** Poll `predicate` until it is true: true, or false at the deadline. */
async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(25)
  }
}

/**
 * A WS client on an instance's control server, as the MCP connects: the
 * lockfile's port and token, then a hello at this protocol version. Records
 * every event frame it is sent (`events`); `request` answers with the reply frame.
 */
async function controlClient(lockfile) {
  const { port, token } = JSON.parse(await readFile(lockfile, 'utf8'))
  // Node's global WebSocket sends the token header and no Origin.
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-usyn-token': token } })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error(`no control server on ${port}`)), {
      once: true,
    })
  })
  ws.send(JSON.stringify({ type: 'hello', token, version: PROTOCOL_VERSION }))
  const events = []
  const pending = new Map()
  let nextId = 1
  ws.addEventListener('message', (message) => {
    const frame = JSON.parse(String(message.data))
    if ('event' in frame) events.push(frame)
    else pending.get(frame.id)?.(frame)
  })
  return {
    events,
    eventsOf: (kind) => events.filter((frame) => frame.event === kind),
    request: (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`control server did not answer ${method}`))
        }, CALL_TIMEOUT_MS)
        pending.set(id, (frame) => {
          clearTimeout(timer)
          pending.delete(id)
          resolve(frame)
        })
        ws.send(JSON.stringify({ id, method, params }))
      }),
    close: () => ws.close(),
  }
}

if (!existsSync(join(appDir, 'out/main/index.js'))) {
  console.error('[app-smoke] no app build — run `npm run build` first')
  process.exit(1)
}

// Before anything boots: no BlackHole 16ch, no run (#65, 65.7).
try {
  requireTestAudioDevice(await listAudioOutputs())
} catch (err) {
  console.error(`[app-smoke] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

// The user's own instance (if any) must come through untouched.
const userLockfile = join(defaultAppSupportDir(), 'run', 'control.json')
const userBefore = await snapshotInstance(userLockfile)
/** The user's own engine store files: a hermetic run must never write them. */
const USER_STORE_FILES = ['state.json', 'presets.json'].map((name) =>
  join(defaultAppSupportDir(), name),
)
const userStoreStat = () =>
  Promise.all(
    USER_STORE_FILES.map((path) =>
      stat(path).then(
        (info) => `${path} ${info.size} B, mtime ${info.mtimeMs}`,
        () => `${path} absent`,
      ),
    ),
  ).then((lines) => lines.join('; '))
const userStoreBefore = await userStoreStat()
/**
 * This run's tag, in the name of the preset the presets scenario saves: a
 * hermetic instance that wrote the user's files would leave it there, whoever
 * else wrote them since (#41).
 */
const RUN_TAG = randomUUID().slice(0, 8)
/** The user's engine store files that hold this run's tag — must be none. */
const userStoreFilesWithTag = () =>
  Promise.all(
    USER_STORE_FILES.map((path) =>
      readFile(path, 'utf8').then(
        (text) => (text.includes(RUN_TAG) ? path : null),
        () => null,
      ),
    ),
  ).then((paths) => paths.filter((path) => path !== null))
console.log(
  userBefore.alive
    ? `[app-smoke] beside live user instance pid ${userBefore.pid} (${userLockfile})`
    : `[app-smoke] ${besideUserInstance(userBefore, userBefore).detail} — "beside a user instance" will be NOT EXERCISED`,
)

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
async function launch(instance, { autoBoot, storeDebounceMs, env }) {
  // A relaunch (the presets scenario) comes back into the same dir.
  instance.supportDir ??= await mkdtemp(join(tmpdir(), `usyn-app-smoke-${instance.label}-`))
  instance.paths = instancePaths(instance.supportDir)
  const launched = await launchInstance({
    supportDir: instance.supportDir,
    env: {
      ...process.env,
      USYN_NO_AUTOBOOT: autoBoot ? '0' : '1',
      // No cable watch: an iPad plugged in during the run must not raise its notice here.
      // The ipad-surface scenario passes its own stand-in.
      USYN_TEST_SURFACE_ADDRESS: 'none',
      ...(storeDebounceMs ? { USYN_STORE_DEBOUNCE_MS: String(storeDebounceMs) } : {}),
      ...env,
    },
    timeoutMs: LAUNCH_DEADLINE_MS,
  })
  const { child } = launched
  instance.child = child
  instance.port = launched.port
  // Electron opens its debug port before main runs; an instance that quits
  // after launch (e.g. lost its lock) must fail the connect, not hang it.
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

/**
 * Quit through app-instance.mjs's teardown — the run-app skill's: it records the
 * app, its process tree and pids.json's SC first, then SIGTERMs and waits until
 * every recorded pid is gone.
 */
async function teardownQuit(instance) {
  instance.app?.close()
  // The same budget a direct quit gets: the app's exit, then its SC's.
  const result = await teardownInstance(instance.supportDir, {
    appPid: instance.child.pid,
    deadlineMs: QUIT_DEADLINE_MS + SC_GONE_DEADLINE_MS,
  })
  const roles = result.recorded.map((entry) => entry.role)
  check(
    `${instance.label}: teardown — every recorded pid gone after the quit, none needed SIGKILL`,
    result.appPid === instance.child.pid &&
      result.leftovers.length === 0 &&
      result.killed.length === 0,
    `${result.recorded.length} recorded (${roles.join(', ')})${result.killed.length > 0 ? `; SIGKILLed ${result.killed.join(', ')}` : ''}${result.leftovers.length > 0 ? `; STILL ALIVE ${result.leftovers.map((entry) => entry.pid).join(', ')}` : ''}`,
  )
  return waitForExit(instance.child, QUIT_DEADLINE_MS)
}

/** The app's log (stdout + stderr) — complete once it has exited. */
function appLog(instance) {
  return readFile(instance.paths.logFile, 'utf8').catch(() => '(no app log)')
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
  check(`${label}: quit removed the hermetic lockfile`, !existsSync(instance.paths.lockfile))
  if (instance.scPids.size > 0) {
    const pids = [...instance.scPids.keys()]
    const survivors = await waitGone([...instance.scPids.values()])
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
}

/** Launch, drive (`body` may quit the app itself), tear down — failures reported, never thrown. */
async function scenario(label, opts, body) {
  const instance = { label, scPids: new Map(), exit: undefined }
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
  if (instance.child) {
    const exit = instance.exit ?? (await teardownQuit(instance))
    await checkTornDown(instance, exit)
    const cut = (await appLog(instance)).match(QUIT_CUT_SHORT)
    driveCheck(
      `${label}: the quit finished within the app's own deadline`,
      cut === null,
      cut?.[0] ?? '',
    )
  }
  if (failures > failuresBefore && instance.paths) {
    const log = await appLog(instance)
    console.log(`[app-smoke] ${label}: app log tail:\n${log.split('\n').slice(-20).join('\n')}`)
  }
  instances.delete(instance)
  if (instance.supportDir) await rm(instance.supportDir, { recursive: true, force: true })
}

/**
 * USYN_NO_AUTOBOOT=1: render, errors, screenshot, every driver command, the
 * launch guard and dialog dismissal, then flush-on-quit.
 */
async function drive(instance) {
  const { app, child, supportDir, paths } = instance

  const hermeticLock = await snapshotInstance(paths.lockfile)
  driveCheck(
    'drive: control lockfile is in the hermetic run dir, owned by this instance, and answers',
    hermeticLock.pid === child.pid && hermeticLock.answers,
    `pid ${hermeticLock.pid}, port ${hermeticLock.port}`,
  )
  driveCheck(
    `drive: hermetic control server leaves the user's port ${DEFAULT_CONTROL_PORT} alone`,
    hermeticLock.port !== null && hermeticLock.port !== DEFAULT_CONTROL_PORT,
    `listens on ${hermeticLock.port}`,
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
    'drive: instrument shell renders: 11 engines in the rail, knobs, keyboard strip',
    shell?.rail.length === 11 && shell.knobs > 0 && shell.keys > 0,
    JSON.stringify(shell),
  )

  await driveEngineChannel(instance)
  await driveSnapshotReload(instance)

  // The live panel (#27): knobs edit main and follow it (app-smoke-panel.mjs).
  phase = 'drive: live panel'
  const panelClient = await controlClient(paths.lockfile)
  try {
    for (const { label, ok, detail } of await driveLivePanel(app, panelClient)) {
      driveCheck(label, ok, detail)
    }
  } finally {
    panelClient.close()
  }

  // The preset bar (#30): save as, replace, save, delete, Init (app-smoke-presets.mjs).
  phase = 'drive: preset bar'
  const presetClient = await controlClient(paths.lockfile)
  try {
    for (const { label, ok, detail } of await drivePresetBar(app, presetClient)) {
      driveCheck(label, ok, detail)
    }
  } finally {
    presetClient.close()
  }

  // The roll bar (#142): Randomize, Back and a group lock (app-smoke-roll.mjs).
  phase = 'drive: roll bar'
  for (const { label, ok, detail } of await driveRollBar(app)) driveCheck(label, ok, detail)

  // The sample drop zone (#31), SC off: the remembered sample named, a drop refused inline,
  // a drop elsewhere ignored (app-smoke-samples.mjs).
  phase = 'drive: sample drop zone'
  for (const { label, ok, detail } of await driveSampleDropOff(app, instance.supportDir)) {
    driveCheck(label, ok, detail)
  }

  // The keyboard strip (#28), SC off: typing lights keys, labels, mouse, edges (app-smoke-strip.mjs).
  phase = 'drive: keyboard strip'
  for (const { label, ok, detail } of await driveStripOff(app)) {
    driveCheck(label, ok, detail)
  }

  // The live display slot (#38), SC off: hidden at 1280×800, shown idle at 1600×1000 (app-smoke-scope.mjs).
  phase = 'drive: display slot'
  for (const { label, ok, detail } of await driveScopeOff(app)) {
    driveCheck(label, ok, detail)
  }

  // The Bench view (#236), SC off: the chain, a connection, a snapshot, the patch files (app-smoke-bench.mjs).
  phase = 'drive: bench view'
  for (const { label, ok, detail } of await driveBenchOff(app)) {
    driveCheck(label, ok, detail)
  }

  // Settings' Engine view: the sliders, the performance view and the K2 grid fit 1280×800 (app-smoke-views.mjs).
  phase = 'drive: engine view'
  for (const { label, ok, detail } of await driveEngineViews(app)) {
    driveCheck(label, ok, detail)
  }

  // Web MIDI's real permission (#29), before any fake MIDI: granted, never SysEx.
  phase = 'drive: Web MIDI permission'
  for (const { label, ok, detail } of await driveMidiPermissions(app)) {
    driveCheck(label, ok, detail)
  }

  // The real MCP server in app mode (#25): its synth_* tools, mirrored by the page.
  phase = 'drive: MCP synth tools'
  for (const { label, ok, detail } of await driveMcpOff(app, supportDir)) {
    driveCheck(label, ok, detail)
  }

  phase = 'drive: second launch'
  const portFileBefore = await readFile(paths.portFile, 'utf8')
  const second = await launchInstance({ supportDir, timeoutMs: 5_000 }).then(
    (extra) => extra,
    (err) => err,
  )
  if (second && !(second instanceof Error)) second.child.kill('SIGKILL') // never expected
  driveCheck(
    'drive: a second launch into the live dir is refused, the first instance untouched',
    second instanceof InstanceBusyError &&
      second.message.includes(`pid ${child.pid}`) &&
      pidAlive(child.pid) &&
      (await readFile(paths.portFile, 'utf8')) === portFileBefore,
    second instanceof Error ? second.message : `launched pid ${second?.pid}`,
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

  // The preset bar at its widest — the Save-as field open with a refusal
  // showing — must not push the heading into a second line on any engine.
  const fitNaming = await app.eval(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const scrolls = []
    for (const item of document.querySelectorAll('.rail-item')) {
      item.click()
      await sleep(50)
      ;[...document.querySelectorAll('.preset-bar button')].find((el) => el.textContent === 'Save as…').click()
      await sleep(30)
      const input = document.querySelector('.preset-bar .preset-name')
      const factory = document.querySelector('.preset-select optgroup[label="Factory"] option').textContent
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, factory)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await sleep(30)
      input.form.requestSubmit()
      await sleep(50)
      const area = document.querySelector('.panel-area')
      const refused = document.querySelector('.preset-bar .preset-message[role="alert"]') !== null
      if (!refused || area.scrollHeight > area.clientHeight) {
        scrolls.push(item.innerText.trim().split('\\n')[0] + (refused ? ' +' + (area.scrollHeight - area.clientHeight) + 'px' : ' (no refusal shown)'))
      }
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await sleep(30)
    }
    document.querySelector('.rail-item')?.click()
    return scrolls
  })()`)
  driveCheck(
    'drive: with the Save-as field open and a refusal showing, every engine panel still fits 1280×800 without scrolling',
    Array.isArray(fitNaming) && fitNaming.length === 0,
    JSON.stringify(fitNaming),
  )

  // The performance strip (#60), SC off: the Arp pill's toggles reach main, a panel
  // opens and Esc closes it, typing still plays, and every engine fits with it (app-smoke-perform.mjs).
  phase = 'drive: performance strip'
  for (const { label, ok, detail } of await drivePerformOff(app)) driveCheck(label, ok, detail)

  // The mixer (#96), SC off: the rail's Mixer item, both tabs fitting, a mute, a fader
  // key, the inline slot editor, an assignment, macro learn, typing with it open, and the
  // engine panel's effects row (app-smoke-mixer.mjs).
  phase = 'drive: mixer'
  const mixerClient = await controlClient(paths.lockfile)
  try {
    for (const { label, ok, detail } of await driveMixerOff(app, mixerClient)) {
      driveCheck(label, ok, detail)
    }
  } finally {
    mixerClient.close()
  }

  // The Sequencer view (#137), SC off: the rail's item, the fit at both sizes, cells written
  // by real clicks, play from the strip's pill with the playhead moving, a mute, the bank, record
  // arm, a param lock in the inspector, typing with the view up (app-smoke-sequencer.mjs).
  phase = 'drive: sequencer'
  const sequencerClient = await controlClient(paths.lockfile)
  try {
    for (const { label, ok, detail } of await driveSequencerOff(app, sequencerClient)) {
      driveCheck(label, ok, detail)
    }
  } finally {
    sequencerClient.close()
  }

  // Scale shading on the keyboard strip (48.8, #64), SC off: main's scale shades the
  // out-of-scale keys and marks the root; lit keys still read; chromatic clears it (app-smoke-strip.mjs).
  phase = 'drive: strip scale shading'
  for (const { label, ok, detail } of await driveStripScale(app)) driveCheck(label, ok, detail)

  // The Cutoff knob under real keys, wheel and mouse (app-smoke-knob.mjs).
  phase = 'drive: knob'
  for (const { label, ok, detail } of await driveKnob(app)) driveCheck(label, ok, detail)

  // The envelope's dots under a real mouse (app-smoke-envelope.mjs, #114).
  phase = 'drive: envelope'
  for (const { label, ok, detail } of await driveEnvelope(app)) driveCheck(label, ok, detail)

  // The sample overview's marker under a real mouse (app-smoke-wave.mjs, #114).
  phase = 'drive: sample marker'
  for (const { label, ok, detail } of await driveWave(app)) driveCheck(label, ok, detail)

  phase = 'drive: dialog'
  const afterAlert = await app.eval('alert("app-smoke dialog"); "the renderer moved on"')
  const stillAnswers = await app.waitText(APP_TITLE, 2_000).then(
    () => true,
    () => false,
  )
  driveCheck(
    'drive: an alert() a command opens is dismissed and reported; the renderer still answers',
    afterAlert === 'the renderer moved on' &&
      JSON.stringify(app.dialogs) ===
        JSON.stringify([{ type: 'alert', message: 'app-smoke dialog' }]) &&
      stillAnswers,
    JSON.stringify(app.dialogs),
  )

  phase = 'drive: errors'
  const finalErrors = await app.errors()
  driveCheck(
    'drive: no renderer errors after driving',
    finalErrors?.length === 0,
    JSON.stringify(finalErrors),
  )

  // Flush-on-quit: change a setting, then quit before the writer's debounce fires —
  // a direct SIGTERM: app-instance's teardown records the process tree first,
  // which could outlast the debounce and make this check vacuous.
  phase = 'drive: set a setting, then quit at once'
  const settingsFile = join(supportDir, 'settings.json')
  const applied = await app.eval(
    `window.usyn.invoke('sc:setSettings', { qwertyOctave: ${FLUSH_OCTAVE} })`,
  )
  // Earlier clauses (the strip's octave steps) may have saved the file already:
  // only this change on disk means the debounce beat the quit.
  const writtenBeforeQuit =
    (await readFile(settingsFile, 'utf8').then(JSON.parse, () => null))?.qwertyOctave ===
    FLUSH_OCTAVE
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

/**
 * The engine command channel with SC off (knobs and engine choice need no SC):
 * renderer → main → renderer + WS, WS → main → renderer, and the preload's
 * channel allowlist. Leaves the subtractive engine active, as it started.
 */
async function driveEngineChannel(instance) {
  const { app, paths } = instance
  phase = 'drive: engine channel'
  const client = await controlClient(paths.lockfile)
  try {
    // What the page shows (#26 review): the rail's active engine and the panel's title.
    const shows = (label) => `${ACTIVE_RAIL_LABEL} === '${label}' && ${PANEL_TITLE} === '${label}'`
    const selected = await app.eval(`(async () => {
      const result = await window.usyn.invoke('sc:engine', { op: 'select', engine: 'fm' })
      const state = await window.usyn.invoke('sc:getState')
      return { answered: result.state.activeEngine, getState: state.activeEngine }
    })()`)
    const pageShows = await waitFor(app, shows('FM'), CALL_TIMEOUT_MS)
    const clientSaw = await until(
      () => client.eventsOf('engine').some((frame) => frame.data.state.activeEngine === 'fm'),
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'drive: sc:engine select (SC off) — main answers fm, getState and the page (rail + panel) show it, and a WS (MCP) client is sent it',
      selected?.answered === 'fm' && selected.getState === 'fm' && pageShows === true && clientSaw,
      `${JSON.stringify(selected)}, page ${pageShows}, WS ${clientSaw}`,
    )

    const fromMcp = await client.request('engine', { op: 'select', engine: 'additive' })
    const onAdditive = await waitFor(app, shows('Additive'), CALL_TIMEOUT_MS)
    const set = await client.request('setParams', { params: { 'fm.index': 7.5 } })
    await client.request('engine', { op: 'select', engine: 'fm' })
    const knob = await waitFor(
      app,
      `${shows('FM')} &&
        document.querySelector('.engine-panel [data-param="index"] .knob')?.getAttribute('aria-valuenow') === '7.5'`,
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'drive: a WS engine select and a namespaced setParams (the MCP path) show on the page: the rail and panel move to Additive, and FM’s Index knob reads 7.5',
      fromMcp.result?.state?.activeEngine === 'additive' &&
        onAdditive === true &&
        set.result?.applied?.['fm.index'] === 7.5 &&
        knob === true,
      `engine → ${JSON.stringify(fromMcp.result?.state?.activeEngine ?? fromMcp.error)}, page on Additive ${onAdditive}, setParams → ${JSON.stringify(set.result ?? set.error)}, FM Index knob 7.5 ${knob}`,
    )

    const guard = await app.eval(`(async () => {
      const refusal = (channel) =>
        window.usyn.invoke(channel).then(() => 'answered', (err) => String(err?.message ?? err))
      return {
        prefixed: await refusal('sc:nope'),
        inherited: await refusal('constructor'),
        path: window.usyn.pathForFile(new File(['x'], 'x.wav')),
      }
    })()`)
    driveCheck(
      'drive: the preload refuses channels outside its allowlist (sc:nope, constructor); pathForFile answers',
      /unknown IPC channel/.test(guard?.prefixed) &&
        /unknown IPC channel/.test(guard?.inherited) &&
        guard?.path === '',
      JSON.stringify(guard),
    )
  } finally {
    await app.eval(`window.usyn.invoke('sc:engine', { op: 'select', engine: 'subtractive' })`)
    client.close()
  }
}

/** The rail's active engine label, as a page expression. */
const ACTIVE_RAIL_LABEL = `document.querySelector('.rail-item[aria-current="true"] .rail-label')?.textContent`
/** The engine panel's title, as a page expression. */
const PANEL_TITLE = `document.querySelector('#engine-title')?.textContent`

/** Poll a page expression across a reload (an eval in a page going away throws): its value, or null. */
async function waitAcrossReload(app, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await app.eval(expression).catch(() => null)
    if (value) return value
    if (Date.now() >= deadline) return null
    await sleep(100)
  }
}

/**
 * A window mirrors main from a snapshot (#26): it subscribes, reads the
 * snapshot, then applies only newer events. A reload is a new window on a
 * running instrument: it must come back on the engine an MCP client selected
 * before it, though no event after the reload carries that — only the
 * snapshot can. Leaves the subtractive engine active, as it started.
 */
async function driveSnapshotReload(instance) {
  const { app, paths } = instance
  phase = 'drive: snapshot after a reload'
  const client = await controlClient(paths.lockfile)
  try {
    await client.request('engine', { op: 'select', engine: 'granular' })
    const before = await waitFor(
      app,
      `${ACTIVE_RAIL_LABEL} === 'Granular' && ${ACTIVE_RAIL_LABEL}`,
      CALL_TIMEOUT_MS,
    )
    await app.eval('window.__smokeOldPage = true; setTimeout(() => location.reload(), 0); true')
    const after = await waitAcrossReload(
      app,
      `window.__smokeOldPage !== true && document.querySelectorAll('.rail-item').length === 11 && (${ACTIVE_RAIL_LABEL} ?? 'none')`,
      CALL_TIMEOUT_MS,
    )
    const errors = await app.errors()
    driveCheck(
      'drive: a reloaded window starts from main’s snapshot — on the engine an MCP client selected before it, no renderer errors (#26)',
      before === 'Granular' && after === 'Granular' && errors?.length === 0,
      `rail before the reload ${JSON.stringify(before)}, after ${JSON.stringify(after)}, errors ${JSON.stringify(errors)}`,
    )
  } finally {
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    client.close()
  }
}

/**
 * Meter frames (20 Hz) re-render the meter bars and nothing else (#26): the
 * stores keep them out of the knob tree, so the render counts of the engine
 * panel, App and the Header (window.__usynRenders, counted per commit) stay put
 * while the bars' climbs.
 * The master is at −90 dB here, so the frames are silence: what is checked is
 * that each one reaches the bars, not how far they swing.
 */
async function driveMeters(instance) {
  const { app } = instance
  phase = 'auto-boot: meters re-render alone'
  const before = await app.eval('({ ...window.__usynRenders })')
  const after = await waitFor(
    app,
    `(() => {
      const renders = window.__usynRenders ?? {}
      return (renders.meters ?? 0) - ${before?.meters ?? 0} >= 20 ? { ...renders } : null
    })()`,
    CALL_TIMEOUT_MS,
  )
  const errors = await app.errors()
  driveCheck(
    'auto-boot: 20 Hz meter frames re-render the meter bars (20+ times) but never the engine panel, App or the Header; no renderer errors (#26, #27)',
    ['panel', 'app', 'header'].every((name) => (before?.[name] ?? 0) >= 1) &&
      after !== null &&
      after.panel === before.panel &&
      after.app === before.app &&
      after.header === before.header &&
      errors?.length === 0,
    `renders before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, errors ${JSON.stringify(errors)}`,
  )
}

/**
 * With SC up: one note over sc:engine becomes a voice — held, then gone after
 * scsynth's /n_end — in the renderer and a WS client alike; so does a tap (its
 * noteOn and noteOff sent together, so the release reaches scsynth before the
 * synth's first block) and a WS playNotes of a 1 ms note. The WS client gets
 * no meter frames while the renderer does (the broadcast allowlist). The master
 * sits at −90 dB, so nothing is heard.
 */
async function driveVoices(instance) {
  const { app, paths } = instance
  phase = 'auto-boot: voices'
  const client = await controlClient(paths.lockfile)
  try {
    await app.eval(`(async () => {
      await window.usyn.invoke('sc:setVolume', -90)
      window.__smokeVoices = []
      window.__smokeMeters = 0
      window.usyn.onEvent((e) => {
        if (e.kind === 'voices') __smokeVoices.push(e.voices.map((v) => v.note + ':' + v.state))
        if (e.kind === 'meter') __smokeMeters += 1
      })
    })()`)
    const started = await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 60, velocity: 64, source: 'smoke' }).then((r) => r.state.voices.map((v) => v.note + ':' + v.state))`,
    )
    const heldInRenderer = await waitFor(
      app,
      `__smokeVoices.some((set) => set.includes('60:held'))`,
      CALL_TIMEOUT_MS,
    )
    const voicesFrames = () => client.eventsOf('voices').map((frame) => frame.data.voices)
    const heldOverWs = await until(
      () => voicesFrames().some((set) => set.some((v) => v.note === 60 && v.state === 'held')),
      CALL_TIMEOUT_MS,
    )
    await app.eval(`window.usyn.invoke('sc:engine', { op: 'noteOff', note: 60, source: 'smoke' })`)
    // Released at once; gone only once scsynth's /n_end arrives, after the release.
    const endedInRenderer = await waitFor(
      app,
      `__smokeVoices.some((set) => set.includes('60:released')) && __smokeVoices.at(-1).length === 0`,
      CALL_TIMEOUT_MS,
    )
    const endedOverWs = await until(
      () =>
        voicesFrames().some((set) => set.some((v) => v.note === 60 && v.state === 'released')) &&
        voicesFrames().at(-1)?.length === 0,
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'auto-boot: a note sent over sc:engine is a voice — held, released, then gone after its /n_end — in the renderer and a WS (MCP) client',
      JSON.stringify(started) === '["60:held"]' &&
        heldInRenderer === true &&
        heldOverWs &&
        endedInRenderer === true &&
        endedOverWs,
      `answered ${JSON.stringify(started)}; renderer held ${heldInRenderer}, ended ${endedInRenderer}; WS held ${heldOverWs}, ended ${endedOverWs}`,
    )

    // A voice set holding `note` arrived after the marks, and the latest set is
    // empty — in the renderer and over the WS. A voice whose release beat its
    // synth's first block would stay 'released' for good (no /n_end ever).
    const marks = async () => ({
      renderer: await app.eval('__smokeVoices.length'),
      ws: voicesFrames().length,
    })
    const emptiedAfter = async (note, mark) => {
      const renderer = await waitFor(
        app,
        `(() => {
          const sets = __smokeVoices.slice(${mark.renderer})
          return sets.some((set) => set.some((v) => v.startsWith('${note}:'))) && sets.at(-1).length === 0
        })()`,
        CALL_TIMEOUT_MS,
      )
      const ws = await until(() => {
        const sets = voicesFrames().slice(mark.ws)
        return sets.some((set) => set.some((v) => v.note === note)) && sets.at(-1)?.length === 0
      }, CALL_TIMEOUT_MS)
      const listed = await app.eval(`window.usyn.invoke('sc:engine', { op: 'list' })`)
      return { renderer: renderer === true, ws, voices: listed?.state?.voices?.length ?? null }
    }

    // A tap: both invokes leave the renderer in one tick, so main sends the
    // /n_set gate 0 right behind the /s_new — before the synth's first block.
    const tapMark = await marks()
    const tapped = await app.eval(`(async () => {
      const on = window.usyn.invoke('sc:engine', { op: 'noteOn', note: 62, velocity: 64, source: 'smoke-tap' })
      const off = window.usyn.invoke('sc:engine', { op: 'noteOff', note: 62, source: 'smoke-tap' })
      const voices = (r) => r.state.voices.map((v) => v.note + ':' + v.state)
      return { on: voices(await on), off: voices(await off) }
    })()`)
    const tapEnded = await emptiedAfter(62, tapMark)
    driveCheck(
      'auto-boot: a tap over sc:engine (noteOn + noteOff in one tick) still ends — no voice left in main, the renderer or a WS (MCP) client',
      JSON.stringify(tapped?.on) === '["62:held"]' &&
        JSON.stringify(tapped?.off) === '["62:released"]' &&
        tapEnded.renderer &&
        tapEnded.ws &&
        tapEnded.voices === 0,
      `answered ${JSON.stringify(tapped)}; ${JSON.stringify(tapEnded)}`,
    )

    const blipMark = await marks()
    const blip = await client.request('engine', {
      op: 'playNotes',
      notes: [{ note: 64, velocity: 64, start: 0, duration: 0.001 }],
    })
    const blipEnded = await emptiedAfter(64, blipMark)
    driveCheck(
      'auto-boot: a WS (MCP) playNotes of a 1 ms note ends — no voice left in main, the renderer or the WS client',
      blip.result?.played?.notes === 1 &&
        blipEnded.renderer &&
        blipEnded.ws &&
        blipEnded.voices === 0,
      `played ${JSON.stringify(blip.result?.played ?? blip.error)}; ${JSON.stringify(blipEnded)}`,
    )

    const rendererMeters = await app.eval('__smokeMeters')
    const wsMeters = client.eventsOf('meter').length
    driveCheck(
      'auto-boot: meter frames reach the renderer but never the WS (MCP) client',
      rendererMeters > 0 && wsMeters === 0,
      `renderer ${rendererMeters}, WS ${wsMeters} (of ${client.events.length} WS event frames)`,
    )

    // The wavetable engine plays only once the rack has built this scsynth's
    // tables (/b_alloc + /b_gen) over the session's buffer commands; until
    // then, or if that install failed, the rack lists it as unavailable.
    const listUnavailable = `window.usyn.invoke('sc:engine', { op: 'list' }).then((r) => JSON.stringify(r.state.unavailable))`
    const tablesBuilt = await waitFor(
      app,
      `${listUnavailable}.then((u) => ('wavetable' in JSON.parse(u) ? null : u))`,
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'auto-boot: the wavetable engine is playable — the app built its tables over the session’s buffer commands',
      tablesBuilt !== null,
      `unavailable ${tablesBuilt ?? (await app.eval(listUnavailable).catch((err) => String(err)))}`,
    )

    // The sampler plays once the rack has copied SuperCollider's bundled
    // a11wlk01.wav into the session's audio dir (scsynth reads nothing outside
    // it, #37) and loaded the copy into a buffer.
    const listSample = `window.usyn.invoke('sc:engine', { op: 'list' }).then((r) => JSON.stringify({ unavailable: r.state.unavailable.sampler ?? null, sample: r.state.samples.sampler ?? null }))`
    const sampled = await waitFor(
      app,
      `${listSample}.then((s) => (JSON.parse(s).sample ? s : null))`,
      CALL_TIMEOUT_MS,
    )
    const sample = sampled === null ? null : JSON.parse(sampled)
    const copies = await readdir(join(instance.supportDir, 'audio', 'samples')).catch(() => [])
    driveCheck(
      'auto-boot: the sampler is playable — the app loaded the default sample from a copy in its audio dir',
      sample?.unavailable === null &&
        sample.sample.isDefault === true &&
        sample.sample.name === 'a11wlk01.wav' &&
        sample.sample.frames > 0 &&
        copies.some((name) => /^[0-9a-f]{64}\.wav$/.test(name)),
      `sampler ${sampled ?? (await app.eval(listSample).catch((err) => String(err)))}; copies ${JSON.stringify(copies)}`,
    )

    // Granular gets the same default sample once its SynthDef is installed (#24),
    // in a buffer of its own: the sampler's is never shared.
    const listGrains = `window.usyn.invoke('sc:engine', { op: 'list' }).then((r) => JSON.stringify({ unavailable: r.state.unavailable.granular ?? null, sample: r.state.samples.granular ?? null, samplerBuf: r.state.samples.sampler?.bufnum ?? null }))`
    const grained = await waitFor(
      app,
      `${listGrains}.then((s) => (JSON.parse(s).sample ? s : null))`,
      CALL_TIMEOUT_MS,
    )
    const grains = grained === null ? null : JSON.parse(grained)
    driveCheck(
      'auto-boot: the granular engine is playable — the app loaded the default sample into its own buffer (#24)',
      grains?.unavailable === null &&
        grains.sample.isDefault === true &&
        grains.sample.name === 'a11wlk01.wav' &&
        grains.sample.frames > 0 &&
        grains.sample.bufnum !== grains.samplerBuf,
      `granular ${grained ?? (await app.eval(listGrains).catch((err) => String(err)))}`,
    )
  } finally {
    await app.eval(`window.usyn.invoke('sc:engine', { op: 'allNotesOff' })`).catch(() => {})
    client.close()
  }
}

/** A WS voices frame's typing voices, as `engine:note:state`. */
function typingVoices(frame) {
  return frame.data.voices
    .filter((voice) => voice.source === TYPING_SOURCE)
    .map((voice) => `${voice.engine}:${voice.note}:${voice.state}`)
}

/** Whether a voices frame holds a typing voice on `note`, in any state. */
function holdsTypingNote(frame, note) {
  return typingVoices(frame).some((voice) => voice.split(':')[1] === String(note))
}

/**
 * Musical typing with SC up (the master is still at −90 dB: nothing is heard),
 * through the real keyboard path — CDP key events into the window — and seen
 * as the rack reports it to a WS (MCP) client: a key down is a held `typing`
 * voice and its key up ends it; ⌘ going down releases a key still held; X / Z
 * move the octave (the strip and the saved setting follow); the rail's engine
 * is the one typing plays, whether the rail or the MCP selected it; the window
 * losing focus or the page going hidden releases a key still held; and the
 * Code drawer opens without taking focus
 * (keys keep playing), its editor types instead of playing, Esc leaves the
 * editor (keys play again) and a second Esc closes the drawer.
 */
async function driveTyping(instance) {
  const { app, paths } = instance
  phase = 'auto-boot: musical typing'
  const client = await controlClient(paths.lockfile)
  const frames = () => client.eventsOf('voices')
  const mark = () => frames().length
  /** A typing voice `entry` (engine:note:state) was reported after `from`. */
  const sawVoice = (entry, from) =>
    until(
      () =>
        frames()
          .slice(from)
          .some((frame) => typingVoices(frame).includes(entry)),
      CALL_TIMEOUT_MS,
    )
  /** After `from`, a frame held `note`, and the latest frame holds no typing voice at all. */
  const typingEnded = (note, from) =>
    until(() => {
      const later = frames().slice(from)
      return (
        later.some((frame) => holdsTypingNote(frame, note)) &&
        typingVoices(later.at(-1)).length === 0
      )
    }, CALL_TIMEOUT_MS)
  /** Down: a held voice; up: gone after its /n_end. */
  const playKey = async (code, entry) => {
    const from = mark()
    await app.key(code, 'down')
    const held = await sawVoice(entry, from)
    await app.key(code, 'up')
    const ended = await typingEnded(Number(entry.split(':')[1]), from)
    return { held, ended }
  }
  const focused = () =>
    app.eval(`(() => {
      const el = document.activeElement
      if (!el) return null
      const tag = el.tagName.toLowerCase()
      if (el.id) return tag + '#' + el.id
      if (tag === 'button') return 'button "' + el.textContent.trim() + '"'
      return el.className ? tag + '.' + String(el.className).split(' ')[0] : tag
    })()`)
  const drawerIs = (open) =>
    waitFor(
      app,
      `document.querySelector('.code-drawer')?.dataset.open === '${open}'`,
      CALL_TIMEOUT_MS,
    )
  const savedOctave = () =>
    app.eval(`window.usyn.invoke('sc:getSettings').then((settings) => settings.qwertyOctave)`)
  const activeEngineIs = (engine) =>
    waitFor(
      app,
      `window.usyn.invoke('sc:getState').then((state) => state.activeEngine === '${engine}')`,
      CALL_TIMEOUT_MS,
    )
  /** The rail marks `label` as the active engine. */
  const railShows = (label) =>
    waitFor(
      app,
      `document.querySelector('.rail-item[aria-current="true"] .rail-label')?.textContent === '${label}'`,
      CALL_TIMEOUT_MS,
    )

  try {
    const keyA = await playKey('KeyA', 'subtractive:60:held')
    driveCheck(
      'auto-boot: key KeyA down starts a typing note (C4 held, in the voices event) and up stops it',
      keyA.held && keyA.ended,
      JSON.stringify(keyA),
    )

    let from = mark()
    await app.key('KeyS', 'down')
    const sHeld = await sawVoice('subtractive:62:held', from)
    await app.key('MetaLeft', 'down') // macOS drops keyups while ⌘ is held
    const sReleased = await typingEnded(62, from)
    await app.key('MetaLeft', 'up')
    await app.key('KeyS', 'up')
    driveCheck(
      'auto-boot: ⌘ going down releases a typing key still held — before its keyup',
      sHeld && sReleased,
      JSON.stringify({ held: sHeld, releasedBeforeKeyup: sReleased }),
    )

    await app.key('KeyX', 'press')
    const raised = await playKey('KeyA', 'subtractive:72:held')
    const savedUp = await savedOctave()
    const label = await app.eval(
      `document.querySelector('.keyboard-strip .stepper-value')?.textContent ?? null`,
    )
    await app.key('KeyZ', 'press')
    const savedBack = await savedOctave()
    driveCheck(
      'auto-boot: X moves typing up an octave (A plays C5, the strip reads C5, the setting is saved); Z moves it back',
      raised.held && raised.ended && savedUp === 5 && label === 'C5' && savedBack === 4,
      JSON.stringify({ ...raised, savedUp, label, savedBack }),
    )

    phase = 'auto-boot: musical typing — rail'
    await app.clickText('Physical')
    const selected = (await activeEngineIs('physical')) && (await railShows('Physical'))
    from = mark()
    await app.key('KeyD', 'down')
    const onPhysical = await sawVoice('physical:64:held', from)
    await app.key('KeyD', 'up')
    const physicalEnded = await typingEnded(64, from)
    driveCheck(
      'auto-boot: a rail click selects the engine in main and typing plays it (Physical)',
      selected === true && onPhysical && physicalEnded,
      JSON.stringify({ selected, onPhysical, ended: physicalEnded }),
    )

    // The other way round: an MCP select moves the rail, and typing plays what it shows.
    const mcpSelect = await client.request('engine', { op: 'select', engine: 'subtractive' })
    const railFollowed = await railShows('Subtractive')
    from = mark()
    await app.key('KeyD', 'down')
    const onSubtractive = await sawVoice('subtractive:64:held', from)
    await app.key('KeyD', 'up')
    const subtractiveEnded = await typingEnded(64, from)
    driveCheck(
      'auto-boot: an MCP (WS) select moves the rail back to Subtractive, and typing plays it',
      mcpSelect.result?.state?.activeEngine === 'subtractive' &&
        railFollowed === true &&
        onSubtractive &&
        subtractiveEnded,
      JSON.stringify({ railFollowed, onSubtractive, ended: subtractiveEnded }),
    )

    phase = 'auto-boot: musical typing — blur / hidden'
    from = mark()
    await app.key('KeyJ', 'down')
    const jHeld = await sawVoice('subtractive:71:held', from)
    await app.eval(`window.dispatchEvent(new Event('blur'))`)
    const blurReleased = await typingEnded(71, from)
    await app.key('KeyJ', 'up')
    driveCheck(
      'auto-boot: the window losing focus (blur) releases a typing key still held — before its keyup',
      jHeld && blurReleased,
      JSON.stringify({ held: jHeld, releasedBeforeKeyup: blurReleased }),
    )

    from = mark()
    await app.key('KeyK', 'down')
    const kHeld = await sawVoice('subtractive:72:held', from)
    // Chromium fires visibilitychange at the document (it bubbles to the window).
    await app.eval(`(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      delete document.visibilityState
      return document.visibilityState
    })()`)
    const hiddenReleased = await typingEnded(72, from)
    await app.key('KeyK', 'up')
    driveCheck(
      'auto-boot: the page going hidden (visibilitychange) releases a typing key still held — before its keyup',
      kHeld && hiddenReleased,
      JSON.stringify({ held: kHeld, releasedBeforeKeyup: hiddenReleased }),
    )

    phase = 'auto-boot: musical typing — Code drawer'
    await app.clickText('Code')
    const opened = await drawerIs(true)
    const focusOnOpen = await focused()
    const whileOpen = await playKey('KeyF', 'subtractive:65:held')
    driveCheck(
      'auto-boot: the Code drawer opens without taking focus — keys keep playing notes',
      opened === true && focusOnOpen !== 'textarea#eval-input' && whileOpen.held && whileOpen.ended,
      JSON.stringify({ opened, focus: focusOnOpen, ...whileOpen }),
    )

    await app.clickText('SuperCollider code') // the editor's label: a real click into it
    const focusInEditor = await focused()
    from = mark()
    await app.key('KeyG', 'press')
    // A marker note sent after G's keydown: once the rack reports it, G had its chance.
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 40, velocity: 1, source: '${TYPING_SOURCE}' })`,
    )
    const markerSeen = await sawVoice('subtractive:40:held', from)
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'releaseSource', source: '${TYPING_SOURCE}' })`,
    )
    const gPlayed = frames()
      .slice(from)
      .some((frame) => holdsTypingNote(frame, 67))
    const typed = await app.eval(`document.getElementById('eval-input')?.value ?? null`)
    driveCheck(
      'auto-boot: in the editor a key types instead of playing (G types "g", no note)',
      focusInEditor === 'textarea#eval-input' && markerSeen && !gPlayed && typed === 'g',
      JSON.stringify({ focus: focusInEditor, markerSeen, gPlayed, typed }),
    )

    await app.key('Escape', 'press')
    const focusAfterEsc = await focused()
    const stillOpen = await drawerIs(true)
    const afterEsc = await playKey('KeyH', 'subtractive:69:held')
    driveCheck(
      'auto-boot: Esc leaves the editor with the drawer still open — keys play again',
      focusAfterEsc !== 'textarea#eval-input' &&
        stillOpen === true &&
        afterEsc.held &&
        afterEsc.ended,
      JSON.stringify({ focus: focusAfterEsc, open: stillOpen, ...afterEsc }),
    )

    await app.key('Escape', 'press')
    const closed = await drawerIs(false)
    const focusAfterClose = await focused()
    driveCheck(
      'auto-boot: a second Esc (focus outside the editor) closes the drawer, focus back on the Code button',
      closed === true && focusAfterClose === 'button "Code"',
      JSON.stringify({ closed, focus: focusAfterClose }),
    )

    // The preset bar's Save-as name field (#30): letters type the name and
    // never play — not the note keys, not Z / X — and Esc gives the keys back.
    phase = 'auto-boot: musical typing — preset name field'
    await clickBarButton(instance.app, 'Save as…', CALL_TIMEOUT_MS)
    const fieldFocused = await waitFor(
      app,
      `document.activeElement === ${NAME_FIELD}`,
      CALL_TIMEOUT_MS,
    )
    from = mark()
    for (const code of ['KeyA', 'KeyS', 'KeyD', 'KeyZ', 'KeyX']) await app.key(code, 'press')
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 40, velocity: 1, source: '${TYPING_SOURCE}' })`,
    )
    const fieldMarker = await sawVoice('subtractive:40:held', from)
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'releaseSource', source: '${TYPING_SOURCE}' })`,
    )
    const fieldPlayed = frames()
      .slice(from)
      .flatMap(typingVoices)
      .filter((voice) => !voice.startsWith('subtractive:40:'))
    const nameTyped = await app.eval(`${NAME_FIELD}?.value ?? null`)
    const octaveKept = await savedOctave()
    driveCheck(
      'auto-boot: in the preset name field A S D Z X type "asdzx" and play nothing (no typing voice, octave stays 4)',
      fieldFocused &&
        fieldMarker &&
        fieldPlayed.length === 0 &&
        nameTyped === 'asdzx' &&
        octaveKept === 4,
      JSON.stringify({ fieldFocused, fieldMarker, played: fieldPlayed, nameTyped, octaveKept }),
    )
    await app.key('Escape', 'press')
    const fieldClosed = await waitFor(app, `${NAME_FIELD} === null`, CALL_TIMEOUT_MS)
    const focusAfterField = await focused()
    const playsAfterField = await playKey('KeyA', 'subtractive:60:held')
    const nothingSaved = await app.eval(
      `window.usyn.invoke('sc:getSnapshot').then((s) => s.engine.userPresets.subtractive.length === 0)`,
    )
    driveCheck(
      'auto-boot: Esc closes the name field without saving; focus back on the page and A plays again',
      fieldClosed &&
        focusAfterField === 'body' &&
        playsAfterField.held &&
        playsAfterField.ended &&
        nothingSaved,
      JSON.stringify({ fieldClosed, focus: focusAfterField, ...playsAfterField, nothingSaved }),
    )
  } finally {
    await app.eval(`window.usyn.invoke('sc:engine', { op: 'allNotesOff' })`).catch(() => {})
    client.close()
  }
}

/**
 * The renderer crashes while a key is held: no keyup will ever come, so main
 * must release the renderer's notes itself (render-process-gone). Seen from a
 * WS (MCP) client — the renderer is gone.
 */
async function driveRendererCrash(instance) {
  const { app, paths } = instance
  phase = 'auto-boot: renderer crash'
  const client = await controlClient(paths.lockfile)
  try {
    const frames = () => client.eventsOf('voices')
    // A MIDI input holds the pedal down and the bend off-centre: main must reset both (#29).
    const pedalHeld = await holdPedalForCrash(app, client)
    // Then the MIDI wheel back at centre and the typed bend key 2 held (#163): the only
    // off-centre bend at the crash is typing's, so the reset shows main tracked it.
    const midiCentred = await centreMidiBendForCrash(app, client)
    await app.key('Digit2', 'down')
    const typedBend =
      midiCentred &&
      (await until(
        async () => (await client.request('engine', { op: 'list' })).result?.state?.bend === 1,
        CALL_TIMEOUT_MS,
      ))
    await app.key('KeyJ', 'down')
    const held = await until(
      () => frames().some((frame) => typingVoices(frame).includes('subtractive:71:held')),
      CALL_TIMEOUT_MS,
    )
    const crashAt = frames().length
    const crashed = await app.crashRenderer(CALL_TIMEOUT_MS)
    const released = await until(() => {
      const later = frames().slice(crashAt)
      return later.length > 0 && typingVoices(later.at(-1)).length === 0
    }, CALL_TIMEOUT_MS)
    driveCheck(
      'auto-boot: the renderer crashes holding a key — main releases its typing note (render-process-gone), seen by a WS (MCP) client',
      held && crashed && released,
      JSON.stringify({
        held,
        crashed,
        released,
        framesAfter: frames().length - crashAt,
        typingAtEnd: frames().length > 0 ? typingVoices(frames().at(-1)) : [],
      }),
    )
    const pedal = await pedalResetAfterCrash(client)
    driveCheck(
      'auto-boot: the renderer crashes with a MIDI pedal down and the bend off-centre by the typed 2 key alone (the MIDI wheel moved and back at centre) — main lifts the pedal and centres the bend (render-process-gone, #29, #163)',
      pedalHeld && typedBend && crashed && pedal.reset,
      JSON.stringify({ pedalHeld, typedBend, crashed, ...pedal }),
    )

    // The window comes back (#33): main reloads it, and the new page mirrors
    // main from its snapshot — the live session, and the events after it.
    phase = 'auto-boot: renderer crash recovery'
    instance.app.close()
    instance.app = null
    const back = await connectApp({ port: instance.port, callTimeoutMs: CALL_TIMEOUT_MS }).catch(
      (err) => err,
    )
    if (back instanceof Error) {
      driveCheck('auto-boot: after the crash main reloads the window', false, back.message)
      return
    }
    instance.app = back
    // Main logs, as the new page starts loading (did-start-navigation), what it held
    // back from the dead frame since render-process-gone — and what it sent there anyway.
    let backLine = null
    for (const deadline = Date.now() + CALL_TIMEOUT_MS; backLine === null; await sleep(25)) {
      backLine = [...(await appLog(instance)).matchAll(RENDERER_BACK_LINE)].at(-1) ?? null
      if (Date.now() >= deadline) break
    }
    // Not "some held back": main's reload starts the navigation at once, so the
    // window between the two is often too short for any event to land in it.
    const sentWhileGone = backLine ? Number(backLine[2]) : null
    driveCheck(
      'auto-boot: between the crash (render-process-gone) and the new page (did-start-navigation) main sent the dead frame nothing (#33 review)',
      sentWhileGone === 0,
      backLine ? backLine[0] : 'no "the window\'s page is back" line in the app log',
    )
    const page = await back.waitText(APP_TITLE, CALL_TIMEOUT_MS).catch(() => null)
    const pill = await waitFor(
      back,
      `${SESSION_STATE} === 'ready' && document.querySelector('.session-pill').textContent.trim()`,
      CALL_TIMEOUT_MS,
    )
    // Main sends again: an engine select over the WS (the MCP's path) shows on the
    // reloaded page, and so do the meter frames.
    await client.request('engine', { op: 'select', engine: 'fm' })
    const followed = await waitFor(back, `${PANEL_TITLE} === 'FM'`, CALL_TIMEOUT_MS)
    const metersFrom = (await back.eval('window.__usynRenders?.meters')) ?? 0
    const metered = await waitFor(
      back,
      `(window.__usynRenders?.meters ?? 0) - ${metersFrom} >= 5`,
      CALL_TIMEOUT_MS,
    )
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    const errors = await back.errors()
    driveCheck(
      'auto-boot: after the crash main reloads the window — the page is back on the live session (Ready) and main sends to it again: a WS engine select and meter frames show (#33)',
      page !== null &&
        pill === READY_LABEL &&
        followed === true &&
        metered === true &&
        errors?.length === 0,
      JSON.stringify({ page, pill, followed, metered, errors }),
    )
  } finally {
    client.close()
  }
}

/**
 * The arp (#56), SC up: with the arp on (up, 1/8, 2 octaves), typing a C-E-G
 * chord with real keys lights the steps on the strip one after another. The
 * typed keys light the moment they go down, so the steps are read in the
 * octave above them, which no key holds: C, E and G there must light in turn.
 * Once the keys are up the arp stops, and nothing stays lit.
 */
async function driveArp(instance) {
  const { app } = instance
  phase = 'auto-boot: arp'
  await app.eval(`window.usyn.invoke('sc:engine', { op: 'select', engine: 'subtractive' })`)
  const octave = await app.eval(`window.usyn.invoke('sc:getSettings').then((s) => s.qwertyOctave)`)
  const low = (Number(octave) + 1) * 12
  const upper = [low + 12, low + 16, low + 19]
  const settings = await app.eval(
    `window.usyn.invoke('sc:setArp', { on: true, mode: 'up', octaves: 2, division: '1/8', gate: 0.9 })`,
  )
  const LIT = `[...document.querySelectorAll('.keyboard-strip .key')].flatMap((key) => key.dataset.state === 'held' ? [Number(key.dataset.midi)] : [])`
  const DOT = `[...document.querySelectorAll('.perform-strip .ps-step')].findIndex((dot) => dot.dataset.lit === 'true')`
  /** The upper-octave step lit in each sample, in order, repeats collapsed. */
  const steps = []
  /** The performance strip's lit step dot in each sample (#60), repeats collapsed. */
  const dots = []
  const keys = ['KeyA', 'KeyD', 'KeyG']
  try {
    for (const code of keys) await app.key(code, 'down')
    const deadline = Date.now() + 3_500
    while (Date.now() < deadline) {
      const lit = (await app.eval(LIT)) ?? []
      const step = upper.find((note) => lit.includes(note))
      if (step !== undefined && steps.at(-1) !== step) steps.push(step)
      const dot = await app.eval(DOT)
      if (typeof dot === 'number' && dot >= 0 && dots.at(-1) !== dot) dots.push(dot)
      await sleep(15)
    }
  } finally {
    for (const code of keys) await app.key(code, 'up').catch(() => {})
  }
  const inTurn = steps.some(
    (note, i) => note === upper[0] && steps[i + 1] === upper[1] && steps[i + 2] === upper[2],
  )
  const cleared = await waitFor(app, `(${LIT}).length === 0`, CALL_TIMEOUT_MS)
  await app.eval(`window.usyn.invoke('sc:setArp', { on: false })`)
  driveCheck(
    'auto-boot: typing a C-E-G chord with the arp on (up, 1/8, 2 octaves) lights the upper C, E and G on the strip in turn, and nothing stays lit after the keys are up (#56)',
    settings?.on === true && inTurn && cleared === true,
    `arp ${JSON.stringify(settings)}, upper steps lit in order ${JSON.stringify(steps)}, cleared ${cleared}`,
  )
  // The strip's step window moves one dot on per step, from the voices event (#60, 47.10).
  const advancing =
    dots.length >= 4 && dots.every((dot, i) => i === 0 || dot === (dots[i - 1] + 1) % 8)
  const dark = await waitFor(app, `(${DOT}) === -1`, CALL_TIMEOUT_MS)
  driveCheck(
    'auto-boot: the performance strip lights its step dots one after another while the arp plays, and none once it stops (#60)',
    advancing && dark === true,
    `dots lit in order ${JSON.stringify(dots)}, dark after ${dark}`,
  )
}

/** The keyboard strip's key for a MIDI note (the strip draws C2 = 36 upward), as a page expression. */
const STRIP_KEY = (note) => `document.querySelectorAll('.keyboard-strip .key')[${note - 36}]`
/** The rail row for an engine label, as a page expression. */
const RAIL_ITEM = (label) =>
  `[...document.querySelectorAll('.rail-item')].find((el) => el.querySelector('.rail-label')?.textContent === '${label}')`
const SESSION_STATE = `document.querySelector('.session-pill')?.dataset.state`
/** The Code button's unread count as drawn (the badge's visible part), or null with no badge. */
const CODE_BADGE = `(document.querySelector('.header .badge [aria-hidden="true"]')?.textContent ?? null)`

/**
 * The live header and panel with SC up (#27), all read off the page: a held
 * note lights its key; switching engines while it sounds dots the old engine
 * in the rail until the voice ends; an sclang error badges the Code button
 * until the drawer opens; and a knob turned while SC is off (quit from the
 * header) stays on the knob and in main across a boot from the header. The
 * reboot's SC joins what teardown checks, and the master goes back to −90 dB.
 */
async function driveLiveSession(instance) {
  const { app, paths } = instance
  const client = await controlClient(paths.lockfile)
  try {
    phase = 'auto-boot: live keys and ringing dot'
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 60, velocity: 64, source: 'smoke-live' })`,
    )
    const lit = await waitFor(app, `${STRIP_KEY(60)}?.dataset.state === 'held'`, CALL_TIMEOUT_MS)
    await client.request('engine', { op: 'select', engine: 'fm' })
    const dotted = await waitFor(
      app,
      `!!${RAIL_ITEM('Subtractive')}?.querySelector('.ringing-dot') && !${RAIL_ITEM('FM')}?.querySelector('.ringing-dot')`,
      CALL_TIMEOUT_MS,
    )
    // The rail's own readout of it (#207): the sounding engine's voice count and level, no other's.
    const railSounding = await waitFor(
      app,
      `(() => {
        const sub = ${RAIL_ITEM('Subtractive')}
        const fm = ${RAIL_ITEM('FM')}
        const fill = sub?.querySelector('.rail-meter-fill')
        const level = fill ? new DOMMatrixReadOnly(getComputedStyle(fill).transform).a : 0
        return sub?.querySelector('.rail-voices')?.textContent === '1' &&
          sub.querySelector('.rail-meter')?.dataset.on === 'true' && level > 0.05 &&
          !fm?.querySelector('.rail-voices') && fm?.querySelector('.rail-meter')?.dataset.on === 'false'
          ? { level, row: Math.round(sub.getBoundingClientRect().height) } : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOff', note: 60, source: 'smoke-live' })`,
    )
    const cleared = await waitFor(
      app,
      `${STRIP_KEY(60)}?.dataset.state === undefined && !${RAIL_ITEM('Subtractive')}?.querySelector('.ringing-dot')`,
      CALL_TIMEOUT_MS,
    )
    const railQuiet = await waitFor(
      app,
      `!${RAIL_ITEM('Subtractive')}?.querySelector('.rail-voices') && ${RAIL_ITEM('Subtractive')}?.querySelector('.rail-meter')?.dataset.on === 'false'`,
      CALL_TIMEOUT_MS,
    )
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    driveCheck(
      "auto-boot: the rail shows the sounding engine's voice count and level and no other's, in a row that kept its height; both go once the voice ends (#207)",
      railSounding !== null &&
        railSounding !== false &&
        railSounding.row === 38 &&
        railQuiet === true,
      `sounding ${JSON.stringify(railSounding)}, quiet ${railQuiet}`,
    )
    driveCheck(
      'auto-boot: a held note lights its key; an engine switch while it sounds dots the old engine in the rail; both clear once the voice ends (#27)',
      lit === true && dotted === true && cleared === true,
      `lit ${lit}, ringing dot ${dotted}, cleared ${cleared}`,
    )

    phase = 'auto-boot: modulation ring on an engine knob'
    // #214: an LFO assigned to Pulse Width rings the panel's Pulse Width knob beside the wheel's own ring on Cutoff; unassigned, it goes.
    const PW_RING = `document.querySelector('.engine-panel [data-param="pw"] .knob-mod-reach')`
    const ringBefore = await app.eval(`${PW_RING} !== null`)
    const ringsBefore = await app.eval(
      `document.querySelectorAll('.engine-panel .knob-mod-reach').length`,
    )
    const assigned = await client.request('mod', {
      action: 'set',
      assign: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'subtractive', param: 'pw' },
          depth: 0.3,
        },
      ],
    })
    const ringed = await waitFor(app, `${PW_RING} !== null`, CALL_TIMEOUT_MS)
    const otherRings = await app.eval(
      `document.querySelectorAll('.engine-panel .knob-mod-reach').length`,
    )
    await client.request('mod', {
      action: 'set',
      unassign: [{ kind: 'param', engine: 'subtractive', param: 'pw' }],
    })
    const unringed = await waitFor(app, `${PW_RING} === null`, CALL_TIMEOUT_MS)
    driveCheck(
      "auto-boot: an LFO assigned to Pulse Width rings the engine panel's Pulse Width knob and no other; unassigned, the ring goes (#214)",
      ringBefore === false &&
        ringed === true &&
        otherRings === ringsBefore + 1 &&
        unringed === true,
      `before ${ringBefore}, assign ${JSON.stringify(assigned?.error ?? 'ok')}, ringed ${ringed}, rings ${ringsBefore} → ${otherRings}, unringed ${unringed}`,
    )

    phase = 'auto-boot: knob extras'
    // #213, #215: a typed value, the changed dot and its way back, a source picked on the knob.
    const PARAM = (id) => `document.querySelector('.engine-panel [data-param="${id}"]')`
    const cutoffNow = () =>
      app.eval(`Number(${PARAM('cutoff')}.querySelector('.knob').getAttribute('aria-valuenow'))`)
    const cutoffBefore = await cutoffNow()
    await app.eval(`${PARAM('cutoff')}.querySelector('.param-value').click()`)
    const field = await waitFor(
      app,
      `${PARAM('cutoff')}.querySelector('.param-input') !== null`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`(() => {
      const input = ${PARAM('cutoff')}.querySelector('.param-input')
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(input, '1k')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })()`)
    const typed = await waitFor(
      app,
      `Number(${PARAM('cutoff')}.querySelector('.knob').getAttribute('aria-valuenow')) === 1000 && ${PARAM('cutoff')}.querySelector('.param-input') === null && ${PARAM('cutoff')}.dataset.changed === 'true' && ${PARAM('cutoff')}.querySelector('.param-changed') !== null`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`${PARAM('cutoff')}.querySelector('.param-changed').click()`)
    const backToPreset = await waitFor(
      app,
      `Number(${PARAM('cutoff')}.querySelector('.knob').getAttribute('aria-valuenow')) === ${cutoffBefore} && ${PARAM('cutoff')}.dataset.changed === undefined`,
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'auto-boot: a click on Cutoff\'s value opens a field, "1k" + Enter sets 1000 Hz and marks the knob changed; a click on the dot takes it back to the preset\'s value (#213)',
      field === true && typed === true && backToPreset === true,
      `before ${cutoffBefore}, field ${field}, typed ${typed} (now ${await cutoffNow()}), back ${backToPreset}`,
    )

    const openMenu = (id) =>
      app.eval(`(() => {
        ${PARAM(id)}.querySelector('.knob').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        return true
      })()`)
    const PW_RING2 = `${PARAM('pw')}.querySelector('.knob-mod-reach')`
    await openMenu('pw')
    const menuItems = await waitFor(
      app,
      `(() => {
        const menu = ${PARAM('pw')}.querySelector('.knob-menu')
        return menu ? { actions: [...menu.querySelectorAll('[data-action]')].map((el) => el.dataset.action), chips: menu.querySelectorAll('.knob-menu-chip').length } : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`${PARAM('pw')}.querySelector('.knob-menu-chip[data-source="L2"]').click()`)
    const sourced = await waitFor(
      app,
      `${PW_RING2} !== null && ${PARAM('pw')}.querySelector('.knob-menu') === null`,
      CALL_TIMEOUT_MS,
    )
    await openMenu('pw')
    const chipOn = await waitFor(
      app,
      `${PARAM('pw')}.querySelector('.knob-menu-chip[data-source="L2"]')?.dataset.on === 'true'`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`${PARAM('pw')}.querySelector('.knob-menu-chip[data-source="L2"]').click()`)
    const unsourced = await waitFor(app, `${PW_RING2} === null`, CALL_TIMEOUT_MS)
    driveCheck(
      "auto-boot: a knob's menu offers its value items and the thirteen modulation sources; LFO 2 picked on Pulse Width rings the knob, picked again it is removed (#213, #215)",
      menuItems !== null &&
        menuItems.chips === 13 &&
        ['type', 'copy', 'learn'].every((action) => menuItems.actions.includes(action)) &&
        sourced === true &&
        chipOn === true &&
        unsourced === true,
      `menu ${JSON.stringify(menuItems)}, sourced ${sourced}, chip on ${chipOn}, removed ${unsourced}`,
    )

    phase = 'auto-boot: record button'
    // #210: a 10 s take from the header's button, counted down, then named with a way to the file.
    await app.eval(`document.querySelector('.record-button').click()`)
    const lengths = await waitFor(
      app,
      `[...document.querySelectorAll('.record-popover [data-seconds]')].map((el) => el.dataset.seconds).join()`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`document.querySelector('.record-popover [data-seconds="10"]').click()`)
    const counting = await waitFor(
      app,
      `(() => {
        const button = document.querySelector('.record-button')
        const left = Number(button.querySelector('.record-left')?.textContent)
        return button.dataset.recording === 'true' && button.disabled && left >= 8 && left <= 10 ? left : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    const saved = await waitFor(
      app,
      `document.querySelector('.record-popover .record-file')?.textContent ?? null`,
      25_000,
    )
    const revealOffered = await app.eval(
      `document.querySelector('.record-reveal') !== null && document.querySelector('.record-button').dataset.recording === 'false'`,
    )
    await app.key('Escape', 'press')
    driveCheck(
      "auto-boot: the header's record button offers 10, 30 and 60 s, counts a 10 s take down and names the saved file with a way to show it (#210)",
      lengths === '10,30,60' &&
        counting !== null &&
        /^rec-\d+\.wav$/.test(saved ?? '') &&
        revealOffered === true,
      `lengths ${lengths}, counting from ${counting}, saved ${saved}, reveal ${revealOffered}`,
    )

    phase = 'auto-boot: playing aids'
    // #217: the held notes and their chord, a lit key's details, the on-screen mod wheel.
    for (const note of [60, 64, 67]) {
      await app.eval(
        `window.usyn.invoke('sc:engine', { op: 'noteOn', note: ${note}, velocity: 64, source: 'smoke-chord' })`,
      )
    }
    const chord = await waitFor(
      app,
      `document.querySelector('.ps-held')?.textContent === 'C4 E4 G4 · C major'`,
      CALL_TIMEOUT_MS,
    )
    const keyTitle = await app.eval(`${STRIP_KEY(60)}?.getAttribute('title')`)
    for (const note of [60, 64, 67]) {
      await app.eval(
        `window.usyn.invoke('sc:engine', { op: 'noteOff', note: ${note}, source: 'smoke-chord' })`,
      )
    }
    const chordGone = await waitFor(
      app,
      `document.querySelector('.ps-held')?.textContent === ''`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`(() => {
      const input = document.querySelector('.ps-wheel[data-wheel="mod"] input')
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(input, '0.5')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      // The hand lets go: from here the wheel shows what main reports again.
      input.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    })()`)
    const wheeled = await until(
      async () => (await client.request('engine', { op: 'list' })).result?.state?.mod === 0.5,
      CALL_TIMEOUT_MS,
    )
    await client.request('engine', { op: 'mod', value: 0 })
    const wheelBack = await waitFor(
      app,
      `Number(document.querySelector('.ps-wheel[data-wheel="mod"] input').value) === 0`,
      CALL_TIMEOUT_MS,
    )
    const stripRow = await app.eval(
      `Math.round(document.querySelector('.perform-strip').getBoundingClientRect().height)`,
    )
    driveCheck(
      "auto-boot: the performance strip names the held notes and their chord, a lit key says what sounds it, and the on-screen mod wheel moves main's and follows it back; the strip is still 32 px (#217)",
      chord === true &&
        /^C4: Subtractive · smoke-chord$/.test(keyTitle ?? '') &&
        chordGone === true &&
        wheeled === true &&
        wheelBack === true &&
        stripRow === 32,
      `chord ${chord}, key title ${JSON.stringify(keyTitle)}, cleared ${chordGone}, wheel ${wheeled}, back ${wheelBack}, strip ${stripRow}`,
    )

    phase = 'auto-boot: preset browser'
    // #218: the list beside the select: search, a star, a pick that loads and is remembered.
    const firstFactory = await app.eval(
      `document.querySelector('.preset-select optgroup[label="Factory"] option')?.textContent`,
    )
    await app.eval(`document.querySelector('.preset-browse').click()`)
    const browserOpen = await waitFor(
      app,
      `(() => {
        const box = document.querySelector('.preset-browser')
        return box ? { sections: [...box.querySelectorAll('section')].map((s) => s.dataset.section), focus: document.activeElement === box.querySelector('.preset-search') } : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`(() => {
      const input = document.querySelector('.preset-search')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(firstFactory)}.slice(0, 4).toUpperCase())
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const narrowed = await waitFor(
      app,
      `(() => {
        const names = [...document.querySelectorAll('.preset-browser .preset-pick')].map((el) => el.dataset.name)
        return names.length > 0 && names.includes(${JSON.stringify(firstFactory)}) ? names.length : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`document.querySelector('.preset-browser .preset-star').click()`)
    const starred = await waitFor(
      app,
      `document.querySelector('.preset-browser section[data-section="favourites"]') !== null`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(
      `document.querySelector('.preset-browser .preset-pick[data-name=${JSON.stringify(firstFactory)}]').click()`,
    )
    const loaded = await waitFor(
      app,
      `document.querySelector('.preset-browser') === null && document.querySelector('.preset-select select').selectedOptions[0]?.textContent === ${JSON.stringify(firstFactory)}`,
      CALL_TIMEOUT_MS,
    )
    const remembered = await until(async () => {
      const ui = (await app.eval(`window.usyn.invoke('sc:getSettings')`))?.ui
      return (
        ui?.recents?.[0]?.name === firstFactory &&
        ui.recents[0].engine === 'subtractive' &&
        ui.favourites?.subtractive?.includes(firstFactory)
      )
    }, CALL_TIMEOUT_MS)
    await client.request('engine', { op: 'presets', action: 'init', engine: 'subtractive' })
    driveCheck(
      'auto-boot: the preset browser opens on its search field, narrows by what is typed, stars a preset into Favourites, loads a pick and remembers it as recent (#218)',
      browserOpen !== null &&
        browserOpen.focus === true &&
        browserOpen.sections.includes('factory') &&
        narrowed !== null &&
        starred === true &&
        loaded === true &&
        remembered === true,
      `first ${firstFactory}, open ${JSON.stringify(browserOpen)}, narrowed to ${narrowed}, starred ${starred}, loaded ${loaded}, remembered ${remembered}`,
    )

    phase = 'auto-boot: undo and redo'
    // #221: a change that has settled is one step back, and one step forward again.
    const UNDO = (action) =>
      `document.querySelector('.engine-undo-button[data-action="${action}"]')`
    const cutoffValue = async () =>
      (await client.request('engine', { op: 'list' })).result?.state?.params?.subtractive?.cutoff
    const cutoffStart = await cutoffValue()
    await client.request('engine', {
      op: 'setParams',
      engine: 'subtractive',
      params: { cutoff: 640 },
    })
    const undoReady = await waitFor(app, `${UNDO('undo')}?.disabled === false`, CALL_TIMEOUT_MS)
    await new Promise((resolve) => setTimeout(resolve, 600))
    await app.eval(`${UNDO('undo')}.click()`)
    const undone = await until(async () => (await cutoffValue()) === cutoffStart, CALL_TIMEOUT_MS)
    const redoReady = await waitFor(app, `${UNDO('redo')}?.disabled === false`, CALL_TIMEOUT_MS)
    await app.eval(`${UNDO('redo')}.click()`)
    const redone = await until(async () => (await cutoffValue()) === 640, CALL_TIMEOUT_MS)
    await new Promise((resolve) => setTimeout(resolve, 600))
    await app.eval(`${UNDO('undo')}.click()`)
    const restored = await until(async () => (await cutoffValue()) === cutoffStart, CALL_TIMEOUT_MS)
    driveCheck(
      "auto-boot: a change to Cutoff can be undone from the engine's Undo button, redone, and undone again; the values are exact (#221)",
      undoReady === true &&
        undone === true &&
        redoReady === true &&
        redone === true &&
        restored === true,
      `start ${cutoffStart}, undo ready ${undoReady}, undone ${undone}, redo ready ${redoReady}, redone ${redone}, restored ${restored}`,
    )

    phase = 'auto-boot: A/B and the group clipboard'
    // #220: two settings to flip between, and one group's knobs copied and pasted back.
    const AB = (slot) => `document.querySelector('.engine-ab-slot[data-slot="${slot}"]')`
    const knobAt = (value) =>
      waitFor(
        app,
        `Number(${PARAM('cutoff')}.querySelector('.knob').getAttribute('aria-valuenow')) === ${value}`,
        CALL_TIMEOUT_MS,
      )
    const abStart = await cutoffValue()
    await app.eval(`${AB('B')}.click()`)
    const onB = await waitFor(app, `${AB('B')}.dataset.selected === 'true'`, CALL_TIMEOUT_MS)
    await client.request('engine', {
      op: 'setParams',
      engine: 'subtractive',
      params: { cutoff: 880 },
    })
    await knobAt(880)
    await app.eval(`${AB('A')}.click()`)
    const backOnA = await until(async () => (await cutoffValue()) === abStart, CALL_TIMEOUT_MS)
    await knobAt(abStart)
    await app.eval(`${AB('B')}.click()`)
    const backOnB = await until(async () => (await cutoffValue()) === 880, CALL_TIMEOUT_MS)
    await knobAt(880)
    // Copy Tone as it is on B (cutoff 880), go to A, paste: A's Tone takes B's.
    const TONE = (action) =>
      `document.querySelector('.group[data-group="tone"] .group-clip[data-action="${action}"]')`
    await app.eval(`${TONE('copy')}.click()`)
    await app.eval(`${AB('A')}.click()`)
    await until(async () => (await cutoffValue()) === abStart, CALL_TIMEOUT_MS)
    await knobAt(abStart)
    const pasteReady = await waitFor(app, `${TONE('paste')}?.disabled === false`, CALL_TIMEOUT_MS)
    await app.eval(`${TONE('paste')}.click()`)
    const pasted = await until(async () => (await cutoffValue()) === 880, CALL_TIMEOUT_MS)
    await client.request('engine', { op: 'presets', action: 'init', engine: 'subtractive' })
    driveCheck(
      'auto-boot: A and B keep two settings to flip between, exact both ways; a copied Tone group pastes into the other setting (#220)',
      onB === true &&
        backOnA === true &&
        backOnB === true &&
        pasteReady === true &&
        pasted === true,
      `start ${abStart}, on B ${onB}, back on A ${backOnA}, back on B ${backOnB}, paste ready ${pasteReady}, pasted ${pasted}`,
    )

    phase = 'auto-boot: palette and key map'
    // #222: Cmd+K opens the palette on its field and plays no note; a typed name runs its action.
    const chordKey = (code) =>
      app.eval(`(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: ${JSON.stringify(code)}, key: 'x', metaKey: true, bubbles: true, cancelable: true }))
        window.dispatchEvent(new KeyboardEvent('keyup', { code: ${JSON.stringify(code)}, key: 'x', metaKey: true, bubbles: true }))
        return true
      })()`)
    await chordKey('KeyK')
    const paletteOpen = await waitFor(
      app,
      `(() => {
        const field = document.querySelector('.palette-field')
        return field ? { focus: document.activeElement === field, rows: document.querySelectorAll('.palette-row').length, lit: document.querySelectorAll('.key[data-state]').length } : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`(() => {
      const input = document.querySelector('.palette-field')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'organ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const firstRow = await waitFor(
      app,
      `document.querySelector('.palette-row[data-chosen="true"]')?.dataset.command ?? null`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(
      `document.querySelector('.palette-field').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`,
    )
    const ranIt = await until(
      async () =>
        (await client.request('engine', { op: 'list' })).result?.state?.activeEngine === 'organ',
      CALL_TIMEOUT_MS,
    )
    const paletteGone = await waitFor(
      app,
      `document.querySelector('.palette') === null`,
      CALL_TIMEOUT_MS,
    )
    await chordKey('Slash')
    const keyMapOpen = await waitFor(
      app,
      `(() => {
        const sheet = document.querySelector('.key-map')
        return sheet ? [...sheet.querySelectorAll('.key-map-title')].map((el) => el.textContent).join() : null
      })()`,
      CALL_TIMEOUT_MS,
    )
    await app.key('Escape', 'press')
    const keyMapGone = await waitFor(
      app,
      `document.querySelector('.key-map') === null`,
      CALL_TIMEOUT_MS,
    )
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    driveCheck(
      'auto-boot: Cmd+K opens the palette on its field and lights no key; "organ" + Enter selects the Organ and closes it; Cmd+/ shows the key map and Escape closes it (#222)',
      paletteOpen !== null &&
        paletteOpen.focus === true &&
        paletteOpen.rows > 0 &&
        paletteOpen.lit === 0 &&
        firstRow === 'engine:organ' &&
        ranIt === true &&
        paletteGone === true &&
        keyMapOpen === 'Notes,Expression,The window' &&
        keyMapGone === true,
      `palette ${JSON.stringify(paletteOpen)}, first ${firstRow}, ran ${ranIt}, closed ${paletteGone}, key map ${keyMapOpen}, closed ${keyMapGone}`,
    )

    phase = 'auto-boot: tooltips, status line, tour'
    // #223: a knob explains itself, the status line follows the pointer, the tour walks five stops.
    const helpTitle = await app.eval(`${PARAM('cutoff')}.getAttribute('title')`)
    // A real pointer over the knob: a synthetic event races the one Chromium sends for the
    // real pointer, wherever the last real click left it.
    const overKnob = await app.eval(`(() => {
      const box = ${PARAM('cutoff')}.querySelector('.knob').getBoundingClientRect()
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
    })()`)
    await app.mouse({ type: 'mouseMoved', x: overKnob.x - 3, y: overKnob.y })
    await app.mouse({ type: 'mouseMoved', ...overKnob })
    const statusLine = await waitFor(
      app,
      `document.querySelector('.engine-heading p.engine-status')?.textContent ?? null`,
      CALL_TIMEOUT_MS,
    )
    // And off the panel again, onto the header's wordmark.
    await app.mouse({ type: 'mouseMoved', x: 120, y: 20 })
    const dotBefore = await app.eval(`document.querySelector('.settings-dot') !== null`)
    await app.eval(`document.querySelector('button[aria-label="Settings"]').click()`)
    await waitFor(app, `document.querySelector('[data-action="tour"]') !== null`, CALL_TIMEOUT_MS)
    await app.eval(`document.querySelector('[data-action="tour"]').click()`)
    const stops = []
    for (let i = 0; i < 5; i++) {
      const stop = await waitFor(
        app,
        `(() => {
          const card = document.querySelector('.tour-card')
          const ring = document.querySelector('.tour-ring')?.getBoundingClientRect()
          return card?.querySelector('.tour-count')?.textContent === '${i + 1} of 5' && ring?.width > 0
            ? card.querySelector('.popover-title').textContent : null
        })()`,
        CALL_TIMEOUT_MS,
      )
      stops.push(stop)
      await app.eval(`document.querySelector('.tour-card [data-tour="next"]').click()`)
    }
    const tourGone = await waitFor(app, `document.querySelector('.tour') === null`, CALL_TIMEOUT_MS)
    const tourSeen = await until(
      async () => (await app.eval(`window.usyn.invoke('sc:getSettings')`))?.ui?.seenTour === true,
      CALL_TIMEOUT_MS,
    )
    const dotAfter = await app.eval(`document.querySelector('.settings-dot') !== null`)
    await app.key('Escape', 'press')
    driveCheck(
      'auto-boot: Cutoff says what it does in its tooltip and, under the pointer, in the status line with its value; the tour walks its five stops with a ring on each, and taking it clears the dot on Settings (#223)',
      /filter/.test(helpTitle ?? '') &&
        /^Cutoff .*: .*filter/.test(statusLine ?? '') &&
        dotBefore === true &&
        stops.join() === 'The rail,The keys,Mutate and Randomize,The Mixer,The Scope' &&
        tourGone === true &&
        tourSeen === true &&
        dotAfter === false,
      `title ${JSON.stringify(helpTitle)}, status ${JSON.stringify(statusLine)}, dot ${dotBefore} → ${dotAfter}, stops ${stops.join()}, gone ${tourGone}, seen ${tourSeen}`,
    )

    phase = 'auto-boot: preset tags and export'
    // #219: a tag typed on a preset finds it; Export writes the engine's knobs to a file main names.
    await app.eval(`document.querySelector('.preset-browse').click()`)
    await waitFor(app, `document.querySelector('.preset-browser') !== null`, CALL_TIMEOUT_MS)
    await app.eval(
      `document.querySelector('.preset-browser section[data-section="factory"] .preset-tag').click()`,
    )
    const tagField = await waitFor(
      app,
      `document.querySelector('.preset-tag-field') !== null`,
      CALL_TIMEOUT_MS,
    )
    if (tagField !== true) {
      throw new Error(
        `the tag field did not open: ${JSON.stringify(
          await app.eval(`({
            browser: document.querySelector('.preset-browser') !== null,
            sections: [...document.querySelectorAll('.preset-browser section')].map((s) => s.dataset.section),
            tagButtons: document.querySelectorAll('.preset-browser .preset-tag').length,
            active: document.activeElement?.className ?? null,
            focused: document.hasFocus(),
          })`),
        )}`,
      )
    }
    await app.eval(`(() => {
      const input = document.querySelector('.preset-tag-field')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Smoke Tag, keeper')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })()`)
    const tagged = await waitFor(
      app,
      `document.querySelector('.preset-browser section[data-section="factory"] .preset-tags')?.textContent ?? null`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`(() => {
      const input = document.querySelector('.preset-search')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'keep')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const foundByTag = await waitFor(
      app,
      `document.querySelectorAll('.preset-browser section[data-section="factory"] .preset-pick').length === 1`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`document.querySelector('.preset-browser [data-action="export"]').click()`)
    const exported = await waitFor(
      app,
      `/Saved (subtractive - .+\\.usynpreset\\.json)/.exec(document.querySelector('.preset-filed')?.textContent ?? '')?.[1] ?? null`,
      CALL_TIMEOUT_MS,
    )
    await app.key('Escape', 'press')
    await app.eval(`(async () => {
      const settings = await window.usyn.invoke('sc:getSettings')
      await window.usyn.invoke('sc:setSettings', { ui: { ...settings.ui, tags: {} } })
    })()`)
    driveCheck(
      "auto-boot: a tag typed on a preset is shown on it and finds it by its start; Export writes the engine's knobs to a file named by main (#219)",
      tagged === 'smoke tag · keeper' && foundByTag === true && typeof exported === 'string',
      `tags ${JSON.stringify(tagged)}, found by tag ${foundByTag}, exported ${exported}`,
    )

    phase = 'auto-boot: unread-error badge'
    const badgeBefore = Number(await app.eval(CODE_BADGE)) || 0
    // An error the eval's own reply can't carry: one in a routine, which sclang
    // only posts (`ERROR: Message … not understood.`). The eval itself succeeds.
    const result = await app.eval(
      `window.usyn.invoke('sc:eval', 'fork { 1.usynSmokeNoSuchMethod }; nil')`,
    )
    const badged = await waitFor(
      app,
      `(Number(${CODE_BADGE}) || 0) > ${badgeBefore} && ${CODE_BADGE}`,
      CALL_TIMEOUT_MS,
    )
    const codeButton = `document.querySelector('.header .code-toggle')`
    await app.eval(`${codeButton}.click()`)
    const readOnOpen = await waitFor(
      app,
      `${codeButton}.getAttribute('aria-pressed') === 'true' && ${CODE_BADGE} === null`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(`${codeButton}.click()`)
    const closedRead = await waitFor(
      app,
      `${codeButton}.getAttribute('aria-pressed') === 'false' && ${CODE_BADGE} === null`,
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'auto-boot: an sclang error posted while the drawer is shut badges the Code button with its unread count; opening the drawer reads it, and closing leaves no badge (#27)',
      result?.ok === true && badged !== null && readOnOpen === true && closedRead === true,
      `eval ${JSON.stringify(result)}, badge ${badgeBefore} → ${JSON.stringify(badged)}, on open ${readOnOpen}, after close ${closedRead}`,
    )
    // An eval that fails itself: the bootstrap catches the error and answers over
    // OSC alone, so sclang posts no ERROR line — main reports it (#33).
    const failed = await client.request('eval', { code: '1.usynSmokeNoSuchMethod' })
    const failBadged = await waitFor(app, `(Number(${CODE_BADGE}) || 0) >= 1`, CALL_TIMEOUT_MS)
    const failLine = await app.eval(
      `document.querySelector('#post-log')?.textContent.includes('[usyn] eval failed: ') ?? false`,
    )
    await app.eval(`${codeButton}.click()`)
    await waitFor(app, `${codeButton}.getAttribute('aria-pressed') === 'true'`, CALL_TIMEOUT_MS)
    await app.eval(`${codeButton}.click()`)
    const failRead = await waitFor(
      app,
      `${codeButton}.getAttribute('aria-pressed') === 'false' && ${CODE_BADGE} === null`,
      CALL_TIMEOUT_MS,
    )
    driveCheck(
      'auto-boot: a WS (MCP) eval that fails at run time badges the Code button and is in the post window, though sclang posts no ERROR line for it (#33)',
      failed?.result?.ok === false && failBadged === true && failLine === true && failRead === true,
      `eval ${JSON.stringify(failed)}, badged ${failBadged}, post line ${failLine}, read ${failRead}`,
    )

    // Knobs work while SC is off and apply on boot (the #27 acceptance), from the header.
    phase = 'auto-boot: knob while SC is off, then boot'
    await app.clickText('Quit SC')
    const off = await waitFor(app, `${SESSION_STATE} === 'off'`, BOOT_DEADLINE_MS)
    const cutoff = `document.querySelector('.engine-panel [data-param="cutoff"] .knob')`
    const start = await app.eval(`${cutoff}.getAttribute('aria-valuenow')`)
    await app.eval(`${cutoff}.focus()`)
    await app.key('ArrowUp')
    const turned = await waitFor(
      app,
      `(() => {
        const now = ${cutoff}.getAttribute('aria-valuenow')
        return now !== ${JSON.stringify(start)} && now
      })()`,
      CALL_TIMEOUT_MS,
    )
    const storedOff = await until(async () => {
      const snapshot = await app.eval(`window.usyn.invoke('sc:getSnapshot')`)
      return String(snapshot?.engine.params.subtractive.cutoff) === turned
    }, CALL_TIMEOUT_MS)
    await app.eval(`document.activeElement?.blur()`)
    await app.clickText('Boot SC')
    const ready = await waitFor(app, `${SESSION_STATE} === 'ready'`, BOOT_DEADLINE_MS)
    await recordScTree(instance)
    await recordPidsFile(instance)
    await checkDevice(instance, 'Boot SC from the header')
    const after = await app.eval(`(async () => ({
      knob: ${cutoff}.getAttribute('aria-valuenow'),
      main: (await window.usyn.invoke('sc:getSnapshot')).engine.params.subtractive.cutoff,
    }))()`)
    driveCheck(
      'auto-boot: Quit SC from the header, turn a knob (SC off): main stores it; Boot SC from the header: the knob and main still hold it (#27 acceptance; the rack plays stored params on the next boot — rack.test.ts, instrument-host.test.ts)',
      off === true &&
        typeof turned === 'string' &&
        storedOff &&
        ready === true &&
        after?.knob === turned &&
        String(after?.main) === turned,
      `off ${off}, cutoff ${start} → ${turned}, stored while off ${storedOff}, ready ${ready}, after boot ${JSON.stringify(after)}`,
    )

    // The master level (−90 dB since driveVoices) carries over to the new scsynth:
    // a quiet held note (velocity 20, amp ≈ 0.05: about −26 dBFS were the master
    // at 0 dB) must never light the post-master peak meter (its floor is −60).
    phase = 'auto-boot: master level across the reboot'
    const level = (await app.eval(`window.usyn.invoke('sc:getState')`))?.masterVolumeDb
    await app.eval(`(() => {
      window.__smokePeakLit = false
      window.__smokePeakWatch = new MutationObserver(() => {
        if (document.querySelector('.meter-peak[data-on="true"]')) window.__smokePeakLit = true
      })
      window.__smokePeakWatch.observe(document.querySelector('.meters'), {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-on'],
      })
    })()`)
    const metersBefore = (await app.eval('window.__usynRenders?.meters')) ?? 0
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 60, velocity: 20, source: 'smoke-level' })`,
    )
    const metered = await waitFor(
      app,
      `(window.__usynRenders?.meters ?? 0) - ${metersBefore} >= 20`,
      CALL_TIMEOUT_MS,
    )
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'releaseSource', source: 'smoke-level' })`,
    )
    const peakLit = await app.eval(`(() => {
      window.__smokePeakWatch.disconnect()
      return window.__smokePeakLit || !!document.querySelector('.meter-peak[data-on="true"]')
    })()`)
    driveCheck(
      'auto-boot: the master level set before the reboot holds on the new scsynth — the header reads −90 dB and a held note never lights the post-master peak meter (#27)',
      level === -90 && metered === true && peakLit === false,
      `masterVolumeDb ${level}, 20 meter frames ${metered}, peak lit ${peakLit}`,
    )
  } finally {
    client.close()
  }
}

/** Auto-boot on launch: ready with no click, hardening, then SC gone after the quit. */
async function autoBoot(instance) {
  const { app } = instance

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
  await checkDevice(instance, 'auto-boot at ready')
  driveCheck(
    `auto-boot: SC boots on launch with no click — the session pill reads "${READY_LABEL}"`,
    pill === READY_LABEL && waited !== null && state?.sessionState === 'ready' && state.booted,
    `session pill ${JSON.stringify(pill)}, wait-text ${waited} ms, state ${JSON.stringify(state)}`,
  )
  // The positive control for quit-mid-boot, which proves "never ready" by this line's absence.
  driveCheck(
    `auto-boot: main logged "${SESSION_READY_LINE}" at ready`,
    (await appLog(instance)).includes(SESSION_READY_LINE),
    SESSION_READY_LINE,
  )

  const pids = await recordPidsFile(instance)
  driveCheck(
    'auto-boot: pids.json names a live sclang and scsynth',
    instance.scPids.size === 2 && [...instance.scPids.keys()].every(pidAlive),
    JSON.stringify(pids),
  )
  await app.screenshot(readyScreenshotPath)

  await driveVoices(instance)
  await driveMeters(instance)

  // The mixer's strip meters (#96), SC up (app-smoke-mixer.mjs).
  phase = 'auto-boot: mixer meters'
  for (const { label, ok, detail } of await driveMixerLive(app)) driveCheck(label, ok, detail)

  // The Sequencer view (#137), SC up: Play, the playhead, a mute, the queued slot and the count-in,
  // at 20 BPM so a bar outlasts the checks (app-smoke-sequencer.mjs).
  phase = 'auto-boot: sequencer'
  for (const { label, ok, detail } of await driveSequencerLive(app)) driveCheck(label, ok, detail)

  // The live display slot (#38), SC up: a held note shows, then goes quiet (app-smoke-scope.mjs).
  phase = 'auto-boot: display slot'
  const scopeClient = await controlClient(instance.paths.lockfile)
  try {
    for (const { label, ok, detail } of await driveScopeLive(app, scopeClient)) {
      driveCheck(label, ok, detail)
    }
  } finally {
    scopeClient.close()
  }
  await driveTyping(instance)
  await driveLiveSession(instance)
  await driveArp(instance)

  // The sample drop zone (#31), SC up: a real drop loads and plays, a bad file
  // is refused inline, Use built-in goes back (app-smoke-samples.mjs).
  phase = 'auto-boot: sample drop zone'
  for (const { label, ok, detail } of await driveSampleDropLive(app, instance.supportDir)) {
    driveCheck(label, ok, detail)
  }

  // The keyboard strip (#28), SC up: the MCP's synth_play_notes and the sustain pedal light keys.
  phase = 'auto-boot: keyboard strip'
  const stripClient = await controlClient(instance.paths.lockfile)
  try {
    for (const { label, ok, detail } of await driveStripLive(
      instance.app,
      stripClient,
      instance.supportDir,
    )) {
      driveCheck(label, ok, detail)
    }
  } finally {
    stripClient.close()
  }

  phase = 'auto-boot: MCP synth tools'
  for (const { label, ok, detail } of await driveMcpLive(instance.app, instance.supportDir)) {
    driveCheck(label, ok, detail)
  }

  // Web MIDI (#29) reloads the page onto a fake MIDI: what this page collected is checked first.
  phase = 'auto-boot: errors before the MIDI reload'
  const errorsBeforeMidi = await app.errors()
  driveCheck(
    'auto-boot: no renderer errors before the Web MIDI reload',
    errorsBeforeMidi?.length === 0,
    JSON.stringify(errorsBeforeMidi),
  )
  phase = 'auto-boot: Web MIDI'
  const midiClient = await controlClient(instance.paths.lockfile)
  try {
    for (const { label, ok, detail } of await driveMidiLive(instance.app, midiClient)) {
      driveCheck(label, ok, detail)
    }
  } finally {
    midiClient.close()
  }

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

  // Last: the renderer crashes, and main reloads the window (instance.app is the new page's driver).
  await driveRendererCrash(instance)
}

/**
 * #30's acceptance — "save-as → relaunch → the preset and last values are
 * restored": on FM, Save as… a typed name (real keys, Enter), then turn Index
 * past it, quit at once (SIGTERM, inside the store's debounce — 10 min here,
 * PRESETS_DEBOUNCE_MS, so only the quit's flush can have written either
 * file, whatever the timing: #41), and launch again into the same
 * support dir. The page must come back on FM with the preset in the select
 * and the User group, the Index knob where it was left and the dirty dot on.
 */
async function presetsRelaunch(instance) {
  const NAME = `smoke keep ${RUN_TAG}`
  const LAST_INDEX = 9
  const { app, paths, supportDir } = instance
  // The window's own choice crosses the relaunch too: the sliders view, picked in Settings.
  phase = 'presets: engine view'
  const slidersPicked = await setEngineView(app, 'sliders')
  phase = 'presets: save as'
  await click(app, RAIL('FM'))
  await waitFor(app, `${TITLE} === 'FM'`, CALL_TIMEOUT_MS)
  await clickBarButton(app, 'Save as…', CALL_TIMEOUT_MS)
  await waitFor(app, `document.activeElement === ${NAME_FIELD}`, CALL_TIMEOUT_MS)
  await typeText(app, NAME)
  await app.key('Enter', 'press')
  const saved = await waitFor(
    app,
    `${SELECT}?.value === ${JSON.stringify(`preset:${NAME}`)}`,
    CALL_TIMEOUT_MS,
  )
  const client = await controlClient(paths.lockfile)
  let turned
  try {
    await client.request('setParams', { params: { 'fm.index': LAST_INDEX } })
    turned = await waitFor(
      app,
      `${KNOB('index')}?.getAttribute('aria-valuenow') === '${LAST_INDEX}' && ${DIRTY}`,
      CALL_TIMEOUT_MS,
    )
  } finally {
    client.close()
  }
  driveCheck(
    `presets: on FM, Save as… "${NAME}" + Enter is the current preset; Index then turned to ${LAST_INDEX} (dirty)`,
    saved && turned,
    JSON.stringify({ saved, turned }),
  )

  phase = 'presets: quit'
  const statePath = join(supportDir, 'state.json')
  const stateBeforeQuit = await readFile(statePath, 'utf8').then(JSON.parse, () => null)
  const presetsBeforeQuit = await readFile(join(supportDir, 'presets.json'), 'utf8').then(
    JSON.parse,
    () => null,
  )
  const exit = await quit(instance)
  driveCheck(
    'presets: the first instance quit cleanly on SIGTERM',
    exit?.code === 0,
    JSON.stringify(exit),
  )
  const presetsOnDisk = await readFile(join(supportDir, 'presets.json'), 'utf8').then(
    JSON.parse,
    () => null,
  )
  const stateOnDisk = await readFile(statePath, 'utf8').then(JSON.parse, () => null)
  const indexOnDisk = stateOnDisk?.engines?.fm?.params?.index
  driveCheck(
    "presets: presets.json and state.json are in the instance's own support dir, holding the preset and the last Index",
    presetsOnDisk?.user?.fm?.some((preset) => preset.name === NAME) &&
      stateOnDisk?.activeEngine === 'fm' &&
      stateOnDisk.engines.fm.preset === NAME &&
      indexOnDisk === LAST_INDEX,
    JSON.stringify({
      presets: presetsOnDisk?.user,
      active: stateOnDisk?.activeEngine,
      fm: stateOnDisk?.engines?.fm,
    }),
  )
  // The debounce outlasts the scenario, so no debounced write ran: the disk
  // held neither change before the quit, and the quit's flush wrote both.
  driveCheck(
    'presets: the last knob move reached disk through the quit (will-quit flush), not the debounced write',
    stateBeforeQuit?.engines?.fm?.params?.index !== LAST_INDEX &&
      !presetsBeforeQuit?.user?.fm?.some((preset) => preset.name === NAME) &&
      indexOnDisk === LAST_INDEX,
    `before the quit: index ${JSON.stringify(stateBeforeQuit?.engines?.fm?.params?.index ?? null)}, preset ${presetsBeforeQuit ? 'in presets.json' : 'no presets.json'}; after: index ${indexOnDisk}`,
  )

  phase = 'presets: relaunch'
  instance.app = null
  await launch(instance, { autoBoot: false })
  const again = instance.app
  const restored = await waitFor(
    again,
    `${TITLE} === 'FM' &&
      ${SELECT}?.value === ${JSON.stringify(`preset:${NAME}`)} &&
      ${KNOB('index')}?.getAttribute('aria-valuenow') === '${LAST_INDEX}' &&
      ${DIRTY}`,
    CALL_TIMEOUT_MS,
  )
  const page = await again.eval(`({
    title: ${TITLE},
    rail: document.querySelector('.rail-item[aria-current="true"] .rail-label')?.textContent,
    select: ${SELECT}?.value,
    user: ${USER_OPTIONS},
    index: ${KNOB('index')}?.getAttribute('aria-valuenow'),
    dirty: ${DIRTY},
  })`)
  driveCheck(
    `presets: relaunched into the same dir, the page is back on FM with "${NAME}" in the select and the User group, Index at ${LAST_INDEX} and the dirty dot on (#30 acceptance)`,
    restored && page?.rail === 'FM' && JSON.stringify(page.user) === JSON.stringify([NAME]),
    JSON.stringify(page),
  )
  const viewAgain = await again.eval(ENGINE_VIEW)
  const settingsOnDisk = await readFile(join(supportDir, 'settings.json'), 'utf8').then(
    JSON.parse,
    () => null,
  )
  driveCheck(
    "presets: the sliders view picked in Settings is in settings.json's ui block and the relaunched window comes up in it",
    slidersPicked && settingsOnDisk?.ui?.engineView === 'sliders' && viewAgain === 'sliders',
    JSON.stringify({ slidersPicked, onDisk: settingsOnDisk?.ui?.engineView, viewAgain }),
  )
  const errors = await again.errors()
  driveCheck(
    'presets: no renderer errors after the relaunch',
    errors?.length === 0,
    JSON.stringify(errors),
  )
}

/**
 * USYN_NO_AUTOBOOT=1 and stubbed outputs: the Output picker and the device
 * notice (#65, app-smoke-audio.mjs), on real SC. BlackHole 16ch is the one
 * real output a pin boots on (65.7), and default mode boots on it too.
 */
function audioOutput(file) {
  return async (instance) => {
    phase = 'audio-output: picker, notice, reboot'
    // The real output a pin boots on: BlackHole 16ch (required up front), never the machine's default.
    const results = await driveAudioOutput(instance.app, {
      file,
      realOutput: TEST_AUDIO_DEVICE_NAME,
      screenshot: deviceNoticeScreenshotPath,
      onBooted: (when) => checkDevice(instance, `audio-output: ${when}`),
      onReady: async () => {
        await recordScTree(instance)
        return (await recordPidsFile(instance))?.scsynth ?? null
      },
    })
    for (const { label, ok, detail, skipped: notRun } of results) {
      if (notRun) skipped(label, detail)
      else driveCheck(label, ok, detail)
    }
    const errors = await instance.app.errors()
    driveCheck(
      'audio-output: no renderer errors (a failed boot is the notice, not a rejection)',
      Array.isArray(errors) && errors.length === 0,
      JSON.stringify(errors),
    )
  }
}

/** Quit once sclang and scsynth exist but SC is not ready: the boot is aborted, nothing leaks. */
async function quitMidBoot(instance) {
  const { app, child } = instance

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
  recordScPid(instance, sclang, 'sclang')
  recordScPid(instance, scsynth, 'scsynth')
  if (!sclang || !scsynth) {
    throw new Error(`sclang (${sclang}) and scsynth (${scsynth}) never both appeared`)
  }
  await checkDevice(instance, 'quit-mid-boot, scsynth up')

  // Ready is judged by main's SESSION_READY_LINE, not pids.json: #40 writes that at sclang's
  // spawn and again for the pre-ready scsynth pid, so it exists long before ready.
  const state = await app.eval(`window.usyn.invoke('sc:getState')`)
  const readyBeforeQuit = (await appLog(instance)).includes(SESSION_READY_LINE)
  driveCheck(
    'quit-mid-boot: quitting with sclang and scsynth up, SC not yet ready',
    state?.sessionState === 'booting' && !readyBeforeQuit,
    `sclang ${sclang}, scsynth ${scsynth}, state ${state?.sessionState}, ready line ${readyBeforeQuit ? 'logged' : 'absent'}`,
  )

  // SIGTERM now, not via app-instance's teardown: its recording first would give
  // the boot time to reach ready. The scenario then polls sclang and scsynth
  // until gone (checkTornDown).
  phase = 'quit-mid-boot: quit'
  instance.exit = await quit(instance)
  // Complete now the app has exited.
  const log = await appLog(instance)
  driveCheck(
    'quit-mid-boot: main saw the quit land mid-boot',
    log.includes(QUIT_MID_BOOT_LINE),
    QUIT_MID_BOOT_LINE,
  )
  // A quit that waits for the boot lets the session reach ready, and main logs it.
  driveCheck(
    'quit-mid-boot: the boot was aborted, not waited for — SC never reached ready',
    !log.includes(SESSION_READY_LINE),
    log.includes(SESSION_READY_LINE)
      ? `"${SESSION_READY_LINE}" logged by the quit`
      : `no "${SESSION_READY_LINE}"`,
  )
}

await scenario('drive', { autoBoot: false }, drive)
{
  // Its own launch: USYN_SCLANG names a fake sclang outside every support dir (app-smoke-post.mjs).
  const fakeDir = await mkdtemp(join(tmpdir(), 'usyn-app-smoke-fake-sclang-'))
  try {
    const fakeSclang = await writeFakeSclang(fakeDir)
    await scenario(
      'post-window',
      { autoBoot: false, env: { USYN_SCLANG: fakeSclang } },
      async (instance) => {
        phase = 'post-window: boot output, scroll, failed boot, reload'
        for (const { label, ok, detail } of await drivePostWindow(instance.app, fakeDir)) {
          driveCheck(label, ok, detail)
        }
      },
    )
  } finally {
    await rm(fakeDir, { recursive: true, force: true })
  }
}
await scenario(
  'presets',
  { autoBoot: false, storeDebounceMs: PRESETS_DEBOUNCE_MS },
  presetsRelaunch,
)
{
  // Main's outputs come from a file this run rewrites (USYN_FAKE_AUDIO_OUTPUTS, app-smoke-audio.mjs).
  const fakeDir = await mkdtemp(join(tmpdir(), 'usyn-app-smoke-fake-outputs-'))
  try {
    await scenario(
      'audio-output',
      { autoBoot: false, env: { USYN_FAKE_AUDIO_OUTPUTS: join(fakeDir, 'outputs.json') } },
      audioOutput(join(fakeDir, 'outputs.json')),
    )
  } finally {
    await rm(fakeDir, { recursive: true, force: true })
  }
}
// Main's cable stand-in: a "Test iPad" on a loopback address (USYN_TEST_SURFACE_ADDRESS, app-smoke-surface.mjs).
await scenario(
  'ipad-surface',
  { autoBoot: false, env: { USYN_TEST_SURFACE_ADDRESS: '127.0.0.1' } },
  async (instance) => {
    phase = 'ipad-surface: notice, link, stop'
    const surfaceResults = await driveSurface(instance.app, {
      // Boot SC from the header as the drive scenario does: its tree and files are checked at the end.
      afterBoot: async () => {
        await recordScTree(instance)
        await recordPidsFile(instance)
        await checkDevice(instance, 'ipad-surface: Boot SC from the header')
      },
    })
    for (const { label, ok, detail, skipped: notRun } of surfaceResults) {
      if (notRun) skipped(label, detail)
      else driveCheck(label, ok, detail)
    }
    const errors = await instance.app.errors()
    driveCheck(
      'ipad-surface: no renderer errors',
      Array.isArray(errors) && errors.length === 0,
      JSON.stringify(errors),
    )
  },
)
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
    const survivors = await waitGone([...instance.scPids.values()], 0)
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

  // Holds whoever else wrote the user's files: no hermetic instance put this run's tag there.
  const tagged = await userStoreFilesWithTag()
  check(
    `the user's own state.json / presets.json never hold this run's preset (tag ${RUN_TAG})`,
    tagged.length === 0,
    tagged.length === 0 ? 'neither holds it' : `found in ${tagged.join(', ')}`,
  )
  // Stronger, when nothing else can have written them: not even touched.
  const userStoreAfter = await userStoreStat()
  if (userStoreAfter === userStoreBefore || !userAfter.alive) {
    check(
      "the user's own state.json / presets.json are untouched (every instance used its hermetic dir)",
      userStoreAfter === userStoreBefore,
      userStoreAfter === userStoreBefore
        ? userStoreAfter
        : `before: ${userStoreBefore}; after: ${userStoreAfter}`,
    )
  } else {
    console.log(
      `[app-smoke] note: the user's state.json / presets.json changed during the run, and the user's app (pid ${userAfter.pid}) is running — the tag check above is what proves this run didn't write them`,
    )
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
