/**
 * The app smoke's Web MIDI clauses (#29). No controller is needed: after the
 * real permission checks, a fake Web MIDI is put in the page through the
 * driver's CDP session (Page.addScriptToEvaluateOnNewDocument + a reload) —
 * the app has no test hook of its own. The fake's inputs are plugged,
 * unplugged and played from here (`window.__fakeMidi`); every check reads
 * the page (key states, the MIDI indicator) and what main or a WS (MCP-style)
 * client holds.
 *
 *   driveMidiPermissions(app)    drive phase, real Web MIDI, SC off:
 *     grant       requestMIDIAccess({ sysex: false }) resolves; the indicator
 *                 reads ready (not "MIDI unavailable")
 *     no sysex    requestMIDIAccess({ sysex: true }) is refused, and the
 *                 permission reads denied (midi itself granted)
 *     velocity    the velocity curve pick (#168): Hard by a real pick (main
 *     curve       says hard, the select lets go of focus); Fixed, then 9, 0,
 *                 Enter in its field (main says fixed 90); with the Code
 *                 drawer open, Escape in the field leaves it open; back to
 *                 the starting setting (Linear)
 *     soft depth  Settings' Soft pedal pick (#169): 40% by a real pick (main
 *                 says 0.4, the select lets go of focus), then back to 60%
 *
 *   driveMidiLive(app, client)   auto-boot, SC up (master at −90 dB):
 *     fake MIDI, notes, pedal, wheels (a MIDI wheel moved after the typed
 *     bend and mod keys takes over, #163), CC123, unplug mid-note (with the
 *     pedal down, typing must still release), blur, choosing one input,
 *     the LED re-rendering nothing. MIDI learn (#93): a real
 *     right-click on the Cutoff knob opens its menu; Learn MIDI
 *     arms it (typing still plays, the pedal and the wheel bind
 *     nothing); the next CC binds it without moving it, moves
 *     it once it crosses the knob (pickup), and the badge shows
 *     the controller; Unlearn frees it; Escape stops a knob
 *     waiting. A WS client's velocityCurve request is refused (#168).
 *     Sostenuto (CC66, #169): only the note held as it goes down rings
 *     past its key-up (outlined); the soft pedal (CC67) plays a note and
 *     lets it go as usual; neither ever binds a knob waiting to learn.
 *     The Xone:K2 layout: a fake K2 (an input and an output named XONE:K2)
 *     is taken as the controller: its LEDs are lit at once, unscheduled; a
 *     switch never starts a voice; the second column's top button makes FM
 *     active and its mute button mutes FM's strip, each with its LED; the
 *     fader takes the level once it crosses it; the indicator's tooltip names
 *     the page; in Engine mode the param a pot is turning is outlined (dashed
 *     until the pot has caught it) and the outline goes. Switched off in Settings, the LEDs go out and the K2 plays
 *     notes again; then back on, FM unmuted and at 0 dB, the K2 unplugged.
 *     Leaves one fake input plugged
 *     (`smoke-keys`), every note released and the pedal up.
 *
 *   holdPedalForCrash(app) / pedalAfterCrash(client)   for the renderer-crash clause.
 *
 * Each drive* returns one { label, ok, detail } per check.
 */
import { fromNorm, getEngine } from '@usyn/sc-core/engines'
import { openSettings } from './app-smoke-audio.mjs'
import { centerOf, click, KNOB, pickWithMouse, until, waitFor } from './app-smoke-panel.mjs'

const TIMEOUT_MS = 10_000
/** Long enough for many 30 Hz voices frames — proving a note did NOT start. */
const NO_VOICE_SETTLE_MS = 500
const STRIP = '.keyboard-strip'
// The MIDI input's label and the velocity curve's both carry .midi-picker (#168): each by its own class.
const PICKER = `document.querySelector('${STRIP} .midi-status')`
const MIDI_SELECT = `document.querySelector('${STRIP} .midi-status select')`
const CURVE_SELECT = `document.querySelector('${STRIP} .velocity-curve-picker select')`
const FIXED_FIELD = `document.querySelector('${STRIP} .velocity-fixed input')`
const CODE_DRAWER = `document.querySelector('.code-drawer')`
const LED = `document.querySelector('${STRIP} .midi-dot')`
const STATE_OF = (note) =>
  `(document.querySelector('${STRIP} .key[data-midi="${note}"]')?.dataset.state ?? null)`
const PRIMARY = 'smoke-keys'
const SECOND = 'smoke-pads'

/**
 * Runs IN THE PAGE before its scripts (serialized): a Web MIDI the smoke
 * drives. `navigator.requestMIDIAccess` resolves a fake MIDIAccess whose
 * inputs `window.__fakeMidi` plugs (`plug(id, name)`), unplugs (`unplug(id)`)
 * and plays (`send(id, bytes)`); `requests` keeps every options object the app asked with.
 */
function installFakeMidi() {
  const access = new EventTarget()
  const ports = new Map()
  access.inputs = ports
  const outputs = new Map()
  access.outputs = outputs
  access.sysexEnabled = false
  const requests = []
  const changed = (port) => {
    const event = new Event('statechange')
    Object.defineProperty(event, 'port', { value: port })
    access.dispatchEvent(event)
  }
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    configurable: true,
    value: (options) => {
      requests.push(options ?? null)
      return Promise.resolve(access)
    },
  })
  window.__fakeMidi = {
    requests,
    plug(id, name) {
      const port = ports.get(id) ?? Object.assign(new EventTarget(), { id, name, type: 'input' })
      port.state = 'connected'
      ports.set(id, port)
      changed(port)
    },
    unplug(id) {
      const port = ports.get(id)
      if (!port) return
      port.state = 'disconnected'
      changed(port)
    },
    /** An output that keeps what is sent to it (`sentTo(id)`): a controller's LEDs. */
    plugOut(id, name) {
      const port = { id, name, type: 'output', state: 'connected', sent: [] }
      port.send = (data, timestamp) =>
        port.sent.push({ data: [...data], timed: timestamp !== undefined })
      outputs.set(id, port)
      changed(port)
    },
    unplugOut(id) {
      const port = outputs.get(id)
      if (!port) return
      port.state = 'disconnected'
      changed(port)
    },
    sentTo(id) {
      return outputs.get(id)?.sent ?? null
    },
    send(id, bytes) {
      const port = ports.get(id)
      if (port?.state !== 'connected') return false
      const event = new Event('midimessage')
      Object.defineProperty(event, 'data', { value: Uint8Array.from(bytes) })
      port.dispatchEvent(event)
      return true
    },
  }
}

/** What the real Web MIDI permission gives this page (before any fake is installed). */
function probePermissions() {
  const settle = (promise, ms) =>
    Promise.race([
      promise.then(
        (value) => ({ ok: true, value }),
        (err) => ({ ok: false, error: `${err?.name}: ${err?.message}` }),
      ),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'timeout' }), ms)),
    ])
  return (async () => {
    const plain = await settle(navigator.requestMIDIAccess({ sysex: false }), 5000)
    const sysex = await settle(navigator.requestMIDIAccess({ sysex: true }), 5000)
    const query = async (descriptor) =>
      (await settle(navigator.permissions.query(descriptor), 2000)).value?.state ?? null
    return {
      plain: plain.ok
        ? { inputs: plain.value.inputs.size, sysexEnabled: plain.value.sysexEnabled }
        : plain,
      sysex: sysex.ok ? 'GRANTED' : sysex.error,
      midiState: await query({ name: 'midi', sysex: false }),
      sysexState: await query({ name: 'midi', sysex: true }),
    }
  })()
}

/** Drive phase, SC off: the real Web MIDI permission, as main's handlers decide it. */
export async function driveMidiPermissions(app) {
  const checks = []
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail })
  const indicator = await waitFor(
    app,
    `${PICKER}?.dataset.status === 'ready' && ${PICKER}.dataset.status`,
    TIMEOUT_MS,
  )
  const probe = await app.eval(`(${probePermissions.toString()})()`)
  check(
    'drive: Web MIDI is granted to the app page without SysEx — requestMIDIAccess({ sysex: false }) resolves with sysexEnabled false, the MIDI indicator reads ready, the midi permission reads granted (#29)',
    indicator === 'ready' &&
      typeof probe?.plain?.inputs === 'number' &&
      probe.plain.sysexEnabled === false &&
      probe.midiState === 'granted',
    JSON.stringify({ indicator, probe }),
  )
  check(
    'drive: SysEx is never granted — requestMIDIAccess({ sysex: true }) is refused and its permission reads denied (#29, D13)',
    typeof probe?.sysex === 'string' && probe.sysex !== 'GRANTED' && probe.sysexState === 'denied',
    JSON.stringify(probe),
  )
  for (const entry of await driveVelocityCurveOff(app)) checks.push(entry)
  for (const entry of await driveSoftDepthOff(app)) checks.push(entry)
  return checks
}

const SOFT_DEPTH_SELECT = `document.querySelector('#settings-popover .soft-depth-select')`

/**
 * Drive phase, SC off: the soft pedal's depth in Settings (#169), by a real
 * pick. Leaves main's depth as it found it (60%) and Settings closed.
 */
async function driveSoftDepthOff(app) {
  const checks = []
  const check = (label, ok, detail) =>
    checks.push({ label: `drive: soft pedal depth: ${label}`, ok: Boolean(ok), detail })
  const depthIs = async (depth) => {
    let last = null
    const ok = await until(async () => {
      last = await mainCurve(app)
      return last?.softDepth === depth
    })
    return { ok, last }
  }
  const opened = await openSettings(app)
  const shown = await waitFor(
    app,
    `${SOFT_DEPTH_SELECT} && !${SOFT_DEPTH_SELECT}.disabled && ${SOFT_DEPTH_SELECT}.value`,
  )
  await pickWithMouse(app, SOFT_DEPTH_SELECT, '0.4')
  const forty = await depthIs(0.4)
  const letGo = await waitFor(app, `document.activeElement !== ${SOFT_DEPTH_SELECT}`)
  const label = await app.eval(`${SOFT_DEPTH_SELECT}?.selectedOptions[0]?.textContent ?? null`)
  await pickWithMouse(app, SOFT_DEPTH_SELECT, '0.6')
  const back = await depthIs(0.6)
  await app.key('Escape')
  const closed = await waitFor(app, `document.getElementById('settings-popover') === null`)
  check(
    'Settings shows the Soft pedal pick at 60%; picking 40% sets main’s depth to 0.4 and lets go of focus; 60% puts it back',
    opened && shown === '0.6' && forty.ok && letGo && label === '40%' && back.ok && closed,
    JSON.stringify({ opened, shown, forty: forty.last, letGo, label, back: back.last, closed }),
  )
  return checks
}

/** Main's velocity curve setting (#168), from its snapshot. */
const mainCurve = (app) =>
  app.eval(`window.usyn.invoke('sc:getSnapshot').then((s) => s.engine.velocityCurve ?? null)`)

/**
 * Drive phase, SC off: the velocity curve pick beside the MIDI input (#168),
 * driven with real clicks and keys. Leaves main's setting as it found it (Linear).
 */
async function driveVelocityCurveOff(app) {
  const checks = []
  const check = (label, ok, detail) =>
    checks.push({ label: `drive: velocity curve: ${label}`, ok: Boolean(ok), detail })
  const mainSays = async (curve, fixed) => {
    let last = null
    const ok = await until(async () => {
      last = await mainCurve(app)
      return last?.curve === curve && (fixed === undefined || last.fixed === fixed)
    })
    return { ok, last }
  }
  /** Focus the fixed field with a real click where it shows; by focus() when a layer covers it. */
  const focusField = async () => {
    const at = await centerOf(app, FIXED_FIELD)
    const hit = at
      ? await app.eval(`document.elementFromPoint(${at.x}, ${at.y}) === ${FIXED_FIELD}`)
      : false
    if (hit) await click(app, FIXED_FIELD)
    else await app.eval(`${FIXED_FIELD}.focus()`)
    return waitFor(app, `document.activeElement === ${FIXED_FIELD}`)
  }
  /** Empty the field with real keys: caret to the end, then Backspace (a 1–127 has 3 digits at most). */
  const clearField = async () => {
    for (let i = 0; i < 4; i++) await app.key('ArrowRight')
    for (let i = 0; i < 4; i++) await app.key('Backspace')
  }
  const fieldValue = () => app.eval(`${FIXED_FIELD}?.value ?? null`)

  await waitFor(app, `${CURVE_SELECT} && !${CURVE_SELECT}.disabled`)
  const start = await mainCurve(app)
  await pickWithMouse(app, CURVE_SELECT, 'hard')
  const hard = await mainSays('hard')
  const letGo = await waitFor(app, `document.activeElement !== ${CURVE_SELECT}`)
  check(
    'picking Hard sets main’s curve to hard, and the select lets go of focus (keys play notes next)',
    hard.ok && letGo,
    JSON.stringify({ main: hard.last, letGo }),
  )

  await pickWithMouse(app, CURVE_SELECT, 'fixed')
  const fixedShown = await waitFor(app, `${FIXED_FIELD} !== null`)
  const focused = fixedShown ? await focusField() : null
  await clearField()
  await app.key('Digit9')
  await app.key('Digit0')
  await app.key('Enter')
  const ninety = await mainSays('fixed', 90)
  const blurred = await waitFor(app, `document.activeElement !== ${FIXED_FIELD}`)
  check(
    'picking Fixed shows the velocity field; 9, 0 and Enter typed in it set main to fixed 90 and let go of focus',
    fixedShown && focused && ninety.ok && blurred,
    JSON.stringify({ fixedShown, focused, main: ninety.last, blurred }),
  )

  // Escape in the field is the field's own: the open Code drawer stays open.
  await app.clickText('Code')
  const opened = await waitFor(app, `${CODE_DRAWER}?.dataset.open === 'true'`)
  const refocused = await focusField()
  await clearField()
  await app.key('Digit5')
  await app.key('Escape')
  const stillOpen = await app.eval(`${CODE_DRAWER}?.dataset.open === 'true'`)
  const putBack = await waitFor(app, `${FIXED_FIELD}?.value === '90'`)
  const kept = await mainCurve(app)
  check(
    'with the Code drawer open, Escape in the fixed field puts 90 back and leaves the drawer open',
    opened && refocused && stillOpen && putBack && kept?.curve === 'fixed' && kept.fixed === 90,
    JSON.stringify({ opened, refocused, stillOpen, value: await fieldValue(), main: kept }),
  )
  // A second Escape, from outside the field, closes the drawer as it always does.
  await app.key('Escape')
  const closed = await waitFor(app, `${CODE_DRAWER}?.dataset.open === 'false'`)

  // Back to the setting it started on (Linear, fixed 100 on a fresh store), so later
  // clauses play MIDI notes as sent and the store holds what it held before.
  const startFixed = start?.fixed ?? 100
  if (startFixed !== 90) {
    await focusField()
    await clearField()
    for (const digit of String(startFixed)) await app.key(`Digit${digit}`)
    await app.key('Enter')
    await mainSays('fixed', startFixed)
  }
  await pickWithMouse(app, CURVE_SELECT, start?.curve ?? 'linear')
  const restored = await mainSays(start?.curve ?? 'linear', startFixed)
  check(
    'the drawer closes on the next Escape, and picking the starting curve back puts main back on it, its fixed velocity too',
    closed && restored.ok && start?.curve === 'linear',
    JSON.stringify({ closed, start, main: restored.last }),
  )
  return checks
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Voices a frame holds for sources matching `match`, as engine:note:state. */
function voicesOf(frame, match) {
  return frame.data.voices
    .filter((voice) => match(voice.source))
    .map((voice) => `${voice.engine}:${voice.note}:${voice.state}`)
}
const isMidi = (source) => source.startsWith('midi:')

/** Auto-boot, SC up: the fake controller plays the instrument. */
export async function driveMidiLive(app, client) {
  const checks = []
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail })
  const fake = (call) => app.eval(`window.__fakeMidi.${call}`)
  const play = (id, ...bytes) => fake(`send(${JSON.stringify(id)}, ${JSON.stringify(bytes)})`)
  const voiceFrames = () => client.eventsOf('voices')
  /** The latest voices frame, as engine:note:state for MIDI sources (null before any). */
  const lastMidi = () => {
    const frame = voiceFrames().at(-1)
    return frame ? voicesOf(frame, isMidi) : null
  }
  const lastTyping = () => {
    const frame = voiceFrames().at(-1)
    return frame ? voicesOf(frame, (source) => source === 'typing') : null
  }
  const has = (list, entry) => Array.isArray(list) && list.includes(entry)
  const rack = async () => (await client.request('engine', { op: 'list' })).result?.state

  await client.request('engine', { op: 'select', engine: 'subtractive' })

  // The velocity curve is the hardware setup's (#168): a WS (MCP-style) client can't set it.
  // Here, not in the SC-off drive clause, because that clause is given no WS client.
  const curveBefore = (await rack())?.velocityCurve
  const curveReply = await client.request('engine', { op: 'velocityCurve', curve: 'hard' })
  const curveAfter = (await rack())?.velocityCurve
  check(
    'auto-boot: a WS client’s engine velocityCurve request is refused and leaves main’s curve as it was (#168)',
    /engine op 'velocityCurve' is the window's alone/.test(curveReply.error?.message ?? '') &&
      curveBefore !== undefined &&
      JSON.stringify(curveAfter) === JSON.stringify(curveBefore),
    JSON.stringify({ error: curveReply.error, before: curveBefore, after: curveAfter }),
  )

  // Fake MIDI from here on: a reload brings the page up on it.
  await app.addScriptOnNewDocument(`(${installFakeMidi.toString()})()`)
  await app.reload()
  const ready = await waitFor(
    app,
    `window.__fakeMidi && ${PICKER}?.dataset.status === 'ready' && document.querySelectorAll('.rail-item').length === 11`,
    TIMEOUT_MS,
  )
  await fake(`plug('${PRIMARY}', 'Smoke Keys')`)
  const listed = await waitFor(
    app,
    `(() => {
      const select = ${MIDI_SELECT}
      const names = [...(select?.options ?? [])].map((option) => option.textContent)
      return select && select.value === '' && !select.disabled && names.includes('Smoke Keys') && ${LED}?.dataset.live === 'true' && names
    })()`,
    TIMEOUT_MS,
  )
  const requests = await fake('requests')
  check(
    'auto-boot: a plugged MIDI input is listed in the MIDI indicator, "All inputs" chosen, its dot live; the app asked for access with sysex: false only (#29)',
    ready && listed && JSON.stringify(requests) === '[{"sysex":false}]',
    JSON.stringify({ ready, listed, requests }),
  )

  // Notes: a note-on is a held midi voice and lights its key; the note-off ends it.
  let from = voiceFrames().length
  await play(PRIMARY, 0x90, 60, 100)
  const heldVoice = await until(() => has(lastMidi(), 'subtractive:60:held'), TIMEOUT_MS)
  const heldKey = await waitFor(app, `${STATE_OF(60)} === 'held'`, TIMEOUT_MS)
  const led = await app.eval(`${LED}?.dataset.active ?? null`)
  await play(PRIMARY, 0x80, 60, 64)
  const ended = await until(
    () => voiceFrames().length > from && !lastMidi()?.some((v) => v.endsWith(':held')),
    TIMEOUT_MS,
  )
  const cleared = await waitFor(app, `${STATE_OF(60)} === null`, TIMEOUT_MS)
  check(
    'auto-boot: a MIDI note-on is a held voice on a midi:* source in main (seen by a WS client) and lights its key, the activity LED blinks; the note-off (release velocity dropped) ends it and clears the key (#29)',
    heldVoice && heldKey && led === 'true' && ended && cleared,
    JSON.stringify({ heldVoice, heldKey, led, ended, cleared, last: lastMidi() }),
  )

  // Velocity 0 is a note-off.
  await play(PRIMARY, 0x90, 62, 90)
  const v0held = await until(() => has(lastMidi(), 'subtractive:62:held'), TIMEOUT_MS)
  await play(PRIMARY, 0x90, 62, 0)
  const v0ended = await until(() => !has(lastMidi(), 'subtractive:62:held'), TIMEOUT_MS)
  check(
    'auto-boot: a MIDI note-on at velocity 0 ends the note (#29)',
    v0held && v0ended,
    JSON.stringify({ v0held, v0ended }),
  )

  // Sustain pedal (CC64): a note let go under it is sustained (outlined) until it lifts.
  await play(PRIMARY, 0x90, 64, 100)
  await until(() => has(lastMidi(), 'subtractive:64:held'), TIMEOUT_MS)
  await play(PRIMARY, 0xb0, 64, 127)
  await play(PRIMARY, 0x80, 64, 0)
  const sustainedVoice = await until(() => has(lastMidi(), 'subtractive:64:sustained'), TIMEOUT_MS)
  const sustainedKey = await waitFor(app, `${STATE_OF(64)} === 'sustained'`, TIMEOUT_MS)
  const pedalDown = (await rack())?.sustain
  await play(PRIMARY, 0xb0, 64, 0)
  const pedalReleased = await until(() => !has(lastMidi(), 'subtractive:64:sustained'), TIMEOUT_MS)
  const pedalCleared = await waitFor(app, `${STATE_OF(64)} === null`, TIMEOUT_MS)
  const pedalUp = (await rack())?.sustain
  check(
    'auto-boot: CC64 ≥ 64 holds a released MIDI note sustained (outlined on the strip, sustain on in main); CC64 < 64 ends it (#29)',
    sustainedVoice &&
      sustainedKey &&
      pedalDown === true &&
      pedalReleased &&
      pedalCleared &&
      pedalUp === false,
    JSON.stringify({
      sustainedVoice,
      sustainedKey,
      pedalDown,
      pedalReleased,
      pedalCleared,
      pedalUp,
    }),
  )

  // Sostenuto (CC66, #169): the note held as it goes down rings past its key-up, outlined
  // like a sustained one; a note pressed after it releases at once; pedal-up ends the first.
  await play(PRIMARY, 0x90, 65, 100)
  await until(() => has(lastMidi(), 'subtractive:65:held'), TIMEOUT_MS)
  await play(PRIMARY, 0xb0, 66, 127)
  await play(PRIMARY, 0x90, 67, 100)
  await until(() => has(lastMidi(), 'subtractive:67:held'), TIMEOUT_MS)
  await play(PRIMARY, 0x80, 65, 0)
  await play(PRIMARY, 0x80, 67, 0)
  const sostenuto = {}
  sostenuto.caught = await until(
    () => has(lastMidi(), 'subtractive:65:sustained') && !has(lastMidi(), 'subtractive:67:held'),
    TIMEOUT_MS,
  )
  sostenuto.laterReleased = !has(lastMidi(), 'subtractive:67:sustained')
  sostenuto.outlined = await waitFor(app, `${STATE_OF(65)} === 'sustained'`, TIMEOUT_MS)
  sostenuto.laterCleared = await waitFor(app, `${STATE_OF(67)} === null`, TIMEOUT_MS)
  // It is no sustain pedal: main's sustain stays up.
  sostenuto.sustainUp = (await rack())?.sustain === false
  await play(PRIMARY, 0xb0, 66, 0)
  sostenuto.released = await until(() => !has(lastMidi(), 'subtractive:65:sustained'), TIMEOUT_MS)
  sostenuto.cleared = await waitFor(app, `${STATE_OF(65)} === null`, TIMEOUT_MS)
  check(
    'auto-boot: CC66 (sostenuto) holds only the note held as it went down — outlined on the strip, sustain still off in main — while the note pressed after it releases at once; CC66 < 64 ends the held one (#169)',
    Object.values(sostenuto).every(Boolean),
    JSON.stringify({ sostenuto, last: lastMidi() }),
  )

  // The soft pedal (CC67, #169): this proves only that a note under it plays and lets go as
  // usual, and pedal-up leaves nothing held. Voice frames carry no velocity, so it can't see
  // the level: the rack's and the host's unit tests prove the note is softer.
  await play(PRIMARY, 0xb0, 67, 127)
  await play(PRIMARY, 0x90, 69, 100)
  const softHeld = await until(() => has(lastMidi(), 'subtractive:69:held'), TIMEOUT_MS)
  await play(PRIMARY, 0x80, 69, 0)
  const softEnded = await until(() => !has(lastMidi(), 'subtractive:69:held'), TIMEOUT_MS)
  await play(PRIMARY, 0xb0, 67, 0)
  const softCleared = await waitFor(app, `${STATE_OF(69)} === null`, TIMEOUT_MS)
  check(
    'auto-boot: a MIDI note played under CC67 (the soft pedal) is held and ends on its note-off, never sustained (#169)',
    softHeld && softEnded && softCleared && !has(lastMidi(), 'subtractive:69:sustained'),
    JSON.stringify({ softHeld, softEnded, softCleared, last: lastMidi() }),
  )

  // Wheels: pitch bend (14-bit) → −1..1 and CC1 → 0..1 reach the rack; centred again.
  await play(PRIMARY, 0xe0, 0x7f, 0x7f)
  await play(PRIMARY, 0xb0, 1, 127)
  const wheels = await until(async () => {
    const state = await rack()
    return state?.bend === 1 && state.mod === 1
  }, TIMEOUT_MS)
  await play(PRIMARY, 0xe0, 0x00, 0x40)
  await play(PRIMARY, 0xb0, 1, 0)
  const centred = await until(async () => {
    const state = await rack()
    return state?.bend === 0 && state.mod === 0
  }, TIMEOUT_MS)
  check(
    'auto-boot: pitch bend full up reaches main as bend 1 and the mod wheel as mod 1; centred, both read 0 (#29)',
    wheels && centred,
    JSON.stringify({ wheels, centred, state: await rack() }),
  )

  // The typed bend and mod keys and a MIDI wheel share one value (#163): the last mover wins.
  // Real key 2 held bends +1, the MIDI wheel moved then takes it to −1 with the key still down;
  // key 8 sets mod 1 and the MIDI mod wheel moved after takes it to 0.
  const wheelIs = (field, value) => until(async () => (await rack())?.[field] === value, TIMEOUT_MS)
  await app.eval(`document.activeElement?.blur()`)
  const takeover = {}
  await app.key('Digit2', 'down')
  takeover.keyBends = await wheelIs('bend', 1)
  await play(PRIMARY, 0xe0, 0x00, 0x00)
  takeover.midiTakesBend = await wheelIs('bend', -1)
  await app.key('Digit2', 'up')
  takeover.keyUpCentres = await wheelIs('bend', 0)
  await app.key('Digit8', 'press')
  takeover.keyMods = await wheelIs('mod', 1)
  await play(PRIMARY, 0xb0, 1, 0)
  takeover.midiTakesMod = await wheelIs('mod', 0)
  await play(PRIMARY, 0xe0, 0x00, 0x40)
  check(
    'auto-boot: real key 2 bends +1 and a MIDI pitch wheel moved while it is held takes the bend to −1; key 8 sets mod 1 and the MIDI mod wheel moved after takes it to 0 — one shared value, the last mover wins (#163)',
    Object.values(takeover).every(Boolean),
    JSON.stringify({ takeover, state: await rack() }),
  )

  // CC123: this input's notes end; an MCP note playing beside them does not.
  const mcpPhrase = client.request('engine', {
    op: 'playNotes',
    notes: [{ note: 72, velocity: 64, start: 0, duration: 2 }],
  })
  await play(PRIMARY, 0x90, 48, 100)
  await play(PRIMARY, 0x90, 52, 100)
  const both = await until(() => {
    const frame = voiceFrames().at(-1)
    return (
      frame &&
      has(voicesOf(frame, isMidi), 'subtractive:48:held') &&
      has(voicesOf(frame, isMidi), 'subtractive:52:held') &&
      has(
        voicesOf(frame, (source) => source.startsWith('play:')),
        'subtractive:72:held',
      )
    )
  }, TIMEOUT_MS)
  await play(PRIMARY, 0xb0, 123, 0)
  const allOff = await until(() => {
    const frame = voiceFrames().at(-1)
    return (
      frame &&
      !voicesOf(frame, isMidi).some((voice) => voice.endsWith(':held')) &&
      has(
        voicesOf(frame, (source) => source.startsWith('play:')),
        'subtractive:72:held',
      )
    )
  }, TIMEOUT_MS)
  const phrase = await mcpPhrase
  check(
    'auto-boot: CC123 (all notes off) ends that input’s held notes while a WS (MCP) playNotes note plays on (#29)',
    both && allOff && phrase.result?.played?.notes === 1,
    JSON.stringify({ both, allOff, played: phrase.result?.played ?? phrase.error }),
  )

  // Unplugged mid-note: its note ends (no note-off will ever come) and it leaves the list.
  await play(PRIMARY, 0x90, 55, 100)
  const unplugHeld = await until(() => has(lastMidi(), 'subtractive:55:held'), TIMEOUT_MS)
  await fake(`unplug('${PRIMARY}')`)
  const unplugEnded = await until(() => !has(lastMidi(), 'subtractive:55:held'), TIMEOUT_MS)
  const unplugCleared = await waitFor(app, `${STATE_OF(55)} === null`, TIMEOUT_MS)
  const unlisted = await waitFor(
    app,
    `![...(${MIDI_SELECT}?.options ?? [])].some((option) => option.textContent === 'Smoke Keys') && ${LED}?.dataset.live !== 'true'`,
    TIMEOUT_MS,
  )
  check(
    'auto-boot: unplugging a MIDI input mid-note ends its note, clears its key and drops it from the indicator (#29, D13)',
    unplugHeld && unplugEnded && unplugCleared && unlisted,
    JSON.stringify({ unplugHeld, unplugEnded, unplugCleared, unlisted }),
  )

  // The Wave-0 bug, end to end: unplugged with the pedal down, the pedal must lift — or
  // every later note-off, musical typing's included, would be deferred forever.
  await fake(`plug('${PRIMARY}', 'Smoke Keys')`)
  await waitFor(app, `${LED}?.dataset.live === 'true'`, TIMEOUT_MS)
  await play(PRIMARY, 0xb0, 64, 127)
  await until(async () => (await rack())?.sustain === true, TIMEOUT_MS)
  await app.key('KeyA', 'down')
  await until(() => has(lastTyping(), 'subtractive:60:held'), TIMEOUT_MS)
  await app.key('KeyA', 'up')
  const typedSustained = await until(
    () => has(lastTyping(), 'subtractive:60:sustained'),
    TIMEOUT_MS,
  )
  await fake(`unplug('${PRIMARY}')`)
  const typedReleased = await until(
    () => !has(lastTyping(), 'subtractive:60:sustained'),
    TIMEOUT_MS,
  )
  const pedalLifted = (await rack())?.sustain
  from = voiceFrames().length
  await app.key('KeyS', 'down')
  await until(() => has(lastTyping(), 'subtractive:62:held'), TIMEOUT_MS)
  await app.key('KeyS', 'up')
  const afterEnded = await until(
    () => voiceFrames().length > from && !lastTyping()?.some((voice) => voice.includes(':62:held')),
    TIMEOUT_MS,
  )
  const neverSustained = !voiceFrames()
    .slice(from)
    .some((frame) =>
      voicesOf(frame, (source) => source === 'typing').includes('subtractive:62:sustained'),
    )
  check(
    'auto-boot: a typed note let go under a MIDI pedal is sustained; unplugging that input lifts the pedal (main: sustain off), ending it — and the next typed note releases at once, never sustained (#29 Wave-0 note, #23 review)',
    typedSustained && typedReleased && pedalLifted === false && afterEnded && neverSustained,
    JSON.stringify({ typedSustained, typedReleased, pedalLifted, afterEnded, neverSustained }),
  )

  // Window blur: MIDI notes and the pedal are released too.
  await fake(`plug('${PRIMARY}', 'Smoke Keys')`)
  await waitFor(app, `${LED}?.dataset.live === 'true'`, TIMEOUT_MS)
  await play(PRIMARY, 0x90, 57, 100)
  await play(PRIMARY, 0xb0, 64, 127)
  const blurHeld = await until(() => has(lastMidi(), 'subtractive:57:held'), TIMEOUT_MS)
  await app.eval(`window.dispatchEvent(new Event('blur'))`)
  const blurEnded = await until(
    () => !lastMidi()?.some((voice) => voice.includes(':57:')),
    TIMEOUT_MS,
  )
  const blurPedal = (await rack())?.sustain
  await play(PRIMARY, 0xb0, 64, 0)
  check(
    'auto-boot: a window blur releases a held MIDI note and lifts its pedal (stuck-note safety, D13)',
    blurHeld && blurEnded && blurPedal === false,
    JSON.stringify({ blurHeld, blurEnded, blurPedal }),
  )

  // One input: picked in the indicator (saved in settings), only it plays.
  await fake(`plug('${SECOND}', 'Smoke Pads')`)
  const twoListed = await waitFor(
    app,
    `[...(${MIDI_SELECT}?.options ?? [])].some((option) => option.value === '${SECOND}')`,
    TIMEOUT_MS,
  )
  await pickWithMouse(app, MIDI_SELECT, SECOND)
  const saved = await until(
    async () => (await app.eval(`window.usyn.invoke('sc:getSettings')`))?.midiInput === SECOND,
    TIMEOUT_MS,
  )
  const blurred = await app.eval(`document.activeElement !== ${MIDI_SELECT}`)
  from = voiceFrames().length
  await play(PRIMARY, 0x90, 59, 100)
  await sleep(NO_VOICE_SETTLE_MS)
  const otherSilent = !voiceFrames()
    .slice(from)
    .some((frame) => voicesOf(frame, isMidi).some((voice) => voice.includes(':59:')))
  await play(SECOND, 0x90, 61, 100)
  const chosenPlays = await until(() => has(lastMidi(), 'subtractive:61:held'), TIMEOUT_MS)
  await play(SECOND, 0x80, 61, 0)
  await play(PRIMARY, 0x80, 59, 0)
  await until(() => !lastMidi()?.some((voice) => voice.endsWith(':held')), TIMEOUT_MS)
  await pickWithMouse(app, MIDI_SELECT, '')
  const backToAll = await until(
    async () => (await app.eval(`window.usyn.invoke('sc:getSettings')`))?.midiInput === null,
    TIMEOUT_MS,
  )
  check(
    'auto-boot: one MIDI input chosen in the indicator is saved (settings midiInput) and plays alone — the other input starts no voice; the select lets go of focus; "All inputs" is saved back as null (#29)',
    twoListed && saved && blurred && otherSilent && chosenPlays && backToAll,
    JSON.stringify({ twoListed, saved, blurred, otherSilent, chosenPlays, backToAll }),
  )
  await fake(`unplug('${SECOND}')`)

  // The LED blinks in the DOM: a burst of messages re-renders nothing.
  const renders = () => app.eval('({ ...window.__usynRenders })')
  const before = await renders()
  const burst = await app.eval(`(() => {
    let lit = 0
    for (let i = 0; i < 200; i++) {
      window.__fakeMidi.send('${PRIMARY}', [0xb0, 7, i % 128])
      if (${LED}?.dataset.active === 'true') lit++
    }
    return lit
  })()`)
  await sleep(200)
  const after = await renders()
  const same = ['app', 'header', 'panel', 'midi-indicator'].every(
    (name) => before[name] === after[name] && typeof after[name] === 'number',
  )
  check(
    'auto-boot: 200 MIDI messages blink the activity LED without re-rendering App, the Header, the engine panel or the MIDI indicator',
    burst === 200 && same,
    JSON.stringify({ burst, before, after }),
  )

  // MIDI learn (#93): the Cutoff knob learns CC 74 on channel 1.
  const CUTOFF = KNOB('cutoff')
  const PARAM = `document.querySelector('.engine-panel [data-param="cutoff"]')`
  // The menu's MIDI items: the knob's own (type, reset, copy; #213) sit above them.
  const MENU_ITEMS = `[...document.querySelectorAll('.knob-menu [role="menuitem"]')].filter((b) => ['learn', 'unlearn', 'cancel'].includes(b.dataset.action)).map((b) => b.textContent)`
  const cutoffShown = () => app.eval(`${CUTOFF}?.getAttribute('aria-valuenow') ?? null`)
  const learnState = async () => (await rack())?.midiLearn
  const rightClick = async (element) => {
    const at = await centerOf(app, element)
    await app.mouse({ type: 'mouseMoved', ...at })
    await app.mouse({ type: 'mousePressed', ...at, button: 'right', buttons: 2, clickCount: 1 })
    await app.mouse({ type: 'mouseReleased', ...at, button: 'right', buttons: 0, clickCount: 1 })
  }
  await client.request('engine', {
    op: 'setParams',
    engine: 'subtractive',
    params: { cutoff: 2000 },
  })
  await waitFor(app, `${CUTOFF}?.getAttribute('aria-valuenow') === '2000'`)
  await rightClick(CUTOFF)
  const menuItems = await waitFor(
    app,
    `(() => { const items = ${MENU_ITEMS}; return items.length > 0 && items })()`,
  )
  // The menu takes no focus: the press focused the knob (as a left press does), nothing more.
  const noFocus = await app.eval(
    `!document.querySelector('.knob-menu')?.contains(document.activeElement) && (document.activeElement === document.body || document.activeElement === ${CUTOFF})`,
  )
  await click(app, `document.querySelector('.knob-menu [data-action="learn"]')`)
  const armed = await waitFor(
    app,
    `${PARAM}?.dataset.learning === 'true' && !document.querySelector('.knob-menu')`,
  )
  // The keyboard rule: a key still plays while the knob waits.
  await app.key('KeyA', 'down')
  const typed = await until(() => (lastTyping() ?? []).length > 0)
  await app.key('KeyA', 'up')
  await until(() => (lastTyping() ?? []).length === 0)
  // The pedals and the wheel do their own jobs; none binds (CC66, CC67: #169).
  await play(PRIMARY, 0xb0, 64, 127)
  await play(PRIMARY, 0xb0, 1, 127)
  await play(PRIMARY, 0xb0, 66, 127)
  await play(PRIMARY, 0xb0, 67, 127)
  await play(PRIMARY, 0xb0, 64, 0)
  await play(PRIMARY, 0xb0, 1, 0)
  await play(PRIMARY, 0xb0, 66, 0)
  await play(PRIMARY, 0xb0, 67, 0)
  await sleep(100)
  const stillWaiting = await learnState()
  check(
    'auto-boot: MIDI learn: a right-click on Cutoff opens its menu (Learn MIDI; the menu takes no focus); Learn arms the knob, typing still plays, and the pedals (CC64, CC66, CC67, #169) and the wheel bind nothing (#93)',
    JSON.stringify(menuItems) === '["Learn MIDI"]' &&
      noFocus &&
      armed &&
      typed &&
      stillWaiting?.learning?.param === 'cutoff' &&
      stillWaiting.mappings.length === 0,
    JSON.stringify({ menuItems, noFocus, armed, typed, stillWaiting }),
  )

  // The next CC binds it, below the knob: no jump.
  await play(PRIMARY, 0xb0, 74, 64)
  const bound = await until(async () => {
    const state = await learnState()
    return (
      state?.learning === null &&
      state.mappings.some(
        (m) => m.channel === 1 && m.controller === 74 && m.target.param === 'cutoff',
      )
    )
  })
  const badge = await waitFor(
    app,
    `${PARAM}?.dataset.midi === 'CC 74 · ch 1' && ${PARAM}?.querySelector('.knob-midi')?.textContent === '74' && !${PARAM}?.dataset.learning`,
  )
  const noJump =
    (await cutoffShown()) === '2000' && (await rack())?.params.subtractive.cutoff === 2000
  // Past the knob: it follows; then it tracks the controller along the log scale.
  await play(PRIMARY, 0xb0, 74, 127)
  const followed = await waitFor(app, `${CUTOFF}?.getAttribute('aria-valuenow') === '18000'`)
  await play(PRIMARY, 0xb0, 74, 100)
  const expected = fromNorm(
    getEngine('subtractive').params.find((p) => p.id === 'cutoff'),
    100 / 127,
  )
  const tracked = await until(async () => Math.abs(Number(await cutoffShown()) - expected) < 0.5)
  check(
    'auto-boot: MIDI learn: CC 74 binds Cutoff without moving it (pickup), the badge reads CC 74 · ch 1; once the controller crosses the knob it follows, on the log scale',
    bound && badge && noJump && followed && tracked,
    JSON.stringify({
      bound,
      badge,
      noJump,
      followed,
      tracked,
      expected,
      shown: await cutoffShown(),
    }),
  )

  // Unlearn from the menu: the controller moves nothing after.
  await rightClick(CUTOFF)
  const mappedItems = await waitFor(
    app,
    `(() => { const items = ${MENU_ITEMS}; return items.length > 1 && items })()`,
  )
  await click(app, `document.querySelector('.knob-menu [data-action="unlearn"]')`)
  const unlearned = await until(async () => (await learnState())?.mappings.length === 0)
  const cutoffBefore = await cutoffShown()
  await play(PRIMARY, 0xb0, 74, 0)
  await sleep(150)
  const unmoved = (await cutoffShown()) === cutoffBefore
  const badgeGone = await waitFor(
    app,
    `!${PARAM}?.dataset.midi && !${PARAM}?.querySelector('.knob-midi')`,
  )
  // Escape stops a knob waiting (no menu open).
  await rightClick(CUTOFF)
  await waitFor(app, `document.querySelector('.knob-menu [data-action="learn"]') !== null`)
  await click(app, `document.querySelector('.knob-menu [data-action="learn"]')`)
  await waitFor(app, `${PARAM}?.dataset.learning === 'true'`)
  await app.key('Escape')
  const cancelled = await until(async () => (await learnState())?.learning === null)
  await client.request('engine', {
    op: 'setParams',
    engine: 'subtractive',
    params: { cutoff: 2000 },
  })
  check(
    'auto-boot: MIDI learn: the menu of a mapped knob offers Learn another and Unlearn; Unlearn drops the mapping and the badge, the controller moves nothing after; Escape stops a waiting knob',
    JSON.stringify(mappedItems) === '["Learn another","Unlearn CC 74 · ch 1"]' &&
      unlearned &&
      unmoved &&
      badgeGone &&
      cancelled,
    JSON.stringify({ mappedItems, unlearned, unmoved, badgeGone, cancelled }),
  )

  for (const result of await driveXoneK2(app, client, { fake, play, lastMidi, voiceFrames })) {
    checks.push(result)
  }

  const errors = await app.errors()
  check(
    'auto-boot: no renderer errors after the MIDI clauses',
    errors?.length === 0,
    JSON.stringify(errors),
  )
  return checks
}

const K2 = 'smoke-k2'
const K2_OUT = 'smoke-k2-out'
const K2_SWITCH = `document.querySelector('.settings-popover [aria-label="Xone:K2 layout"]')`

/** The Xone:K2 layout over a fake K2 on channel 15: an input and an output of its name. */
async function driveXoneK2(app, client, { fake, play, lastMidi, voiceFrames }) {
  const checks = []
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail })
  const mix = async () => (await client.request('mix', { action: 'get' })).result
  const active = async () =>
    (await client.request('engine', { op: 'list' })).result?.state?.activeEngine
  const sent = async () => (await fake(`sentTo('${K2_OUT}')`)) ?? []
  const lit = async (bytes) =>
    until(async () => (await sent()).some((m) => JSON.stringify(m.data) === JSON.stringify(bytes)))
  const ON = 0x9e
  const OFF = 0x8e
  const CC = 0xbe
  const GREEN = 72

  await client.request('engine', { op: 'select', engine: 'subtractive' })
  await fake(`plugOut('${K2_OUT}', 'XONE:K2')`)
  await fake(`plug('${K2}', 'XONE:K2')`)
  // A K2 starts in Engine mode: param page one on the first encoder, the active engine on the
  // first column's top button, Shift amber.
  const pageLit = await lit([ON, 52 + GREEN, 127])
  const activeLit = await lit([ON, 48 + GREEN, 127])
  const first = await sent()
  const tooltip = await waitFor(
    app,
    `/Xone:K2 Engine mode, params page 1 of/.test(${PICKER}?.title ?? '') && ${PICKER}.title`,
  )
  check(
    'auto-boot: a plugged Xone:K2 is taken as the controller: every LED is put out, then the param page and the active engine are lit green on channel 15, nothing scheduled; the MIDI indicator’s tooltip names Engine mode, the one it starts in',
    pageLit &&
      activeLit &&
      first.slice(0, 102).every((m) => m.data[0] === OFF) &&
      first.every((m) => m.timed === false) &&
      tooltip,
    JSON.stringify({ pageLit, activeLit, count: first.length, tooltip }),
  )

  // A switch is never a note: the second column's top button makes FM active.
  const framesBefore = voiceFrames().length
  await play(K2, ON, 49, 127)
  await play(K2, OFF, 49, 0)
  const fmActive = await until(async () => (await active()) === 'fm')
  const fmLit = await lit([ON, 49 + GREEN, 127])
  await sleep(NO_VOICE_SETTLE_MS)
  const noVoice = !voiceFrames()
    .slice(framesBefore)
    .some((frame) => voicesOf(frame, isMidi).length > 0)
  check(
    'auto-boot: a K2 switch starts no voice; the second column’s top button makes FM the active engine and lights green',
    fmActive && fmLit && noVoice,
    JSON.stringify({ fmActive, fmLit, noVoice, last: lastMidi() }),
  )

  // Mute, and its red LED; the fader takes the level once it crosses it.
  await play(K2, ON, 41, 127)
  await play(K2, OFF, 41, 0)
  const muted = await until(async () => (await mix())?.strips?.fm?.mute === true)
  const muteLit = await lit([ON, 41, 127])
  await play(K2, CC, 17, 0)
  await sleep(100)
  const waited = (await mix())?.strips?.fm?.levelDb
  await play(K2, CC, 17, 127)
  const caught = await until(async () => (await mix())?.strips?.fm?.levelDb === 6)
  check(
    'auto-boot: the K2’s mute button mutes its column’s strip and lights red; its fader leaves the level alone until it crosses it, then moves it (pickup)',
    muted && muteLit && waited === 0 && caught,
    JSON.stringify({ muted, muteLit, waited, caught }),
  )

  // The modes: a K2 starts in Engine; Shift + Layer steps Engine → Perform → Mixer, shown on
  // Shift's LED.
  const nextMode = async () => {
    await play(K2, ON, 15, 127)
    await play(K2, ON, 12, 127)
    await play(K2, OFF, 12, 0)
    await play(K2, OFF, 15, 0)
  }
  const rack = async () => (await client.request('engine', { op: 'list' })).result?.state
  const playing = async () => {
    const result = (await client.request('seq', {})).result
    return result?.playing ?? result?.sequencer?.playing
  }
  const k2Voices = () => {
    const frame = voiceFrames().at(-1)
    return frame ? voicesOf(frame, (source) => source === 'k2') : []
  }
  const transportBefore = await playing()
  const engineLit = await lit([ON, 15 + 4, 127])
  const engineTip = await waitFor(
    app,
    `/Xone:K2 Engine mode, params page 1 of/.test(${PICKER}?.title ?? '') && ${PICKER}.title`,
  )
  // The panel marks the params the K2 holds, sixteen at most (it shows them in the knobs and sliders views).
  const marks = await app.eval(
    `({ shown: document.querySelectorAll('.param').length, marked: document.querySelectorAll('.param[data-k2]').length, fifth: document.querySelector('.param[data-k2="5"]')?.dataset.param ?? null })`,
  )
  const fmParams = getEngine('fm').params
  const fifth = fmParams.find((param) => param.id === marks.fifth)
  let potMoved = false
  let potWas
  // What the panel's fifth param shows of the pot: `data-k2-touch`, 'wait' or 'on', else none.
  const FIFTH_TOUCH = `document.querySelector('.param[data-k2="5"]')?.dataset.k2Touch ?? null`
  const touchSeen = { waiting: null, taking: null, gone: null }
  if (fifth) {
    potWas = (await rack()).params.fm[fifth.id]
    // The first pot of row one is the fifth slot: swept across, it crosses the value and takes it.
    await play(K2, CC, 4, 0)
    // Before it has crossed, the param is the one it holds, dashed: unless it already sat at the bottom.
    touchSeen.waiting =
      potWas === fifth.min ? 'at the bottom' : await waitFor(app, `${FIFTH_TOUCH} === 'wait'`)
    await play(K2, CC, 4, 127)
    touchSeen.taking = await waitFor(app, `${FIFTH_TOUCH} === 'on'`)
    potMoved = await until(async () => (await rack()).params.fm[fifth.id] === fifth.max)
    // The line is a moment's: it is gone well after the last message.
    await sleep(1500)
    touchSeen.gone = (await app.eval(FIFTH_TOUCH)) === null
  }
  check(
    'auto-boot: a K2 starts in Engine mode (Shift amber, the tooltip names it, the transport untouched): the panel marks the params the K2 holds (sixteen at most) and the first pot moves the fifth of them to its top by pickup',
    engineLit &&
      engineTip &&
      transportBefore === false &&
      (await playing()) === false &&
      marks.shown > 0 &&
      marks.marked === Math.min(16, fmParams.length) &&
      fifth !== undefined &&
      potMoved,
    JSON.stringify({ engineLit, engineTip, marks, potMoved }),
  )
  check(
    'auto-boot: Engine mode lights the control a K2 pot is turning: the fifth param is dashed (data-k2-touch="wait") while the pot has not reached its value, solid ("on") once it has, and carries neither about 1.5 s after the last message',
    Boolean(fifth && touchSeen.waiting && touchSeen.taking && touchSeen.gone),
    JSON.stringify({ fifth: fifth?.id ?? null, potWas, touchSeen }),
  )
  if (fifth && potWas !== undefined) {
    await client.request('engine', {
      op: 'setParams',
      engine: 'fm',
      params: { [fifth.id]: potWas },
    })
  }

  await nextMode()
  const performLit = await lit([ON, 15, 127])
  const padFrames = voiceFrames().length
  await play(K2, ON, 24, 127)
  const padHeld = await until(() =>
    k2Voices().some((v) => v.startsWith('fm:') && v.endsWith(':held')),
  )
  const noMidiVoice = !voiceFrames()
    .slice(padFrames)
    .some((frame) => voicesOf(frame, isMidi).length > 0)
  await play(K2, OFF, 24, 0)
  const padEnded = await until(() => !k2Voices().some((v) => v.endsWith(':held')))
  // A pad held across the mode change is ended by it.
  await play(K2, ON, 25, 127)
  await until(() => k2Voices().some((v) => v.endsWith(':held')))
  await nextMode()
  const endedByMode = await until(() => !k2Voices().some((v) => v.endsWith(':held')))
  await play(K2, OFF, 25, 0)
  const mixerLit = await lit([ON, 15 + 8, 127])
  check(
    'auto-boot: in Perform mode (Shift red) a matrix pad plays FM as the K2’s own source, never a MIDI one, and its release ends it; a pad held across Shift + Layer is ended by the mode change; the next Shift + Layer puts the K2 in Mixer mode (Shift green)',
    performLit && padHeld && noMidiVoice && padEnded && endedByMode && mixerLit,
    JSON.stringify({ performLit, padHeld, noMidiVoice, padEnded, endedByMode, mixerLit }),
  )

  // Off in Settings: the LEDs go out, and the K2 is a MIDI input like any other.
  await openSettings(app)
  const switchShown = await waitFor(app, `${K2_SWITCH}?.dataset.on === 'true'`)
  const before = (await sent()).length
  // Settings scrolls (#224), and the switch is below its fold at 1280×800.
  await app.eval(`${K2_SWITCH}?.scrollIntoView({ block: 'nearest' })`)
  await click(app, K2_SWITCH)
  const dark = await until(async () => {
    const after = (await sent()).slice(before)
    return after.length === 102 && after.every((m) => m.data[0] === OFF)
  })
  await play(K2, ON, 49, 127)
  const plays = await until(() => lastMidi()?.some((v) => v === 'fm:49:held'), TIMEOUT_MS)
  await play(K2, OFF, 49, 0)
  await until(() => !lastMidi()?.some((v) => v.endsWith(':held')), TIMEOUT_MS)
  // The notes played since may have closed the popover's dismiss layer: open it again if so.
  await openSettings(app)
  await waitFor(app, `${K2_SWITCH}?.dataset.on === 'false'`)
  await app.eval(`${K2_SWITCH}?.scrollIntoView({ block: 'nearest' })`)
  await click(app, K2_SWITCH)
  const relit = await until(async () =>
    (await sent()).slice(before + 102).some((m) => m.data[0] === ON && m.data[1] === 41),
  )
  await app.key('Escape')
  check(
    'auto-boot: with the Xone:K2 layout switched off in Settings every LED goes out and the K2 plays notes; switched on again the LEDs come back',
    switchShown && dark && plays && relit,
    JSON.stringify({ switchShown, dark, plays, relit }),
  )

  // As it was: FM unmuted at 0 dB, Subtractive active, no K2.
  await play(K2, ON, 41, 127)
  await play(K2, OFF, 41, 0)
  await until(async () => (await mix())?.strips?.fm?.mute === false)
  await client.request('mix', { action: 'set', strips: { fm: { levelDb: 0 } } })
  await client.request('engine', { op: 'select', engine: 'subtractive' })
  await fake(`unplug('${K2}')`)
  await fake(`unplugOut('${K2_OUT}')`)
  return checks
}

/** Before the renderer crash: the plugged input holds the pedal down and the bend off-centre. */
export async function holdPedalForCrash(app, client) {
  await app.eval(`window.__fakeMidi.send('${PRIMARY}', [0xb0, 64, 127])`)
  await app.eval(`window.__fakeMidi.send('${PRIMARY}', [0xe0, 0x00, 0x00])`)
  return until(async () => {
    const state = (await client.request('engine', { op: 'list' })).result?.state
    return state?.sustain === true && state.bend === -1
  }, TIMEOUT_MS)
}

/** The plugged input's wheel back at centre, in main too: a later off-centre bend is another input's. */
export async function centreMidiBendForCrash(app, client) {
  await app.eval(`window.__fakeMidi.send('${PRIMARY}', [0xe0, 0x00, 0x40])`)
  return until(
    async () => (await client.request('engine', { op: 'list' })).result?.state?.bend === 0,
    TIMEOUT_MS,
  )
}

/** After it: main lifted the pedal and centred the bend the dead renderer left (#29). */
export async function pedalResetAfterCrash(client) {
  let state = null
  const reset = await until(async () => {
    state = (await client.request('engine', { op: 'list' })).result?.state
    return state?.sustain === false && state.bend === 0
  }, TIMEOUT_MS)
  return { reset, sustain: state?.sustain, bend: state?.bend }
}
