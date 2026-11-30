/**
 * The app smoke's performance-strip clauses (#60). Every check reads what the
 * page shows — the pills, their panels, focus — and what main holds (its
 * `sc:perform` answer), never the renderer's own state.
 *
 *   drivePerformOff(app)   drive phase, SC off:
 *     row         the strip is one 32 px row over the keyboard strip, its pills
 *                 Voice, Scale, Chord, Arp, then Transpose and Clock
 *     arp         a real click on the Arp pill's label turns the arp on in main
 *                 (the pill reads it), a second turns it off; the Latch tag
 *                 toggles latch the same way (51.3)
 *     panel       a real click on Voice opens its panel; Esc closes it and
 *                 hands focus back to the pill (51.2); one panel at a time; a
 *                 press outside closes the Clock panel
 *     typing      with a panel open, key KeyA still plays (lights C4): the
 *                 strip takes no letters (51.7)
 *     step wheel  the Scale panel's Stepped wheel switch is disabled under
 *                 chromatic; under a scale a real click turns it on in main's
 *                 block and a second off (#170)
 *     fit         with the strip, every engine panel fits 1280×800 and
 *                 1600×1000 without scrolling (51.6)
 *
 * Each returns one { label, ok, detail } per check, and leaves the arp and
 * latch off, no panel open, the first engine selected and the window at
 * 1280×800 (perform changes mark the preset dirty: 50.3).
 */
import { click, until, waitFor } from './app-smoke-panel.mjs'

const STRIP = '.perform-strip'
const PILL = (section) => `document.querySelector('${STRIP} .ps-pill[data-section="${section}"]')`
const ARP_LABEL = `document.querySelector('${STRIP} .ps-split-label')`
const LATCH = `document.querySelector('${STRIP} .ps-latch')`
const ARP_VALUE = `document.querySelector('${STRIP} .ps-split-value')`
const PANEL = (section) => `document.querySelector('#ps-panel-${section}')`
const OPEN_PANELS = `document.querySelectorAll('${STRIP} .ps-panel').length`
const C4_STATE = `(document.querySelector('.keyboard-strip .key[data-midi="60"]')?.dataset.state ?? null)`

const performBlock = async (app) =>
  (await app.eval(`window.usyn.invoke('sc:perform', { action: 'get' })`))?.performance

/** Every engine's panel overflow at the window's size, with the strip's height. */
const FIT = `(async () => {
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
  return { scrolls, strip: document.querySelector('${STRIP}')?.getBoundingClientRect().height ?? null }
})()`

export async function drivePerformOff(app) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: performance strip: ${label}`, ok: Boolean(ok), detail })

  await app.size(1280, 800)

  // The row: 32 px, between the workspace and the keyboard strip, its pills in order.
  const row = await app.eval(`(() => {
    const strip = document.querySelector('${STRIP}')
    if (!strip) return null
    return {
      height: strip.getBoundingClientRect().height,
      before: strip.nextElementSibling?.classList.contains('keyboard-strip') ?? false,
      pills: [...strip.querySelectorAll('[data-section]:is(.ps-pill, .ps-split-value)')].map((el) => el.dataset.section),
    }
  })()`)
  check(
    'one 32 px row over the keyboard strip: Voice, Scale, Chord, Arp, Transpose, Clock',
    row?.height === 32 &&
      row.before &&
      row.pills.join() === 'voice,scale,chord,arp,transpose,clock',
    JSON.stringify(row),
  )

  // The Arp pill's label: one click turns the arp on in main, another off (51.3).
  const engine = (await app.eval(`window.usyn.invoke('sc:perform', { action: 'get' })`))?.engine
  const before = await performBlock(app)
  try {
    await click(app, ARP_LABEL)
    const arpOn = await until(async () => (await performBlock(app))?.arp.on === true)
    const pillOn = await waitFor(
      app,
      `${ARP_LABEL}?.getAttribute('aria-pressed') === 'true' && ${ARP_VALUE}?.textContent.includes('×')`,
    )
    await click(app, ARP_LABEL)
    const arpOff = await until(async () => (await performBlock(app))?.arp.on === false)
    check(
      'a click on the Arp label turns the arp on in main and the pill reads it; a second turns it off',
      before?.arp.on === false && arpOn && pillOn && arpOff,
      JSON.stringify({ before: before?.arp, arpOn, pillOn, arpOff }),
    )

    await click(app, LATCH)
    const latchOn = await until(async () => (await performBlock(app))?.arp.latch === true)
    const tagOn = await waitFor(app, `${LATCH}?.getAttribute('aria-pressed') === 'true'`)
    await click(app, LATCH)
    const latchOff = await until(async () => (await performBlock(app))?.arp.latch === false)
    check(
      'a click on the Latch tag toggles latch in main, without opening the panel',
      latchOn && tagOn && latchOff && (await app.eval(OPEN_PANELS)) === 0,
      JSON.stringify({ latchOn, tagOn, latchOff }),
    )
  } finally {
    // Whatever failed above, the arp and latch end off (only if still on: a set marks the preset dirty).
    const arp = (await performBlock(app).catch(() => null))?.arp
    if (engine && (arp?.on || arp?.latch)) {
      await app
        .eval(
          `window.usyn.invoke('sc:perform', { action: 'set', engine: ${JSON.stringify(engine)}, performance: { arp: { on: false, latch: false } } })`,
        )
        .catch(() => {})
    }
  }

  // A panel: open by a real click, closed by Esc, focus back on its pill (51.2).
  await click(app, PILL('voice'))
  const voiceOpen = await waitFor(app, `${PANEL('voice')} !== null`)
  await click(app, PILL('scale'))
  const oneAtATime = await waitFor(
    app,
    `${PANEL('scale')} !== null && ${PANEL('voice')} === null && ${OPEN_PANELS} === 1`,
  )
  // Musical typing keeps the keyboard with a panel open (51.7).
  await app.key('KeyA', 'down')
  const typed = await waitFor(app, `${C4_STATE} === 'held'`)
  await app.key('KeyA', 'up')
  const released = await waitFor(app, `${C4_STATE} === null`)
  await app.key('Escape', 'press')
  const escaped = await waitFor(
    app,
    `${OPEN_PANELS} === 0 && document.activeElement === ${PILL('scale')}`,
  )
  check(
    'a click opens a panel, one at a time; Esc closes it and hands focus back to the pill',
    voiceOpen && oneAtATime && escaped,
    JSON.stringify({ voiceOpen, oneAtATime, escaped }),
  )
  check(
    'with a panel open, key KeyA still plays (C4 lit, then cleared): the strip takes no letters',
    typed && released,
    JSON.stringify({ typed, released }),
  )

  await click(app, PILL('clock'))
  const clockOpen = await waitFor(app, `${PANEL('clock')} !== null`)
  await click(app, `document.querySelector('#engine-title')`)
  const outside = await waitFor(app, `${OPEN_PANELS} === 0`)
  check(
    'the Clock panel opens, and a press outside the strip closes it',
    clockOpen && outside,
    JSON.stringify({ clockOpen, outside }),
  )

  // The Scale pill's stepped wheel switch (#170): disabled under chromatic and under a user
  // scale of all twelve notes; under a scale a real click turns it on in main's block, a second
  // off; the panel stays on screen. What the switch does to the pitch is the rack's and is heard
  // in wheel-steps.integration.test.ts: this clause covers the window to main only.
  const STEP_SWITCH = `document.querySelector('#ps-panel-scale .switch[aria-label="Stepped wheel"]')`
  const scaleBefore = (await performBlock(app))?.scale
  const setScale = (scale) =>
    app.eval(
      `window.usyn.invoke('sc:perform', { action: 'set', engine: ${JSON.stringify(engine)}, performance: { scale: ${JSON.stringify(scale)} } })`,
    )
  try {
    await setScale({ root: 0, name: 'chromatic' })
    await click(app, PILL('scale'))
    const scaleOpen = await waitFor(app, `${PANEL('scale')} !== null && ${STEP_SWITCH} !== null`)
    const chromaticOff = await waitFor(app, `${STEP_SWITCH}?.disabled === true`)
    await setScale({ root: 0, mask: 0xfff })
    const twelveOff = await waitFor(
      app,
      `${PANEL('scale')}?.querySelector('[aria-label="C in the scale"]') != null && ${STEP_SWITCH}?.disabled === true`,
    )
    const lockedOut = chromaticOff && twelveOff
    await setScale({ root: 0, name: 'major' })
    const enabled = await waitFor(app, `${STEP_SWITCH}?.disabled === false`)
    await click(app, STEP_SWITCH)
    const on = await until(async () => (await performBlock(app))?.stepWheel === true)
    const reads = await waitFor(
      app,
      `${STEP_SWITCH}?.getAttribute('aria-checked') === 'true' && ${PANEL('scale')}?.textContent.includes('scale degrees')`,
    )
    const onScreen = await app.eval(`(() => {
      const box = ${PANEL('scale')}?.getBoundingClientRect()
      return box ? box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth : false
    })()`)
    await click(app, STEP_SWITCH)
    const off = await until(async () => (await performBlock(app))?.stepWheel === false)
    check(
      'a click on the Scale panel’s Stepped wheel switch turns it on in main under a scale, a second off; it is disabled under chromatic and all twelve notes',
      scaleOpen && lockedOut && enabled && on && reads && onScreen && off,
      JSON.stringify({ scaleOpen, chromaticOff, twelveOff, enabled, on, reads, onScreen, off }),
    )
  } finally {
    // The block as it was: the switch off and the scale back (each only if moved: a set marks the preset dirty).
    const now = await performBlock(app).catch(() => null)
    const restore = {
      ...(now?.stepWheel ? { stepWheel: false } : {}),
      ...(scaleBefore && JSON.stringify(now?.scale) !== JSON.stringify(scaleBefore)
        ? { scale: scaleBefore }
        : {}),
    }
    if (engine && Object.keys(restore).length > 0) {
      await app
        .eval(
          `window.usyn.invoke('sc:perform', { action: 'set', engine: ${JSON.stringify(engine)}, performance: ${JSON.stringify(restore)} })`,
        )
        .catch(() => {})
    }
    if ((await app.eval(OPEN_PANELS).catch(() => 0)) > 0) await app.key('Escape', 'press')
  }

  // The layout floor with the strip in it (51.6), at the minimum window and a big one.
  for (const [width, height] of [
    [1280, 800],
    [1600, 1000],
  ]) {
    await app.size(width, height)
    const fit = await app.eval(FIT)
    check(
      `with the strip, every engine panel fits ${width}×${height} without scrolling`,
      fit?.strip === 32 && Array.isArray(fit.scrolls) && fit.scrolls.length === 0,
      JSON.stringify(fit),
    )
  }
  await app.size(1280, 800)
  return results
}
