/**
 * The app smoke's knob clause (drive phase — knobs need no SC): the
 * Subtractive panel's Cutoff knob (30–18 000 Hz on a log scale, default 2000,
 * step 1) driven with real CDP input. Every value is exact and in real units,
 * so a knob that reported its 0..1 position, or no aria-valuetext, fails:
 *
 *   key ArrowUp on the focused knob     2000 → 2132 (1%), "2.00 kHz" → "2.13 kHz";
 *                                       the keydown is defaultPrevented
 *   one wheel notch (40 px) over it     2132 → 2273 (1%); the wheel event reaches
 *                                       the window defaultPrevented (non-passive)
 *   a Ctrl-wheel (pinch-zoom)           not prevented, moves nothing
 *   double-click                        back to the default, 2000
 *   10 px drag up                       2000 → 2754 (5%)
 *   capture lost mid-drag               further moves do nothing
 *   a move with the button already up   ends the drag: it moves nothing, nor
 *                                       does a later move
 *
 * driveKnob(app) returns one { label, ok, detail } per check, for the smoke
 * to report; it leaves no listener behind and the knob blurred.
 */

const KNOB = `document.querySelector('.engine-panel [data-param="cutoff"] .knob')`
const SETTLE = 'await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'
const NOTCH_PX = 40
const CTRL = 2

/** Cutoff's value and text once React has rendered whatever the last input did. */
async function read(app) {
  return app.eval(`(async () => {
    ${SETTLE}
    const knob = ${KNOB}
    return { now: knob?.getAttribute('aria-valuenow') ?? null, text: knob?.getAttribute('aria-valuetext') ?? null }
  })()`)
}

const is = (state, now, text) => state?.now === String(now) && state?.text === text

export async function driveKnob(app) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: knob: ${label}`, ok: Boolean(ok), detail })

  // The Subtractive panel, with window listeners that see what reaches the page.
  const center = await app.eval(`(async () => {
    const rail = [...document.querySelectorAll('.rail-item')]
    rail.find((el) => el.innerText.includes('Subtractive'))?.click()
    ${SETTLE}
    const seen = { keys: [], wheels: [], pointerId: null }
    seen.onKey = (e) => seen.keys.push({ key: e.key, prevented: e.defaultPrevented })
    seen.onWheel = (e) => seen.wheels.push({ ctrl: e.ctrlKey, prevented: e.defaultPrevented })
    seen.onDown = (e) => { seen.pointerId = e.pointerId }
    addEventListener('keydown', seen.onKey)
    addEventListener('wheel', seen.onWheel)
    addEventListener('pointerdown', seen.onDown, true)
    window.__knobSmoke = seen
    const box = ${KNOB}.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })()`)
  const { x, y } = center
  const press = (atY, clickCount = 1) =>
    app.mouse({ type: 'mousePressed', x, y: atY, button: 'left', buttons: 1, clickCount })
  const release = (atY, clickCount = 1) =>
    app.mouse({ type: 'mouseReleased', x, y: atY, button: 'left', buttons: 0, clickCount })
  const moveTo = (atY, buttons) =>
    app.mouse({ type: 'mouseMoved', x, y: atY, button: buttons ? 'left' : 'none', buttons })
  const lastSeen = (list) => app.eval(`window.__knobSmoke.${list}.at(-1) ?? null`)

  try {
    const start = await read(app)
    check(
      'Cutoff starts at its default (aria-valuenow 2000, aria-valuetext "2.00 kHz")',
      is(start, 2000, '2.00 kHz'),
      JSON.stringify(start),
    )

    // Keyboard: the acceptance check of #22.
    await app.eval(`${KNOB}.focus()`)
    await app.key('ArrowUp')
    const afterKey = await read(app)
    check(
      'key ArrowUp on the focused knob: aria-valuenow 2000 → 2132, aria-valuetext "2.00 kHz" → "2.13 kHz"',
      is(afterKey, 2132, '2.13 kHz'),
      `${JSON.stringify(start)} → ${JSON.stringify(afterKey)}`,
    )
    const key = await lastSeen('keys')
    check(
      'its ArrowUp keydown reaches the window defaultPrevented (the page cannot scroll)',
      key?.key === 'ArrowUp' && key.prevented === true,
      JSON.stringify(key),
    )

    // Wheel: a non-passive listener moves it 1% and keeps the page still.
    await app.mouse({ type: 'mouseMoved', x, y })
    await app.mouse({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: -NOTCH_PX })
    const afterWheel = await read(app)
    const wheel = await lastSeen('wheels')
    check(
      'one wheel notch moves it exactly 1% (2132 → 2273) and reaches the window defaultPrevented',
      is(afterWheel, 2273, '2.27 kHz') && wheel?.ctrl === false && wheel.prevented === true,
      `${JSON.stringify(afterWheel)}, window saw ${JSON.stringify(wheel)}`,
    )
    await app.mouse({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: -NOTCH_PX, modifiers: CTRL })
    const afterCtrlWheel = await read(app)
    const ctrlWheel = await lastSeen('wheels')
    check(
      'a Ctrl-wheel (pinch-zoom) over it is not prevented and moves nothing',
      is(afterCtrlWheel, 2273, '2.27 kHz') &&
        ctrlWheel?.ctrl === true &&
        ctrlWheel.prevented === false,
      `${JSON.stringify(afterCtrlWheel)}, window saw ${JSON.stringify(ctrlWheel)}`,
    )

    // Double-click: back to the default.
    await press(y, 1)
    await release(y, 1)
    await press(y, 2)
    await release(y, 2)
    const afterDouble = await read(app)
    check(
      'a double-click returns it to its default (2000, "2.00 kHz")',
      is(afterDouble, 2000, '2.00 kHz'),
      JSON.stringify(afterDouble),
    )

    // Drag, then lose pointer capture mid-drag.
    await press(y)
    await moveTo(y - 10, 1)
    const dragged = await read(app)
    check(
      'a 10 px drag up moves it 5% (2000 → 2754)',
      is(dragged, 2754, '2.75 kHz'),
      JSON.stringify(dragged),
    )
    await app.eval(`${KNOB}.releasePointerCapture(window.__knobSmoke.pointerId)`)
    await moveTo(y - 20, 1)
    const afterLost = await read(app)
    await release(y - 20)
    check(
      'a drag that loses pointer capture stops: 10 px more moves nothing',
      is(afterLost, 2754, '2.75 kHz'),
      JSON.stringify(afterLost),
    )

    // A release the knob never saw: a move arrives with the button already up.
    await press(y)
    await moveTo(y - 10, 0)
    const buttonUp = await read(app)
    await moveTo(y - 20, 1)
    const later = await read(app)
    await release(y - 20)
    check(
      'a move with the button already up ends the drag: it moves nothing, nor does a later move',
      is(buttonUp, 2754, '2.75 kHz') && is(later, 2754, '2.75 kHz'),
      `${JSON.stringify(buttonUp)}, then ${JSON.stringify(later)}`,
    )

    // Ctrl-click (the macOS context menu): the knob's menu opens and no drag starts under it (#93).
    await app.mouse({
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      modifiers: CTRL,
    })
    await app.mouse({
      type: 'mouseMoved',
      x,
      y: y - 10,
      button: 'left',
      buttons: 1,
      modifiers: CTRL,
    })
    const underMenu = await read(app)
    const menuOpen = await app.eval(`document.querySelector('.knob-menu') !== null`)
    await app.mouse({
      type: 'mouseReleased',
      x,
      y: y - 10,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      modifiers: CTRL,
    })
    await app.key('Escape')
    const menuGone = await app.eval(
      `(async () => { ${SETTLE}; return document.querySelector('.knob-menu') === null })()`,
    )
    check(
      'a Ctrl-click opens the knob menu and starts no drag: a move under the menu moves nothing; Escape closes it',
      is(underMenu, 2754, '2.75 kHz') && menuOpen && menuGone,
      JSON.stringify({ underMenu, menuOpen, menuGone }),
    )
  } finally {
    await app.eval(`(() => {
      const seen = window.__knobSmoke
      if (seen) {
        removeEventListener('keydown', seen.onKey)
        removeEventListener('wheel', seen.onWheel)
        removeEventListener('pointerdown', seen.onDown, true)
        delete window.__knobSmoke
      }
      document.activeElement?.blur()
    })()`)
  }
  return results
}
