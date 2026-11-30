/**
 * The app smoke's keyboard-strip clauses (#28). Every check reads what the
 * page shows — a key's `data-state`, its label, the edge arrows — plus what
 * main or a WS (MCP-style) client holds, never the renderer's bridge events.
 *
 *   driveStripOff(app)           drive phase, SC off:
 *     acceptance  `key KeyA down` lights C4 and `up` clears it — the strip
 *                 lights typing's own held notes, so this holds with SC off,
 *                 where the rack plays no voice
 *     labels      `key KeyZ` shifts the labels an octave down (the A key's
 *                 label moves C4 → C3), `key KeyX` back; each label is what
 *                 the page's keyboard layout types on that key (US without
 *                 the Keyboard API)
 *     mouse       real clicks on the octave + / − move the labels; a real
 *                 press on the C4 key, dragged across D4 and E4, lights
 *                 nothing (with SC off a note could not sound anyway)
 *     edges       at octave 8, A plays C8 (108), past the strip's C7: a held
 *                 arrow at the right end, gone on keyup
 *     stuck keys  a window blur with A held clears its key
 *     velocity    real C twice reads 60 on the strip's velocity readout and in
 *                 settings.json's typingVelocity, V twice back to 100;
 *                 Shift+C leaves it; the readout sits beside the octave
 *                 stepper on its line, inside the strip's first column (#163)
 *     focus       Option+Tab moves `document.activeElement` (from the page to
 *                 a control, then on), Option+Shift+Tab back; from the page's
 *                 first tab stop Option+Shift+Tab wraps to its last, and
 *                 Option+Tab back to the first; after a select lets go of focus on change (the
 *                 roll bar's Spread), Option+Tab lands on the control after
 *                 it, not the page's first; a plain Tab on a focused button
 *                 leaves focus where it is — Tab is the typing pedal now (#162)
 *
 *   driveStripScale(app)         drive phase, SC off (48.8, #64):
 *     shading     main's `sc:perform` set to D major marks exactly the
 *                 out-of-scale keys `data-scale="out"` (C D♯ F G♯ A♯, and
 *                 C7) and the Ds `data-root` with a root bar; a user mask
 *                 (E G B on E) moves both
 *     lit         keys A and S down (C4 out of scale, D4 the root) both
 *                 show `held` with the same accent fill — the shading does
 *                 not hide a lit key — and up clears them: typing plays as
 *                 it did
 *     off         chromatic leaves no key shaded or marked
 *
 *   driveStripLive(app, client, supportDir)  auto-boot, SC up:
 *     acceptance  the MCP tool synth_play_notes — the built MCP server,
 *                 spawned for the hermetic instance (app-smoke-mcp.mjs), in
 *                 app mode — lights its keys while they sound and clears
 *                 them after
 *     mouse       a real press dragged across the keys starts no voice
 *     sustained   a note released under the pedal shows outlined
 *                 (`sustained`), and clears when the pedal lifts
 *     Tab pedal   real keys: Tab down, A and D down and up — the chord C4 E4
 *                 rings on outlined (`sustained`) after its keys are up; Tab
 *                 up releases both (#162)
 *     bend / mod  real keys (#163): 1 held reads bend −1 in main, 2 pressed
 *                 over it +1, 2 up back to −1, 1 up centre; Shift+1 bends
 *                 nothing; 3 to 8 set mod 0 … 1 and stay; a window blur with
 *                 2 held centres the bend and leaves the mod
 *     chord pads  real keys (#164), D major and a triad set through main's
 *                 `sc:perform`: Shift+1 lights exactly D4 F♯4 A4 (one triad,
 *                 not a chord of chords) and 1's key-up with Shift already let
 *                 go clears all three; Shift+2 held across X (octave up) lights
 *                 E4 G4 B4 and its key-up clears them; Shift+8 is D5 F♯5 A5;
 *                 under Tab's pedal a pad rings on outlined until Tab comes up
 *     Hold        real keys (#165): backslash on, A D G pressed and let go keep
 *                 C4 E4 G4 held in main (strip state `hold`); D again ends E4
 *                 only; backslash off releases the rest; a blur ends what Hold
 *                 keeps and leaves Hold on; the strip is 101 px at 1280×800
 *     tap tempo   real keys (#165): four backquote taps 500 ms apart move
 *                 main's tempo from 90 to about 120 BPM
 *
 * Each returns one { label, ok, detail } per check, and leaves the typing
 * octave at 4 and no note held; driveStripScale puts back the scale it found
 * (a perform change marks the preset dirty: 50.3).
 */
import { mcpFor, relaysToApp } from './app-smoke-mcp.mjs'
import { click, until, waitFor } from './app-smoke-panel.mjs'

const TIMEOUT_MS = 10_000
/** How long a mouse drag on the keys gets to (not) start a voice — many 30 Hz voices frames. */
const NO_VOICE_SETTLE_MS = 500
const STRIP = '.keyboard-strip'
/** The strip's key for a MIDI note, as a page expression. */
export const STRIP_KEY_AT = (note) => `document.querySelector('${STRIP} .key[data-midi="${note}"]')`
const STATE_OF = (note) => `(${STRIP_KEY_AT(note)}?.dataset.state ?? null)`
const LABEL_OF = (note) =>
  `(${STRIP_KEY_AT(note)}?.querySelector('.key-letter')?.textContent ?? null)`
const STEPPER = `document.querySelector('${STRIP} .stepper-value')?.textContent`
const LIT = `[...document.querySelectorAll('${STRIP} .key[data-state]')].map((el) => el.dataset.midi + ':' + el.dataset.state)`
const EDGES = `[...document.querySelectorAll('${STRIP} .kb-edge')].map((el) => el.className.split(' ').at(-1) + ':' + el.dataset.state + ':' + el.dataset.notes)`
/** The midi numbers of the strip's keys matching `selector` (e.g. `[data-root]`). */
const KEYS_WITH = (selector) =>
  `[...document.querySelectorAll('${STRIP} .key${selector}')].map((el) => Number(el.dataset.midi))`
const VELOCITY = `document.querySelector('${STRIP} .kb-velocity')?.textContent`
const OCTAVE_BUTTON = (dir) =>
  `document.querySelector('${STRIP} .stepper-button[aria-label^="Octave ${dir}"]')`
/** CDP's modifier bits for `app.key`: what makes the page see altKey / shiftKey. */
const ALT = 1
const SHIFT = 8
/** Record where focus is now, as the next entry of the page's own list (compared by identity there). */
const MARK_FOCUS = `((window.__smokeFocus ??= []).push(document.activeElement), document.activeElement?.tagName ?? null)`

/** What the page's layout types on `code`, as the strip should label it (US fallback). */
function expectedLabel(app, code, us) {
  return app.eval(`(async () => {
    try {
      const typed = (await navigator.keyboard?.getLayoutMap())?.get('${code}')
      if (typed && [...typed].length === 1 && typed.trim()) return typed.toLocaleUpperCase()
    } catch {}
    return ${JSON.stringify(us)}
  })()`)
}

async function centerOf(app, element) {
  return app.eval(`(() => {
    const box = ${element}?.getBoundingClientRect()
    return box ? { x: box.x + box.width / 2, y: box.y + box.height * 0.8 } : null
  })()`)
}

/**
 * A real left-button press on C4, dragged across to E4 and released: what the
 * strip lit during the drag and after.
 */
async function dragAcrossKeys(app) {
  const c4 = await centerOf(app, STRIP_KEY_AT(60))
  const e4 = await centerOf(app, STRIP_KEY_AT(64))
  if (!c4 || !e4) return { ok: false, c4, e4 }
  await app.mouse({ type: 'mouseMoved', ...c4 })
  await app.mouse({ type: 'mousePressed', ...c4, button: 'left', buttons: 1, clickCount: 1 })
  for (let step = 1; step <= 4; step++) {
    const x = c4.x + ((e4.x - c4.x) * step) / 4
    await app.mouse({ type: 'mouseMoved', x, y: c4.y, button: 'left', buttons: 1 })
  }
  const litDuring = await app.eval(LIT)
  await app.mouse({ type: 'mouseReleased', ...e4, button: 'left', buttons: 0, clickCount: 1 })
  const litAfter = await app.eval(LIT)
  return { ok: true, c4, e4, litDuring, litAfter }
}

/** Strip clauses with SC off (drive phase). */
export async function driveStripOff(app) {
  const checks = []
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail })
  const savedOctave = () =>
    app.eval(`window.usyn.invoke('sc:getSettings').then((settings) => settings.qwertyOctave)`)
  const mainVoices = () =>
    app.eval(`window.usyn.invoke('sc:getSnapshot').then((snapshot) => snapshot.voices.length)`)

  // Acceptance: KeyA lights C4, up clears it — with SC off, from typing's own held notes.
  await app.key('KeyA', 'down')
  const lit = await waitFor(app, `${STATE_OF(60)} === 'held'`, TIMEOUT_MS)
  const litSet = await app.eval(LIT)
  const voicesWhileHeld = await mainVoices()
  await app.key('KeyA', 'up')
  const cleared = await waitFor(app, `${STATE_OF(60)} === null`, TIMEOUT_MS)
  check(
    'drive: key KeyA down lights C4 on the strip and up clears it — SC off, so from the window’s own held notes (#28 acceptance)',
    lit && cleared && JSON.stringify(litSet) === '["60:held"]' && voicesWhileHeld === 0,
    JSON.stringify({ lit, litSet, voicesWhileHeld, cleared }),
  )

  // Acceptance: KeyZ shifts the labels; each label is the layout's character.
  const aLabel = await expectedLabel(app, 'KeyA', 'A')
  const kLabel = await expectedLabel(app, 'KeyK', 'K')
  const semiLabel = await expectedLabel(app, 'Semicolon', ';')
  const before = await app.eval(
    `({ c4: ${LABEL_OF(60)}, c3: ${LABEL_OF(48)}, e5: ${LABEL_OF(76)}, stepper: ${STEPPER} })`,
  )
  await app.key('KeyZ', 'press')
  const shifted = await waitFor(app, `${STEPPER} === 'C3'`, TIMEOUT_MS)
  const after = await app.eval(
    `({ c4: ${LABEL_OF(60)}, c3: ${LABEL_OF(48)}, e5: ${LABEL_OF(76)}, stepper: ${STEPPER} })`,
  )
  await app.key('KeyX', 'press')
  const back = await waitFor(
    app,
    `${STEPPER} === 'C4' && ${LABEL_OF(60)} === ${JSON.stringify(aLabel)}`,
    TIMEOUT_MS,
  )
  check(
    'drive: key KeyZ shifts the strip’s labels an octave down (A moves C4 → C3) and X back; labels follow the keyboard layout (#28 acceptance)',
    before.c4 === aLabel &&
      before.c3 === null &&
      before.e5 === semiLabel &&
      shifted &&
      after.c3 === aLabel &&
      after.c4 === kLabel &&
      after.e5 === null &&
      back,
    JSON.stringify({ expected: { aLabel, kLabel, semiLabel }, before, after, back }),
  )

  // Real mouse: the octave stepper moves the labels.
  await click(app, OCTAVE_BUTTON('up'))
  const up = await waitFor(
    app,
    `${STEPPER} === 'C5' && ${LABEL_OF(72)} === ${JSON.stringify(aLabel)}`,
    TIMEOUT_MS,
  )
  const savedUp = await until(async () => (await savedOctave()) === 5, TIMEOUT_MS)
  await click(app, OCTAVE_BUTTON('down'))
  const down = await waitFor(
    app,
    `${STEPPER} === 'C4' && ${LABEL_OF(60)} === ${JSON.stringify(aLabel)}`,
    TIMEOUT_MS,
  )
  const savedDown = await until(async () => (await savedOctave()) === 4, TIMEOUT_MS)
  check(
    'drive: real clicks on the strip’s octave + and − move its labels (C5, then back to C4) and the saved octave',
    up && down && savedUp && savedDown,
    JSON.stringify({ up, savedUp, down, savedDown }),
  )

  // Real mouse on the keys: display-only (D3) — a press dragged across keys lights nothing.
  // (With SC off the rack would drop a note anyway: the no-sound half is driveStripLive's.)
  const drag = await dragAcrossKeys(app)
  check(
    'drive: a real mouse press on C4 dragged across to E4 lights no key — the strip is display-only (D3)',
    drag.ok && JSON.stringify(drag.litDuring) === '[]' && JSON.stringify(drag.litAfter) === '[]',
    JSON.stringify(drag),
  )

  // Edge arrows: a lit note past C7.
  for (let i = 0; i < 4; i++) await app.key('KeyX', 'press')
  const atEight = await waitFor(app, `${STEPPER} === 'C8'`, TIMEOUT_MS)
  const noArrow = JSON.stringify(await app.eval(EDGES)) === '[]'
  await app.key('KeyA', 'down')
  const arrow = await waitFor(
    app,
    `JSON.stringify(${EDGES}) === '["kb-edge-above:held:108"]'`,
    TIMEOUT_MS,
  )
  await app.key('KeyA', 'up')
  const arrowGone = await waitFor(app, `${EDGES}.length === 0`, TIMEOUT_MS)
  for (let i = 0; i < 4; i++) await app.key('KeyZ', 'press')
  const restored =
    (await waitFor(app, `${STEPPER} === 'C4'`, TIMEOUT_MS)) &&
    (await until(async () => (await savedOctave()) === 4, TIMEOUT_MS))
  check(
    'drive: a held note past the strip (A at octave 8 = C8) shows a held arrow at the right end, gone on keyup',
    atEight && noArrow && arrow && arrowGone && restored,
    JSON.stringify({ atEight, noArrow, arrow, arrowGone, restored }),
  )

  // Stuck keys: the window losing focus clears a held key's light.
  await app.key('KeyA', 'down')
  const heldBeforeBlur = await waitFor(app, `${STATE_OF(60)} === 'held'`, TIMEOUT_MS)
  await app.eval(`window.dispatchEvent(new Event('blur'))`)
  const clearedOnBlur = await waitFor(app, `${STATE_OF(60)} === null`, TIMEOUT_MS)
  await app.key('KeyA', 'up')
  check(
    'drive: a window blur with A held clears its key on the strip (no stuck light)',
    heldBeforeBlur && clearedOnBlur,
    JSON.stringify({ heldBeforeBlur, clearedOnBlur }),
  )

  checks.push(await driveTypingVelocity(app))
  checks.push(await driveOptionTab(app))
  return checks
}

/**
 * C / V step the typing velocity (#163), with real keys and focus on the page: the strip's
 * readout and settings.json follow, Shift+C changes nothing, and the readout fits beside the
 * octave without a second line.
 */
async function driveTypingVelocity(app) {
  const savedVelocity = () =>
    app.eval(`window.usyn.invoke('sc:getSettings').then((settings) => settings.typingVelocity)`)
  await app.eval(`document.activeElement?.blur()`)
  const start = { shown: await app.eval(VELOCITY), saved: await savedVelocity() }
  await app.key('KeyC', 'press')
  await app.key('KeyC', 'press')
  const down =
    (await waitFor(app, `${VELOCITY} === '60'`, TIMEOUT_MS)) &&
    (await until(async () => (await savedVelocity()) === 60, TIMEOUT_MS))
  await app.key('KeyC', 'press', SHIFT)
  const shiftKept = (await app.eval(VELOCITY)) === '60' && (await savedVelocity()) === 60
  await app.key('KeyV', 'press')
  await app.key('KeyV', 'press')
  const up =
    (await waitFor(app, `${VELOCITY} === '100'`, TIMEOUT_MS)) &&
    (await until(async () => (await savedVelocity()) === 100, TIMEOUT_MS))
  // Beside the octave stepper, inside the strip's first column, on the same line.
  const fit = await app.eval(`(() => {
    const start = document.querySelector('${STRIP} .kb-start')
    const octave = document.querySelector('${STRIP} .kb-start > .kb-side')?.getBoundingClientRect()
    const readout = document.querySelector('${STRIP} .kb-velocity')?.getBoundingClientRect()
    const stepper = document.querySelector('${STRIP} .stepper')?.getBoundingClientRect()
    const keys = document.querySelector('${STRIP} .kb-keys')?.getBoundingClientRect()
    if (!start || !octave || !readout || !stepper || !keys) return null
    return {
      // No second line: the pair is exactly as tall as the octave group alone.
      oneLine: Math.abs(start.getBoundingClientRect().height - octave.height) <= 1,
      noOverflow: start.scrollWidth <= start.clientWidth,
      sameLine: Math.abs(readout.bottom - stepper.bottom) <= 1,
      beside: readout.left >= stepper.right,
      beforeKeys: readout.right <= keys.left,
    }
  })()`)
  return {
    label:
      'drive: real C C step the typing velocity 100 → 60 on the strip and in settings.json, Shift+C leaves it, V V back to 100; the readout sits beside the octave on one line, adding no line to the strip (#163)',
    ok: Boolean(
      start.shown === '100' &&
        start.saved === 100 &&
        down &&
        shiftKept &&
        up &&
        fit?.oneLine &&
        fit.noOverflow &&
        fit.sameLine &&
        fit.beside &&
        fit.beforeKeys,
    ),
    detail: JSON.stringify({ start, down, shiftKept, up, fit }),
  }
}

/**
 * The page's tab stops in the order Tab visited them, as a page expression: the
 * smoke's own reading of what `tabOrder` (lib/focus-order.ts) keeps — a stop
 * with tabindex ≥ 0, enabled, outside any inert subtree or disabled fieldset,
 * visible; positive tabindex first, ascending, then document order.
 */
const TAB_STOPS = `(() => {
  const selector = 'a[href], area[href], button, input, select, textarea, iframe, summary, audio[controls], video[controls], [tabindex], [contenteditable]:not([contenteditable="false"])'
  const stops = [...document.querySelectorAll(selector)].filter(
    (el) =>
      el.tabIndex >= 0 &&
      el.disabled !== true &&
      !el.closest('[inert]') &&
      !el.closest('fieldset:disabled') &&
      el.checkVisibility({ visibilityProperty: true }),
  )
  const positive = stops.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex)
  return [...positive, ...stops.filter((el) => el.tabIndex === 0)]
})()`

/**
 * Option+Tab walks the controls (#162): from the page itself to a control, on
 * to the next, Option+Shift+Tab back to it. From the page's first stop
 * Option+Shift+Tab wraps to its last, and Option+Tab from there wraps to the
 * first. After a select lets go of focus, Option+Tab goes on from it. A plain
 * Tab on a focused button is the pedal and moves nothing.
 */
async function driveOptionTab(app) {
  // Focus back on the page itself: true once it is there.
  const toPage = `(document.activeElement?.blur(), document.activeElement === document.body)`
  const fromPage = await app.eval(`(window.__smokeFocus = [], ${toPage})`)
  const tags = []
  await app.key('Tab', 'press', ALT)
  tags.push(await app.eval(MARK_FOCUS)) // 0: a control (where depends on where focus last was)
  await app.key('Tab', 'press', ALT)
  tags.push(await app.eval(MARK_FOCUS)) // 1: the next
  await app.key('Tab', 'press', ALT | SHIFT)
  tags.push(await app.eval(MARK_FOCUS)) // 2: back to 0
  // The wrap, from the real ends: focus the page's first stop, then step back past it and on.
  const onFirst = await app.eval(
    `(() => { const first = ${TAB_STOPS}[0]; first?.focus(); return first !== undefined && document.activeElement === first })()`,
  )
  await app.key('Tab', 'press', ALT | SHIFT)
  tags.push(await app.eval(MARK_FOCUS)) // 3: the page's last stop (wrapped back)
  await app.key('Tab', 'press', ALT)
  tags.push(await app.eval(MARK_FOCUS)) // 4: the page's first stop (wrapped on)
  const walk = await app.eval(`(() => {
    const [first, second, back, last, wrapped] = window.__smokeFocus
    const stops = ${TAB_STOPS}
    const body = document.body
    return {
      movedOff: first !== body && first !== null,
      stepped: second !== first && second !== body,
      back: back === first,
      last: stops.length > 1 && last === stops.at(-1),
      wrapped: wrapped === stops[0],
    }
  })()`)
  // A select that lets go of focus on change (the roll bar's Spread pick): focus drops to the
  // page, and Option+Tab goes on from the select, to the control after it, not the page's first.
  const afterSelect = await optionTabAfterSelect(app)
  // A plain Tab on a button: the pedal (down then up), focus stays put.
  const button = OCTAVE_BUTTON('up')
  const focused = await app.eval(`(${button}?.focus(), document.activeElement === ${button})`)
  await app.key('Tab', 'press')
  const stayed = await app.eval(`document.activeElement === ${button}`)
  await app.eval(`(document.activeElement?.blur(), delete window.__smokeFocus)`)
  return {
    label:
      'drive: real Option+Tab moves document.activeElement to the next control and Option+Shift+Tab back, wrapping at either end of the page’s tab stops; after a select lets go of focus on change, Option+Tab goes on to the control after it, not the first; a plain Tab on a button leaves focus there — Tab is the typing pedal (#162)',
    ok: Boolean(
      fromPage &&
        onFirst &&
        walk?.movedOff &&
        walk.stepped &&
        walk.back &&
        walk.last &&
        walk.wrapped &&
        afterSelect.ok &&
        focused &&
        stayed,
    ),
    detail: JSON.stringify({ fromPage, onFirst, tags, walk, afterSelect, focused, stayed }),
  }
}

/**
 * Pick another Spread in the roll bar's select, the way a pick reaches React (the native value
 * setter, then a bubbling `change`): its onChange blurs it, so focus drops to the page. Then a
 * real Option+Tab: focus must land on the control after the select (the bar's first enabled
 * button), not the page's first tab stop. Puts the Spread back.
 */
async function optionTabAfterSelect(app) {
  const SPREAD = `document.querySelector('.roll-spread select')`
  const pick = (value) => `(() => {
    const select = ${SPREAD}
    if (!select) return null
    const from = select.value
    const to = ${value} ?? [...select.options].map((option) => option.value).find((v) => v !== from)
    if (to === undefined) return null
    select.focus()
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, to)
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return { from, to, dropped: document.activeElement === document.body }
  })()`
  const picked = await app.eval(pick('null'))
  await app.key('Tab', 'press', ALT)
  const landed = await app.eval(`(() => {
    const select = ${SPREAD}
    const next = select?.closest('.roll-bar')?.querySelector('button:not(:disabled)') ?? null
    const active = document.activeElement
    return {
      onNext: next !== null && active === next,
      notFirst: active !== ${TAB_STOPS}[0],
      active: active ? active.tagName + ':' + (active.textContent ?? '').trim().slice(0, 20) : null,
    }
  })()`)
  const restored = picked ? await app.eval(pick(JSON.stringify(picked.from))) : null
  await app.eval(`document.activeElement?.blur()`)
  return {
    ok: Boolean(picked?.dropped && landed?.onNext && landed.notFirst && restored),
    picked,
    landed,
    restored,
  }
}

/** Strip clauses with SC up (auto-boot); `supportDir` is the hermetic instance's, for its MCP. */
export async function driveStripLive(app, client, supportDir) {
  const checks = []
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail })

  // Acceptance: the real synth_play_notes tool — the built MCP server, relaying to this app —
  // lights its keys. relaysToApp asks sc_status (never boots) first: no app mode, no play.
  const mcp = await mcpFor(supportDir)
  try {
    if (await relaysToApp(mcp.call, checks, 'auto-boot: strip')) {
      const chord = ['C4', 'E4', 'G4'].map((note) => ({
        note,
        velocity: 64,
        start: 0,
        duration: 1.5,
      }))
      const played = mcp.call('synth_play_notes', { engine: 'subtractive', notes: chord })
      const lit = await waitFor(
        app,
        `${STATE_OF(60)} === 'held' && ${STATE_OF(64)} === 'held' && ${STATE_OF(67)} === 'held'`,
        TIMEOUT_MS,
      )
      const litSet = await app.eval(LIT)
      const reply = await played
      const cleared = await waitFor(app, `${LIT}.length === 0`, TIMEOUT_MS)
      check(
        'auto-boot: the MCP tool synth_play_notes (app mode) of C4 E4 G4 lights those keys while they sound and clears them after (#28 acceptance)',
        lit &&
          JSON.stringify(litSet) === '["60:held","64:held","67:held"]' &&
          reply.mode === 'app' &&
          reply.notes === 3 &&
          cleared,
        JSON.stringify({ lit, litSet, played: reply, cleared }).slice(0, 300),
      )
    }
  } catch (err) {
    check(
      'auto-boot: synth_play_notes over the MCP lights keys',
      false,
      String(err?.message ?? err),
    )
  } finally {
    await mcp.close()
  }

  // Display-only with SC up, where a note would sound: a real press dragged across the keys
  // starts no voice. Proving an absence needs a window: a voice would be reported within one
  // 30 Hz voices frame of its noteOn; this waits many of them.
  const framesBefore = client.eventsOf('voices').length
  const drag = await dragAcrossKeys(app)
  await new Promise((resolve) => setTimeout(resolve, NO_VOICE_SETTLE_MS))
  // Earlier notes may still be ending (released → gone): only a held voice would be the drag's.
  const heldSince = client
    .eventsOf('voices')
    .slice(framesBefore)
    .flatMap((frame) => frame.data.voices.filter((voice) => voice.state === 'held'))
  const newFrames = heldSince.length
  const voicesAfter = await app.eval(
    `window.usyn.invoke('sc:getSnapshot').then((snapshot) => snapshot.voices.filter((voice) => voice.state === 'held').length)`,
  )
  check(
    'auto-boot: a real mouse press on C4 dragged across to E4 plays no note (no voices event, no voice in main) and lights no key — display-only with SC up (D3)',
    drag.ok &&
      JSON.stringify(drag.litDuring) === '[]' &&
      JSON.stringify(drag.litAfter) === '[]' &&
      newFrames === 0 &&
      voicesAfter === 0,
    JSON.stringify({ ...drag, newFrames, voicesAfter }),
  )

  // Sustained: a note let go under the pedal is outlined until the pedal lifts.
  const send = (cmd) => client.request('engine', cmd)
  await send({ op: 'noteOn', note: 62, velocity: 64, source: 'smoke-strip' })
  const held = await waitFor(app, `${STATE_OF(62)} === 'held'`, TIMEOUT_MS)
  await send({ op: 'sustain', on: true })
  await send({ op: 'noteOff', note: 62, source: 'smoke-strip' })
  const sustained = await waitFor(app, `${STATE_OF(62)} === 'sustained'`, TIMEOUT_MS)
  await send({ op: 'sustain', on: false })
  const gone = await waitFor(app, `${STATE_OF(62)} === null`, TIMEOUT_MS)
  check(
    'auto-boot: a note released under the sustain pedal shows outlined (sustained) on the strip and clears when the pedal lifts',
    held && sustained && gone,
    JSON.stringify({ held, sustained, gone }),
  )

  // Tab pedal (#162), real keys: with focus on the page, Tab held keeps a chord (A and D: C4 and
  // E4) sounding after both keys come up, and Tab up releases both. The strip's outline is
  // main's sustained voice.
  await app.eval(`document.activeElement?.blur()`)
  await app.key('Tab', 'down')
  await app.key('KeyA', 'down')
  await app.key('KeyD', 'down')
  const tabHeld = await waitFor(
    app,
    `${STATE_OF(60)} === 'held' && ${STATE_OF(64)} === 'held'`,
    TIMEOUT_MS,
  )
  await app.key('KeyA', 'up')
  await app.key('KeyD', 'up')
  const ringsOn = await waitFor(
    app,
    `${STATE_OF(60)} === 'sustained' && ${STATE_OF(64)} === 'sustained'`,
    TIMEOUT_MS,
  )
  const mainSustained = await app.eval(
    `window.usyn.invoke('sc:getSnapshot').then((snapshot) => [60, 64].map((note) => snapshot.voices.filter((voice) => voice.note === note && voice.state === 'sustained').length))`,
  )
  const focusKept = await app.eval(`document.activeElement === document.body`)
  await app.key('Tab', 'up')
  const released = await waitFor(
    app,
    `${STATE_OF(60)} === null && ${STATE_OF(64)} === null`,
    TIMEOUT_MS,
  )
  check(
    'auto-boot: real keys Tab down, A and D down and up: the chord C4 E4 rings on outlined (sustained) after its keys are up, and Tab up releases both — Tab held is the typing pedal, and moved no focus (#162)',
    tabHeld &&
      ringsOn &&
      Array.isArray(mainSustained) &&
      mainSustained.every((count) => count >= 1) &&
      focusKept &&
      released,
    JSON.stringify({ tabHeld, ringsOn, mainSustained, focusKept, released }),
  )

  checks.push(await driveBendModKeys(app, client))
  checks.push(await driveChordPads(app))
  // Last: Hold outlives a blur by design, so its clause turns it off before anything follows.
  checks.push(await driveHold(app))
  checks.push(await driveTapTempo(app))
  return checks
}

const HOLD_TAG = `document.querySelector('${STRIP} .kb-hold')`
const HOLD_ON = `(${HOLD_TAG}?.getAttribute('aria-pressed') === 'true')`
/** The notes main holds (`held` voices), each once, in pitch order: Hold keeps a voice there. */
const MAIN_HELD = `window.usyn.invoke('sc:getSnapshot').then((snapshot) => [...new Set(snapshot.voices.filter((voice) => voice.state === 'held').map((voice) => voice.note))].sort((a, b) => a - b))`

/**
 * Hold (#165), real keys with focus on the page and SC up: backslash on, A D G each pressed and
 * let go builds C4 E4 G4 that stays in main with every key up, shown in the strip's `hold` state;
 * D again ends E4 only; backslash off releases the rest; a blur ends what Hold keeps and leaves
 * Hold on. Identity is the key: A at another octave keeps K's pitch too and never ends it, and K's
 * own second press does. Shift+1 keeps a pad until pressed again. Panic forgets what Hold kept, so
 * the next A starts C4. At 1280×800 the tag adds no height to the strip (measured against the
 * strip with the tag hidden, in the same run). Leaves Hold off and the octave at 4.
 */
async function driveHold(app) {
  const mainHeldIs = (notes) =>
    until(
      async () => JSON.stringify(await app.eval(MAIN_HELD)) === JSON.stringify(notes),
      TIMEOUT_MS,
    )
  const tap = async (code) => {
    await app.key(code, 'down')
    await app.key(code, 'up')
  }
  const steps = {}
  try {
    await app.eval(`document.activeElement?.blur()`)
    steps.startsOff = (await app.eval(HOLD_ON)) === false
    // The tag is a button too: a real click flips Hold and leaves no focus on it.
    await click(app, HOLD_TAG)
    steps.clickOn = await waitFor(app, HOLD_ON, TIMEOUT_MS)
    steps.clickLetsGo = await app.eval(`document.activeElement !== ${HOLD_TAG}`)
    await click(app, HOLD_TAG)
    steps.clickOff = await waitFor(app, `!${HOLD_ON}`, TIMEOUT_MS)
    await tap('Backslash')
    steps.on = await waitFor(app, HOLD_ON, TIMEOUT_MS)
    for (const code of ['KeyA', 'KeyD', 'KeyG']) await tap(code)
    // Both hands off: the chord is still main's, and the strip shows it kept.
    steps.chordInMain = await mainHeldIs([60, 64, 67])
    steps.chordShown = await waitFor(
      app,
      [60, 64, 67].map((note) => `${STATE_OF(note)} === 'hold'`).join(' && '),
      TIMEOUT_MS,
    )
    // A second press of D ends E4 only.
    await tap('KeyD')
    steps.secondPress = await mainHeldIs([60, 67])
    steps.secondShown = await waitFor(
      app,
      `${STATE_OF(64)} === null && ${STATE_OF(60)} === 'hold' && ${STATE_OF(67)} === 'hold'`,
      TIMEOUT_MS,
    )
    // Backslash off releases the rest.
    await tap('Backslash')
    steps.off = await waitFor(app, `!${HOLD_ON}`, TIMEOUT_MS)
    steps.offReleases = await mainHeldIs([])
    steps.offClears = await waitFor(
      app,
      `${LIT}.every((lit) => !lit.endsWith(':hold'))`,
      TIMEOUT_MS,
    )
    // A blur ends what Hold keeps; Hold stays on.
    await tap('Backslash')
    await tap('KeyA')
    steps.blurHeld = await mainHeldIs([60])
    await app.eval(`window.dispatchEvent(new Event('blur'))`)
    steps.blurReleases = await mainHeldIs([])
    steps.blurClears = await waitFor(app, `${STATE_OF(60)} !== 'hold'`, TIMEOUT_MS)
    steps.blurKeepsHold = (await app.eval(HOLD_ON)) === true
    // Identity is the key: K at octave 4 and A at octave 5 are both C5 (72). A's second press
    // ends nothing while K keeps the pitch; K's own second press, at octave 5 now, ends it.
    await tap('KeyK')
    steps.kKeeps = await mainHeldIs([72])
    await app.key('KeyX', 'press')
    await tap('KeyA')
    // A's first press keeps 72 as well: with pitch identity it would have ended K's note.
    steps.otherKeyKeepsToo = await waitFor(app, `${STATE_OF(72)} === 'hold'`, TIMEOUT_MS)
    await tap('KeyA')
    steps.otherKeyLeavesIt = await waitFor(app, `${STATE_OF(72)} === 'hold'`, TIMEOUT_MS)
    await tap('KeyK')
    steps.ownKeyEnds = await mainHeldIs([])
    await app.key('KeyZ', 'press')
    steps.octaveBack = (await app.eval(STEPPER)) === 'C4'
    // A pad in Hold: Shift+1 let go keeps its chord in main; Shift+1 again ends it.
    await app.key('Digit1', 'down', SHIFT)
    await app.key('Digit1', 'up', SHIFT)
    // The Chord pill is back on its own setting here (none: one note), so any voice is the pad.
    steps.padKept = await until(async () => (await app.eval(MAIN_HELD))?.length >= 1, TIMEOUT_MS)
    await app.key('Digit1', 'down', SHIFT)
    await app.key('Digit1', 'up', SHIFT)
    steps.padEnds = await mainHeldIs([])
    // Panic ends main's voices: Hold forgets them (no ghost key), and the next A starts C4 again.
    await tap('KeyA')
    await tap('KeyD')
    steps.panicHeld = await mainHeldIs([60, 64])
    await click(app, `document.querySelector('.header-end .button-danger')`)
    steps.panicEnds = await mainHeldIs([])
    steps.panicClears = await waitFor(
      app,
      `${LIT}.every((lit) => !lit.endsWith(':hold'))`,
      TIMEOUT_MS,
    )
    steps.panicKeepsHold = (await app.eval(HOLD_ON)) === true
    await tap('KeyA')
    steps.afterPanicStarts = await mainHeldIs([60])
    steps.afterPanicShown = await waitFor(app, `${STATE_OF(60)} === 'hold'`, TIMEOUT_MS)
    await tap('KeyA')
    steps.afterPanicEnds = await mainHeldIs([])
    // The tag adds no row and no width at 1280×800: the strip is as tall as with the tag hidden.
    await app.size(1280, 800)
    steps.fit = await app.eval(`(() => {
      const section = document.querySelector('${STRIP}')
      const start = document.querySelector('${STRIP} .kb-start')
      const tagEl = ${HOLD_TAG}
      const caption = document.querySelector('${STRIP} .kb-caption')?.getBoundingClientRect()
      if (!section || !start || !tagEl || !caption) return false
      tagEl.style.display = 'none'
      const without = section.getBoundingClientRect().height
      tagEl.style.display = ''
      const strip = section.getBoundingClientRect()
      const tag = tagEl.getBoundingClientRect()
      return Math.abs(strip.height - without) <= 0.5 &&
        start.scrollWidth <= start.clientWidth &&
        tag.height <= caption.height + 0.5 &&
        tag.right <= start.getBoundingClientRect().right
    })()`)
  } finally {
    // Never leave Hold on, a key down, a note kept or the octave moved for the clauses after this one.
    for (const code of ['KeyA', 'KeyD', 'KeyG', 'KeyK', 'Digit1']) await app.key(code, 'up')
    if ((await app.eval(STEPPER)) === 'C5') await app.key('KeyZ', 'press')
    if (await app.eval(HOLD_ON)) await tap('Backslash')
    steps.leftOff = (await app.eval(HOLD_ON)) === false
  }
  return {
    label:
      'auto-boot: real keys (#165): backslash turns Hold on, A D G pressed and let go keep C4 E4 G4 held in main with both hands off (the strip shows them kept), D again ends E4 only, backslash off releases the rest, a blur ends what Hold keeps and leaves Hold on; A at octave 5 never ends the C5 that K keeps and K’s own second press does; Shift+1 keeps a pad until pressed again; Panic leaves no ghost key and the next A starts C4; the tag adds no height to the strip at 1280×800',
    ok: Object.values(steps).every((step) => step === true),
    detail: JSON.stringify({
      steps,
      mainHeld: await app.eval(MAIN_HELD),
      lit: await app.eval(LIT),
    }),
  }
}

/**
 * Tap tempo on backquote (#165), real keys: from 90 BPM, four taps half a second apart set
 * main's tempo near 120 (IPC jitter moves each tap a little). Puts back the tempo it found.
 */
async function driveTapTempo(app) {
  const clock = () =>
    app.eval(`window.usyn.invoke('sc:getSnapshot').then((snapshot) => snapshot.clock)`)
  const before = await clock()
  const steps = { internal: before?.source === 'internal' }
  try {
    await app.eval(`window.usyn.invoke('sc:setClock', { bpm: 90 })`)
    steps.from90 = await until(async () => (await clock())?.bpm === 90, TIMEOUT_MS)
    // The clock forgets a run after 2 s: start clean.
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    await app.eval(`document.activeElement?.blur()`)
    for (let i = 0; i < 4; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 500))
      await app.key('Backquote', 'down')
      await app.key('Backquote', 'up')
    }
    steps.tapped = await until(async () => {
      const bpm = (await clock())?.bpm
      return typeof bpm === 'number' && bpm >= 110 && bpm <= 130
    }, TIMEOUT_MS)
  } finally {
    if (typeof before?.bpm === 'number')
      await app.eval(`window.usyn.invoke('sc:setClock', { bpm: ${before.bpm} })`)
  }
  return {
    label:
      'auto-boot: real keys (#165): four backquote taps half a second apart move main’s tempo from 90 to about 120 BPM, through the Tap button’s path',
    ok: Object.values(steps).every(Boolean),
    detail: JSON.stringify({ steps, before: before?.bpm, after: (await clock())?.bpm }),
  }
}

/**
 * Chord pads (#164), real keys with focus on the page and SC up: D major and a triad from main's
 * perform state, the lit keys read off the strip (main's voices). Puts back the scale and chord it
 * found, and leaves the typing octave at 4.
 */
async function driveChordPads(app) {
  const perform = (params) =>
    app.eval(`window.usyn.invoke('sc:perform', ${JSON.stringify(params)})`)
  const litIs = (notes, state = 'held') =>
    waitFor(
      app,
      `JSON.stringify(${LIT}) === ${JSON.stringify(JSON.stringify(notes.map((note) => `${note}:${state}`)))}`,
      TIMEOUT_MS,
    )
  const before = (await perform({ action: 'get' }))?.performance
  const steps = {}
  try {
    await perform({
      action: 'set',
      performance: { scale: { root: 2, name: 'major' }, chord: { shape: 'triad', spread: 0 } },
    })
    await app.eval(`document.activeElement?.blur()`)
    // Pad 1 in D major: D4 F♯4 A4, the key-up coming after Shift was let go.
    await app.key('Digit1', 'down', SHIFT)
    steps.one = await litIs([62, 66, 69])
    await app.key('Digit1', 'up')
    steps.oneUp = await litIs([])
    // Pad 2 held while X moves the octave: its key-up still lets go of E4 G4 B4.
    await app.key('Digit2', 'down', SHIFT)
    steps.two = await litIs([64, 67, 71])
    await app.key('KeyX', 'press')
    await app.key('Digit2', 'up', SHIFT)
    steps.twoUp = await litIs([])
    await app.key('KeyZ', 'press')
    steps.octaveBack = (await app.eval(STEPPER)) === 'C4'
    // Pad 8 is the octave above pad 1.
    await app.key('Digit8', 'down', SHIFT)
    steps.eight = await litIs([74, 78, 81])
    await app.key('Digit8', 'up', SHIFT)
    steps.eightUp = await litIs([])
    // Tab's pedal holds a pad, as it holds a played key.
    await app.key('Tab', 'down')
    await app.key('Digit1', 'down', SHIFT)
    await app.key('Digit1', 'up', SHIFT)
    steps.sustained = await litIs([62, 66, 69], 'sustained')
    await app.key('Tab', 'up')
    steps.pedalUp = await litIs([])
  } finally {
    // A step that threw must not leave the pedal or a pad down for the clauses after it.
    await app.key('Tab', 'up')
    for (const code of ['Digit1', 'Digit2', 'Digit8']) await app.key(code, 'up')
    if (before)
      await perform({ action: 'set', performance: { scale: before.scale, chord: before.chord } })
  }
  const names = [
    'one',
    'oneUp',
    'two',
    'twoUp',
    'octaveBack',
    'eight',
    'eightUp',
    'sustained',
    'pedalUp',
  ]
  return {
    label:
      'auto-boot: real keys (#164), D major with a triad: Shift+1 lights exactly D4 F♯4 A4 and 1 up (Shift let go first) clears them; Shift+2 held across X lights E4 G4 B4 and its key-up clears them; Shift+8 lights D5 F♯5 A5; under Tab a pad rings on outlined until Tab comes up',
    ok: names.every((name) => steps[name] === true),
    detail: JSON.stringify({ steps, arp: before?.arp?.on, lit: await app.eval(LIT) }),
  }
}

/**
 * 1 / 2 bend and 3 to 8 set the mod wheel (#163), real keys with focus on the page, read from
 * main's rack over the WS. Leaves the bend centred and the mod at 0.
 */
async function driveBendModKeys(app, client) {
  const rack = async () => (await client.request('engine', { op: 'list' })).result?.state
  const wheelsAre = (bend, mod) =>
    until(async () => {
      const state = await rack()
      return state?.bend === bend && (mod === undefined || state.mod === mod)
    }, TIMEOUT_MS)
  await app.eval(`document.activeElement?.blur()`)
  const steps = {}
  await app.key('Digit1', 'down')
  steps.down = await wheelsAre(-1)
  await app.key('Digit2', 'down')
  steps.overUp = await wheelsAre(1)
  await app.key('Digit2', 'up')
  steps.backDown = await wheelsAre(-1)
  await app.key('Digit1', 'up')
  steps.centre = await wheelsAre(0)
  // Shift+1 is a chord pad (#164): no bend.
  await app.key('Digit1', 'down', SHIFT)
  await new Promise((resolve) => setTimeout(resolve, NO_VOICE_SETTLE_MS))
  steps.shiftNoBend = (await rack())?.bend === 0
  await app.key('Digit1', 'up', SHIFT)
  const mods = []
  // Each key moves the mod off the value before it (it starts at 0), so none passes untouched.
  for (const digit of [4, 5, 6, 7, 3, 8]) {
    await app.key(`Digit${digit}`, 'press')
    mods.push(await wheelsAre(0, (digit - 3) / 5))
  }
  // A blur with 2 held centres the bend; the mod stays at 1.
  await app.key('Digit2', 'down')
  steps.heldUp = await wheelsAre(1, 1)
  await app.eval(`window.dispatchEvent(new Event('blur'))`)
  steps.blurCentres = await wheelsAre(0, 1)
  await app.key('Digit2', 'up')
  await app.key('Digit3', 'press')
  steps.modBack = await wheelsAre(0, 0)
  return {
    label:
      'auto-boot: real keys: 1 held bends −1 in main, 2 over it +1, 2 up back to −1, 1 up centre; Shift+1 bends nothing; 3 to 8 set the mod 0, 0.2 … 1; a blur with 2 held centres the bend and leaves the mod (#163)',
    ok: Object.values(steps).every(Boolean) && mods.every(Boolean),
    detail: JSON.stringify({ steps, mods, state: await rack() }),
  }
}

/** Scale shading and the root mark (48.8, #64), SC off: main's perform state drives the strip. */
export async function driveStripScale(app) {
  const checks = []
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail })
  const perform = (params) =>
    app.eval(`window.usyn.invoke('sc:perform', ${JSON.stringify(params)})`)
  const setScale = (scale) => perform({ action: 'set', performance: { scale } })
  const marked = async () => ({
    out: await app.eval(KEYS_WITH('[data-scale="out"]')),
    roots: await app.eval(KEYS_WITH('[data-root]')),
    bars: await app.eval(KEYS_WITH(':has(> .key-root-mark)')),
  })
  // C D♯ F G♯ A♯ in each octave of C2–C7, then C7 itself.
  const D_MAJOR_OUT = [36, 48, 60, 72, 84]
    .flatMap((c) => [c, c + 3, c + 5, c + 8, c + 10])
    .concat(96)
  const D_ROOTS = [38, 50, 62, 74, 86]
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

  const before = (await perform({ action: 'get' }))?.performance?.scale
  try {
    // Shading: D major from main shades its out-of-scale keys and marks every D.
    const set = await setScale({ root: 2, name: 'major' })
    const shaded = await waitFor(
      app,
      `JSON.stringify(${KEYS_WITH('[data-root]')}) === ${JSON.stringify(JSON.stringify(D_ROOTS))}`,
      TIMEOUT_MS,
    )
    const dMajor = await marked()
    check(
      'drive: sc:perform sets D major → the strip shades exactly its out-of-scale keys (C D♯ F G♯ A♯, C7) and marks every D as the root (48.8, #64)',
      set?.performance?.scale?.name === 'major' &&
        shaded &&
        same(dMajor.out, D_MAJOR_OUT) &&
        same(dMajor.roots, D_ROOTS) &&
        same(dMajor.bars, D_ROOTS),
      JSON.stringify({ set: set?.performance?.scale ?? set, dMajor }),
    )

    // Lit on a shaded key: C4 (out of scale) and D4 (the root) held together read alike.
    await app.key('KeyA', 'down')
    await app.key('KeyS', 'down')
    const lit = await waitFor(
      app,
      `${STATE_OF(60)} === 'held' && ${STATE_OF(62)} === 'held'`,
      TIMEOUT_MS,
    )
    const fills = await app.eval(`[60, 62].map((note) => {
      const el = document.querySelector('${STRIP} .key[data-midi="' + note + '"]')
      const style = el && getComputedStyle(el)
      return { scale: el?.dataset.scale ?? null, color: style?.backgroundColor, image: style?.backgroundImage }
    })`)
    await app.key('KeyA', 'up')
    await app.key('KeyS', 'up')
    const cleared = await waitFor(app, `${LIT}.length === 0`, TIMEOUT_MS)
    check(
      'drive: keys A and S down light C4 (shaded, out of scale) and D4 (the root) as held with the same accent fill, and up clears them — typing is unaffected (48.8, #64)',
      lit &&
        fills?.[0]?.scale === 'out' &&
        fills?.[1]?.scale === null &&
        fills[0].color === fills[1].color &&
        fills[0].image === fills[1].image &&
        fills[0].image === 'none' &&
        cleared,
      JSON.stringify({ lit, fills, cleared }),
    )

    // A user mask: E G B above E moves the shading and the root.
    await setScale({ root: 4, mask: 0b1000_1001 })
    const E_ROOTS = [40, 52, 64, 76, 88]
    const moved = await waitFor(
      app,
      `JSON.stringify(${KEYS_WITH('[data-root]')}) === ${JSON.stringify(JSON.stringify(E_ROOTS))}`,
      TIMEOUT_MS,
    )
    const user = await marked()
    const inOctave = [60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71].filter(
      (note) => Array.isArray(user.out) && !user.out.includes(note),
    )
    check(
      'drive: a user mask (E G B on E) shades every other key and marks every E (48.8, #64)',
      moved &&
        same(inOctave, [64, 67, 71]) &&
        user.out?.length === 61 - 15 &&
        same(user.bars, E_ROOTS),
      JSON.stringify({ moved, inOctave, user }),
    )
  } finally {
    // Off: chromatic, then the scale the strip found.
    await setScale({ root: 0, name: 'chromatic' })
    const off = await waitFor(
      app,
      `${KEYS_WITH('[data-scale]')}.length === 0 && ${KEYS_WITH('[data-root]')}.length === 0 && document.querySelectorAll('${STRIP} .key-root-mark').length === 0`,
      TIMEOUT_MS,
    )
    check(
      'drive: chromatic (scale lock off) leaves no key shaded or marked — the strip as it was (48.8, #64)',
      off,
      JSON.stringify({ off }),
    )
    if (before) await setScale(before)
  }
  return checks
}
