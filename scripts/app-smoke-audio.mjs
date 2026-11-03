/**
 * The app smoke's audio-output clauses (#65): the Settings Output picker and
 * the header's device notice. Main's outputs are stubbed through the hermetic
 * seam `USYN_FAKE_AUDIO_OUTPUTS` (app-paths.ts, main/fake-audio-outputs.ts): a
 * JSON file main reads on every listing, picker and device watch alike, so
 * this script makes a device appear or vanish by rewriting it. Boots are real
 * SC: sclang decides whether a pinned output exists, so the pin that goes
 * missing is a name no machine has. Every boot that reaches scsynth is on
 * BlackHole 16ch (#65, 65.7): the stub's outputs are names no machine has
 * (a pin on one boots nothing), the real output a pin boots on is BlackHole
 * 16ch, and "Use <default> this time" — a default-mode boot — goes to the
 * instance's USYN_TEST_AUDIO_DEVICE (app-paths.ts), BlackHole 16ch too, never
 * macOS's default output. Every check reads what the page shows, plus main's own
 * record (`sc:getState`, `sc:getSettings`):
 *
 *   picker        Settings lists "System default (<the file's default>)" and
 *                 every output once, a Bluetooth headset's twins as one
 *                 "(Bluetooth)" entry; the popover takes no focus
 *   saved         picking a listed output with the mouse, SC off, saves the
 *                 pin, lets go of focus, boots nothing and raises nothing;
 *                 dropped from the file, the picker keeps it as
 *                 "Saved: <name> (not connected)", selected
 *   missing       Boot SC on that pin: sclang finds no such output, so SC
 *                 stays off and the notice reads "<name> isn't connected" with
 *                 [Use <default> this time] [Change device…]; it takes no
 *                 focus, and typing still plays (KeyA lights C4)
 *   change        "Change device…" opens Settings; the button lets go of focus
 *   use default   "Use <default> this time" boots in default mode (Ready; on
 *                 BlackHole 16ch, the hermetic test device), the notice comes
 *                 down, and the pin stays saved
 *   pick          BlackHole 16ch, picked in the select with the mouse: the
 *                 select lets go of focus, main saves the pin and reboots SC
 *                 onto it (a new scsynth, Ready)
 *   disconnected  that output gone from the file: within a poll or two SC
 *                 stops and the notice reads "<name> disconnected" with Reboot
 *   reboot        the output back, Reboot: Ready on it again, notice gone
 *
 * pick → reboot need a real output to pin (`realOutput`: BlackHole 16ch, which
 * the smoke requires up front); without one they are reported NOT EXERCISED.
 *
 * driveAudioOutput(app, opts) returns one { label, ok, detail, skipped? } per
 * check. `opts.onReady()` records the SC processes of each session that got
 * ready (the scenario's teardown must see them gone) and resolves with the
 * scsynth pid pids.json names. `opts.onBooted(when)`, if given, runs once
 * each boot is confirmed Ready on its new scsynth (the device guard).
 */
import { writeFile } from 'node:fs/promises'
import { click, pickWithMouse, waitFor } from './app-smoke-panel.mjs'
import { STRIP_KEY_AT } from './app-smoke-strip.mjs'

/** A real SC boot, cold class-library compile included. */
const BOOT_MS = 60_000
/** Main polls the outputs every 3 s while booted (DEVICE_POLL_MS): a vanish shows within two. */
const VANISH_MS = 10_000

/** Outputs no machine has: the stub's default, a Bluetooth headset's twins, and one to unplug. */
export const FAKE_DEFAULT = 'Usyn Smoke Speakers'
const FAKE_HEADSET = 'Usyn Smoke Headset'
export const MISSING = 'Usyn Smoke Unplugged Output'

const output = (name, extra = {}) => ({
  name,
  outputChannels: 2,
  inputChannels: 0,
  transport: 'builtin',
  isDefault: false,
  ...extra,
})

/**
 * The stub's outputs: its default and headset, `MISSING` while `plugged`, and
 * a real output (BlackHole 16ch; listed, not as the default) when `real`.
 */
export function fakeOutputs({ real = null, plugged = false } = {}) {
  return [
    output(FAKE_DEFAULT, { isDefault: true }),
    output(FAKE_HEADSET, { transport: 'bluetooth', inputChannels: 1 }),
    output(FAKE_HEADSET, { transport: 'bluetooth', outputChannels: 1, inputChannels: 1 }),
    ...(plugged ? [output(MISSING, { transport: 'usb' })] : []),
    ...(real ? [output(real, { transport: 'virtual' })] : []),
  ]
}

export function writeFakeOutputs(file, outputs) {
  return writeFile(file, JSON.stringify(fakeOutputs(outputs)))
}

const SETTINGS_BUTTON = `document.querySelector('button[aria-label="Settings"]')`
const POPOVER_OPEN = `document.getElementById('settings-popover') !== null`
const SELECT = `document.querySelector('#settings-popover .output-select')`
const OPTIONS = `[...(${SELECT}?.options ?? [])].map((option) => option.textContent)`
const NOTICE = `document.querySelector('.device-notice')`
const NOTICE_STATE = `(() => {
  const notice = ${NOTICE}
  if (!notice) return null
  return {
    kind: notice.dataset.kind,
    text: notice.querySelector('.device-notice-text')?.firstChild?.textContent ?? null,
    buttons: [...notice.querySelectorAll('button')].map((el) => el.textContent),
  }
})()`
const NOTICE_BUTTON = (label) =>
  `[...document.querySelectorAll('.device-notice button')].find((el) => el.textContent === ${JSON.stringify(label)})`
const BOOT_BUTTON = `[...document.querySelectorAll('.header button')].find((el) => el.textContent.trim() === 'Boot SC')`
const PILL_READY = `document.querySelector('.session-pill')?.dataset.state === 'ready'`
/** Where focus is, as a short description. */
const FOCUS = `(() => {
  const el = document.activeElement
  if (!el || el === document.body) return 'body'
  return el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : '') + (el.getAttribute('aria-label') ? '[' + el.getAttribute('aria-label') + ']' : '')
})()`
const FOCUS_IN_NOTICE = `Boolean(document.activeElement?.closest?.('.device-notice'))`

const state = (app) => app.eval(`window.usyn.invoke('sc:getState')`)
const settings = (app) => app.eval(`window.usyn.invoke('sc:getSettings')`)

/** What a Settings click that opened nothing met: the button, its center, and what is there. */
const SETTINGS_DIAGNOSIS = `(() => {
  const button = ${SETTINGS_BUTTON}
  const box = button?.getBoundingClientRect()
  const x = box ? box.x + box.width / 2 : null
  const y = box ? box.y + box.height / 2 : null
  const hit = x === null ? null : document.elementFromPoint(x, y)
  return {
    button: button ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height), expanded: button.getAttribute('aria-expanded'), disabled: button.disabled } : null,
    atCenter: hit ? hit.tagName.toLowerCase() + (hit.className ? '.' + String(hit.className).split(' ')[0] : '') + (button?.contains(hit) ? ' (the button)' : '') : null,
    focus: document.activeElement?.tagName.toLowerCase() ?? null,
    documentFocused: document.hasFocus(),
    visibility: document.visibilityState,
    viewport: [innerWidth, innerHeight],
  }
})()`

/**
 * Open Settings with its header button, as a user does. The open is checked:
 * a click that opened nothing is tried once more, and a second miss fails the
 * step here, naming what the click met (SETTINGS_DIAGNOSIS) — never later, as
 * "nothing to click" on a select that was never there (#65 ship).
 */
export async function openSettings(app, { attempts = 2, timeoutMs = 3_000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await app.eval(POPOVER_OPEN)) return true
    await click(app, SETTINGS_BUTTON)
    if (await waitFor(app, POPOVER_OPEN, timeoutMs)) return true
  }
  const met = await app.eval(SETTINGS_DIAGNOSIS)
  throw new Error(
    `audio-output: Settings did not open after ${attempts} clicks on its button: ${JSON.stringify(met)}`,
  )
}

async function closeSettings(app) {
  if (await app.eval(POPOVER_OPEN)) await click(app, SETTINGS_BUTTON)
  return waitFor(app, `!(${POPOVER_OPEN})`)
}

/**
 * @param {object} app the driver
 * @param {{ file: string, realOutput: string | null, onReady: () => Promise<number | null>, onBooted?: (when: string) => Promise<void>, screenshot?: string }} opts
 */
export async function driveAudioOutput(
  app,
  { file, realOutput, onReady, onBooted = async () => {}, screenshot },
) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `audio-output: ${label}`, ok: Boolean(ok), detail })
  const skip = (label, detail) =>
    results.push({ label: `audio-output: ${label}`, ok: true, detail, skipped: true })

  await writeFakeOutputs(file, { real: realOutput, plugged: true })

  // picker: the stub's outputs, each once; opening takes no focus.
  const focusBefore = await app.eval(FOCUS)
  await openSettings(app)
  const expected = [
    `System default (${FAKE_DEFAULT})`,
    FAKE_DEFAULT,
    `${FAKE_HEADSET} (Bluetooth)`,
    MISSING,
    ...(realOutput ? [realOutput] : []),
  ]
  const listed = await waitFor(
    app,
    `JSON.stringify(${OPTIONS}) === ${JSON.stringify(JSON.stringify(expected))}`,
  )
  const options = await app.eval(OPTIONS)
  const focusOpen = await app.eval(FOCUS)
  check(
    'Settings lists System default (naming the default) and each output once, the Bluetooth twins as one marked entry',
    listed,
    JSON.stringify(options),
  )
  check(
    'opening Settings leaves focus on its button (no select or field takes it)',
    !focusOpen.startsWith('select'),
    `before ${focusBefore}, after ${focusOpen}`,
  )

  // saved: picked with the mouse, SC off — saved, focus let go, nothing boots or is raised.
  await pickWithMouse(app, SELECT, MISSING)
  const pickLetGo = !(await app.eval(`document.activeElement === ${SELECT}`))
  const pinned = await waitFor(
    app,
    `window.usyn.invoke('sc:getSettings').then((s) => s.audioOutput === ${JSON.stringify(MISSING)})`,
  )
  await new Promise((resolve) => setTimeout(resolve, 300)) // a boot it must not start would show by now
  const offState = await state(app)
  const noNotice = await app.eval(`${NOTICE} === null`)
  check(
    'an output picked with SC off is saved, the select lets go of focus, and nothing boots or is raised',
    pinned && pickLetGo && !offState?.booted && offState?.sessionState !== 'booting' && noNotice,
    `state ${offState?.sessionState}, notice ${noNotice ? 'none' : 'up'}, select ${pickLetGo ? 'blurred' : 'focused'}`,
  )
  await closeSettings(app)
  // Unplugged: the picker, opened again, keeps the pin.
  await writeFakeOutputs(file, { real: realOutput })
  await openSettings(app)
  const savedShown = await waitFor(
    app,
    `${SELECT}?.value === ${JSON.stringify(MISSING)} && ${OPTIONS}.at(-1) === ${JSON.stringify(`Saved: ${MISSING} (not connected)`)}`,
  )
  check(
    'the pinned output unplugged: the picker keeps it as "Saved: … (not connected)", selected',
    savedShown,
    JSON.stringify(await app.eval(OPTIONS)),
  )
  await closeSettings(app)

  // missing: Boot SC — sclang finds no such output, the prompt comes up and takes no focus.
  await click(app, BOOT_BUTTON)
  // A known baseline: the clicked Boot SC goes disabled while busy, and Chromium
  // drops focus from a disabled control on its own — so start from none.
  await app.eval('document.activeElement?.blur()')
  const missing = await waitFor(app, `${NOTICE}?.dataset.kind === 'missingAtBoot'`, BOOT_MS)
  const notice = await app.eval(NOTICE_STATE)
  const afterMissing = await waitFor(
    app,
    `window.usyn.invoke('sc:getState').then((s) => !s.booted && s.sessionState !== 'booting')`,
  )
  const focusAtNotice = await app.eval(FOCUS)
  check(
    `Boot SC on a missing pin: SC stays off and the notice reads "${MISSING} isn't connected" with [Use ${FAKE_DEFAULT} this time] [Change device…]`,
    missing &&
      afterMissing &&
      notice?.text === `${MISSING} isn't connected` &&
      JSON.stringify(notice?.buttons) ===
        JSON.stringify([`Use ${FAKE_DEFAULT} this time`, 'Change device…']),
    JSON.stringify(notice),
  )
  check(
    'the notice takes no focus: none before it came up, none after',
    focusAtNotice === 'body' && !(await app.eval(FOCUS_IN_NOTICE)),
    `with the notice: ${focusAtNotice}`,
  )
  if (screenshot) await app.screenshot(screenshot)
  await app.key('KeyA', 'down')
  const plays = await waitFor(app, `${STRIP_KEY_AT(60)}?.dataset.state === 'held'`)
  await app.key('KeyA', 'up')
  await waitFor(app, `!${STRIP_KEY_AT(60)}?.dataset.state`)
  check('with the notice up, typing still plays: KeyA lights C4', plays)

  // change: "Change device…" opens Settings and lets go of focus.
  await click(app, NOTICE_BUTTON('Change device…'))
  const opened = await waitFor(app, POPOVER_OPEN)
  check(
    '"Change device…" opens Settings, the notice still up, and lets go of focus',
    opened && (await app.eval(`${NOTICE} !== null`)) && !(await app.eval(FOCUS_IN_NOTICE)),
    `focus ${await app.eval(FOCUS)}`,
  )
  await closeSettings(app)

  // use default: boots on the system default once; the pin stays.
  await click(app, NOTICE_BUTTON(`Use ${FAKE_DEFAULT} this time`))
  const focusAfterUse = await app.eval(FOCUS_IN_NOTICE)
  const ready = await waitFor(app, PILL_READY, BOOT_MS)
  let scsynth = ready ? await onReady() : null
  if (ready) await onBooted('use default, default mode')
  const pin = (await settings(app))?.audioOutput
  check(
    `"Use ${FAKE_DEFAULT} this time" boots SC (Ready), takes the notice down and keeps the pin`,
    ready && (await app.eval(`${NOTICE} === null`)) && pin === MISSING && !focusAfterUse,
    `pin ${JSON.stringify(pin)}, scsynth ${scsynth}`,
  )
  if (!ready) return results

  if (!realOutput) {
    for (const clause of ['pick', 'disconnected', 'reboot']) {
      skip(clause, 'no real output to pin (BlackHole 16ch): nothing to boot a pin on')
    }
    return results
  }

  // pick: the real output (BlackHole 16ch), picked with the mouse — saved, SC rebooted onto it.
  await openSettings(app)
  await waitFor(app, `${OPTIONS}.includes(${JSON.stringify(realOutput)})`)
  await pickWithMouse(app, SELECT, realOutput)
  const selectLetGo = !(await app.eval(`document.activeElement === ${SELECT}`))
  const saved = await waitFor(
    app,
    `window.usyn.invoke('sc:getSettings').then((s) => s.audioOutput === ${JSON.stringify(realOutput)})`,
  )
  const before = scsynth
  let rebooted = false
  const deadline = Date.now() + BOOT_MS
  while (!rebooted && Date.now() < deadline) {
    if (await app.eval(PILL_READY)) {
      const now = await onReady()
      if (now !== null && now !== before) {
        scsynth = now
        rebooted = true
        break
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  // pids.json names the new scsynth at its spawn, before ready: wait for the pill again.
  rebooted = rebooted && (await waitFor(app, PILL_READY, BOOT_MS)) !== null
  if (rebooted) await onBooted('pick, pinned')
  await closeSettings(app)
  check(
    `picking "${realOutput}" lets go of focus, saves the pin and reboots SC onto it (a new scsynth, Ready)`,
    selectLetGo && saved && rebooted,
    `select ${selectLetGo ? 'blurred' : 'still focused'}, saved ${Boolean(saved)}, scsynth ${before} → ${scsynth}`,
  )
  if (!rebooted) return results

  // disconnected: the pinned output gone from the listing — SC stops, the notice says so.
  await writeFakeOutputs(file, {})
  const lost = await waitFor(app, `${NOTICE}?.dataset.kind === 'disconnected'`, VANISH_MS)
  const lostNotice = await app.eval(NOTICE_STATE)
  const stopped = await waitFor(app, `window.usyn.invoke('sc:getState').then((s) => !s.booted)`)
  check(
    `the pinned output vanishing stops SC: "${realOutput} disconnected" with [Reboot], no switch`,
    lost &&
      stopped &&
      lostNotice?.text === `${realOutput} disconnected` &&
      JSON.stringify(lostNotice?.buttons) === '["Reboot"]',
    JSON.stringify(lostNotice),
  )
  if (!lost) return results

  // reboot: the output back, Reboot — Ready on it again.
  await writeFakeOutputs(file, { real: realOutput })
  await click(app, NOTICE_BUTTON('Reboot'))
  const back = await waitFor(app, PILL_READY, BOOT_MS)
  const after = back ? await onReady() : null
  if (back) await onBooted('Reboot, pinned')
  check(
    'Reboot boots SC on the pin again (Ready), takes the notice down and lets go of focus',
    back && (await app.eval(`${NOTICE} === null`)) && !(await app.eval(FOCUS_IN_NOTICE)),
    `scsynth ${after}`,
  )
  return results
}
