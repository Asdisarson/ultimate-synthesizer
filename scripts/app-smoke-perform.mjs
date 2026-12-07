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
 *     arp pattern the Arp panel's row (#135): sixteen cells that all play and
 *                 no row in main; real clicks on a cell move it play → rest →
 *                 tie and on its mark accent it, each landing in main as the
 *                 whole row; halving the length cuts cells and doubling brings
 *                 them back; with a cell focused KeyA still plays and changes
 *                 no cell; the panel stays inside the window; Reset leaves
 *                 main with no row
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

const ARP_CELL = (index) => `document.querySelectorAll('#ps-panel-arp .ps-arp-cell')[${index}]`
const ARP_ACCENT = (index) => `document.querySelectorAll('#ps-panel-arp .ps-arp-accent')[${index}]`
const ARP_BUTTON = (label) =>
  `[...document.querySelectorAll('#ps-panel-arp .ps-arp-pattern button')].find((el) => (el.getAttribute('aria-label') ?? el.textContent) === ${JSON.stringify(label)})`
/** What the Arp panel's row shows: each cell's kind and accent, the slots past the row's end, the summary. */
const ARP_ROW = `(() => {
  const panel = document.querySelector('#ps-panel-arp')
  if (!panel) return null
  const slots = [...panel.querySelectorAll('.ps-arp-slot')]
  const box = panel.getBoundingClientRect()
  const row = panel.querySelector('.ps-arp-row')
  return {
    kinds: slots.map((slot) => slot.querySelector('.ps-arp-cell')?.dataset.kind).join(),
    accents: slots.filter((slot) => slot.querySelector('.ps-arp-accent')?.getAttribute('aria-pressed') === 'true').length,
    off: slots.filter((slot) => slot.dataset.off === 'true').length,
    offDisabled: slots.filter((slot) => slot.dataset.off === 'true').every((slot) => [...slot.querySelectorAll('button')].every((b) => b.disabled)),
    summary: panel.querySelector('.ps-arp-pattern .ps-row-value')?.textContent ?? null,
    textFields: panel.querySelectorAll('input:not([type="range"]):not([type="checkbox"]), textarea, [contenteditable="true"]').length,
    inside: box.top >= 0 && box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
    rowFits: row.scrollWidth <= row.clientWidth,
  }
})()`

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

  // The arp pattern (#135): the row in the Arp panel, driven by real clicks, read back from main.
  try {
    await click(app, ARP_VALUE)
    const arpOpen = await waitFor(app, `${PANEL('arp')} !== null && ${ARP_CELL(15)} != null`)
    const none = await app.eval(ARP_ROW)
    const noneInMain = await performBlock(app)
    check(
      'the Arp panel shows the arp pattern as sixteen cells that all play, and main holds no row',
      arpOpen &&
        none?.kinds === Array(16).fill('play').join() &&
        none.accents === 0 &&
        none.off === 0 &&
        none.summary === 'Every step plays' &&
        none.textFields === 0 &&
        noneInMain !== undefined &&
        !('pattern' in noneInMain.arp),
      JSON.stringify({ arpOpen, none, arp: noneInMain?.arp }),
    )

    const pattern = async () => (await performBlock(app))?.arp.pattern
    await click(app, ARP_CELL(2))
    const rested = await until(async () => (await pattern())?.[2]?.kind === 'rest')
    const firstRow = await pattern()
    await click(app, ARP_CELL(2))
    const tied = await until(async () => (await pattern())?.[2]?.kind === 'tie')
    await click(app, ARP_ACCENT(0))
    const accented = await until(async () => (await pattern())?.[0]?.accent === true)
    const shown = await waitFor(
      app,
      `${ARP_CELL(2)}?.dataset.kind === 'tie' && ${ARP_ACCENT(0)}?.getAttribute('aria-pressed') === 'true'`,
    )
    check(
      'a click on a cell moves it play → rest → tie and one on its mark accents it: main has the whole row, the page shows it',
      rested && firstRow?.length === 16 && tied && accented && shown,
      JSON.stringify({ rested, cells: firstRow?.length, tied, accented, shown }),
    )

    // A cell button has focus now: the letters are still musical typing's (51.7).
    const beforeKey = JSON.stringify(await pattern())
    await app.key('KeyA', 'down')
    const typedOnCell = await waitFor(app, `${C4_STATE} === 'held'`)
    await app.key('KeyA', 'up')
    const releasedOnCell = await waitFor(app, `${C4_STATE} === null`)
    check(
      'with an arp pattern cell focused, key KeyA still plays and changes no cell',
      typedOnCell && releasedOnCell && JSON.stringify(await pattern()) === beforeKey,
      JSON.stringify({ typedOnCell, releasedOnCell }),
    )

    // 16 → 8 → 4 → 2 cuts cell 3; doubling brings it back as it was.
    for (const length of [8, 4, 2]) {
      await click(app, ARP_BUTTON("Halve the arp pattern's length"))
      await until(async () => (await pattern())?.length === length)
    }
    const short = await pattern()
    const shortShown = await app.eval(ARP_ROW)
    await click(app, ARP_BUTTON("Double the arp pattern's length"))
    const back = await until(async () => (await pattern())?.length === 4)
    const long = await pattern()
    await click(app, ARP_BUTTON('Arp pattern length up'))
    const five = await until(async () => (await pattern())?.length === 5)
    check(
      'halving the length cuts cells in main and dims their slots; doubling brings the cut cells back as they were',
      short?.length === 2 &&
        shortShown?.off === 14 &&
        shortShown.offDisabled &&
        shortShown.summary === '2 cells' &&
        back &&
        long?.[2]?.kind === 'tie' &&
        long[0]?.accent === true &&
        five,
      JSON.stringify({ short, shortShown, long, five }),
    )

    for (const [width, height] of [
      [1280, 800],
      [1600, 1000],
    ]) {
      await app.size(width, height)
      const placed = await app.eval(ARP_ROW)
      check(
        `the Arp panel with its arp pattern stays inside the window at ${width}×${height}`,
        placed?.inside && placed.rowFits,
        JSON.stringify(placed),
      )
    }
    await app.size(1280, 800)

    await click(app, ARP_BUTTON('Reset'))
    const cleared = await until(async () => {
      const arp = (await performBlock(app))?.arp
      return arp !== undefined && !('pattern' in arp)
    })
    const clearedShown = await waitFor(
      app,
      `document.querySelector('#ps-panel-arp .ps-arp-pattern .ps-row-value')?.textContent === 'Every step plays'`,
    )
    check(
      'Reset leaves main with no row: every step plays again',
      cleared && clearedShown,
      JSON.stringify({ cleared, clearedShown }),
    )
  } finally {
    // Whatever failed above, no row and no panel are left (only if a row is still there).
    if (engine && (await performBlock(app).catch(() => null))?.arp.pattern) {
      await app
        .eval(
          `window.usyn.invoke('sc:perform', { action: 'set', engine: ${JSON.stringify(engine)}, performance: { arp: { pattern: [] } } })`,
        )
        .catch(() => {})
    }
    if ((await app.eval(OPEN_PANELS).catch(() => 0)) > 0) {
      await app.key('Escape', 'press').catch(() => {})
      await waitFor(app, `${OPEN_PANELS} === 0`).catch(() => {})
    }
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
