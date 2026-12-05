/**
 * The app smoke's engine-view clauses (drive phase, SC off): Settings' Engine
 * view pick, and the two views beside the knobs. Every check reads what the
 * page shows, plus main's own record (`sc:getSettings`, `sc:getSnapshot`):
 *
 *   sliders       picked in Settings, every engine's panel is rows of flat
 *                 sliders (one per knob and per choice), no group row, and it
 *                 fits 1280×800: no scroll, no label or value cut short; a
 *                 real sideways drag on Cutoff's slider raises it in main, a
 *                 drag straight down moves nothing; a double-click resets it
 *   performance   no parameter groups: the eight macro knobs, large, and the
 *                 display under the panel shown, on every engine, no scroll;
 *                 the band's own macro row is not drawn a second time
 *   knobs         puts the panel and the slot back as they were
 *
 * driveEngineViews(app) returns one { label, ok, detail } per check and leaves
 * the knobs view, the first rail engine and a 1280×800 window. The presets
 * scenario uses setEngineView and ENGINE_VIEW for the relaunch.
 */
import { centerOf, waitFor } from './app-smoke-panel.mjs'

const PANEL = `document.querySelector('.engine-panel')`
export const ENGINE_VIEW = `${PANEL}?.dataset.view`
const SLIDER = (param) =>
  `document.querySelector('.engine-panel [data-param="${param}"] .knob.slider')`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Pick a view in Settings with a click on its segment, and wait until the panel wears it. */
export async function setEngineView(app, view) {
  await app.eval(`document.querySelector('[aria-label="Settings"]').click()`)
  const segment = `document.querySelector('.segment[data-engine-view="${view}"]')`
  await waitFor(app, `${segment} !== null`)
  await app.eval(`${segment}.click()`)
  const worn = await waitFor(app, `${ENGINE_VIEW} === '${view}'`)
  await app.eval(`document.querySelector('[aria-label="Settings"]').click()`)
  await waitFor(app, `${segment} === null`)
  return worn === true
}

/** Click each rail engine in turn and read its panel; back on the first engine after. */
async function perEngine(app) {
  return app.eval(`(async () => {
    const out = {}
    for (const item of document.querySelectorAll('.rail-item')) {
      item.click()
      await new Promise((resolve) => setTimeout(resolve, 150))
      const panel = ${PANEL}
      const area = document.querySelector('.panel-area')
      const slot = document.querySelector('.scope-slot')
      const bandMacros = slot.querySelector('.band-macros')
      out[item.innerText.trim().split('\\n')[0]] = {
        view: panel.dataset.view,
        scroll: area.scrollHeight - area.clientHeight,
        wide: area.scrollWidth - area.clientWidth,
        groups: panel.querySelectorAll('.group-row .group').length,
        rows: panel.querySelectorAll('.param[data-face="slider"]').length,
        sliders: panel.querySelectorAll('.knob.slider').length,
        knobs: panel.querySelectorAll('.knob:not(.slider)').length,
        switches: panel.querySelectorAll('.param[data-face="slider"] .switch').length,
        segmented: panel.querySelectorAll('.param .segmented').length,
        cut: [...panel.querySelectorAll('.param-label, .param-value')]
          .filter((el) => el.scrollWidth > el.clientWidth)
          .map((el) => el.textContent),
        macros: panel.querySelectorAll('.perform-macros .knob').length,
        slotShown: slot.dataset.shown,
        bandMacros: bandMacros ? getComputedStyle(bandMacros).display : null,
      }
    }
    document.querySelector('.rail-item')?.click()
    await new Promise((resolve) => setTimeout(resolve, 150))
    return out
  })()`)
}

const stored = async (app, engine, param) =>
  (await app.eval(`window.usyn.invoke('sc:getSnapshot')`))?.engine.params[engine][param]
const savedView = async (app) =>
  (await app.eval(`window.usyn.invoke('sc:getSettings')`))?.ui?.engineView

export async function driveEngineViews(app) {
  const checks = []
  const check = (label, ok, detail) =>
    checks.push({ label: `drive: engine view: ${label}`, ok: Boolean(ok), detail })
  await app.size(1280, 800)
  await app.eval(`document.querySelector('.rail-item')?.click()`)
  const before = await app.eval(`({
    view: ${ENGINE_VIEW},
    slot: Math.round(document.querySelector('.scope-slot').getBoundingClientRect().height),
  })`)

  // Sliders: every param a row, on every engine, inside 1280×800.
  const toSliders = await setEngineView(app, 'sliders')
  const sliders = await perEngine(app)
  const paramsOf = (e) => e.sliders + e.switches
  check(
    'Sliders, picked in Settings, draws every engine as slider rows (a slider per knob and per choice, a switch per toggle, no group row), saved in main, and every panel fits 1280×800 with no label or value cut short',
    before.view === 'knobs' &&
      toSliders &&
      (await savedView(app)) === 'sliders' &&
      sliders !== null &&
      Object.keys(sliders).length === 11 &&
      Object.values(sliders).every(
        (e) =>
          e.view === 'sliders' &&
          e.scroll === 0 &&
          e.wide === 0 &&
          e.groups === 0 &&
          e.knobs === 0 &&
          e.segmented === 0 &&
          e.rows > 0 &&
          paramsOf(e) === e.rows &&
          e.cut.length === 0,
      ),
    JSON.stringify({ before, toSliders, sliders }),
  )

  // A slider drags sideways (right raises); a drag straight down is no move.
  const at = await centerOf(app, SLIDER('cutoff'))
  const start = Number(await app.eval(`${SLIDER('cutoff')}?.getAttribute('aria-valuenow')`))
  let dragged = null
  let down = null
  if (at) {
    await app.mouse({ type: 'mouseMoved', ...at })
    await app.mouse({ type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 })
    await app.mouse({ type: 'mouseMoved', x: at.x, y: at.y + 30, button: 'left', buttons: 1 })
    await sleep(100)
    down = Number(await app.eval(`${SLIDER('cutoff')}?.getAttribute('aria-valuenow')`))
    await app.mouse({ type: 'mouseMoved', x: at.x + 20, y: at.y + 30, button: 'left', buttons: 1 })
    dragged = await waitFor(
      app,
      `Number(${SLIDER('cutoff')}?.getAttribute('aria-valuenow')) > ${start}`,
    )
    await app.mouse({
      type: 'mouseReleased',
      x: at.x + 20,
      y: at.y + 30,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
  }
  const shown = Number(await app.eval(`${SLIDER('cutoff')}?.getAttribute('aria-valuenow')`))
  let inMain = null
  const reached = await (async () => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      inMain = await stored(app, 'subtractive', 'cutoff')
      if (inMain === shown) return true
      await sleep(50)
    }
    return false
  })()
  const orientation = await app.eval(`${SLIDER('cutoff')}?.getAttribute('aria-orientation')`)
  check(
    'a real drag on the Cutoff slider: 30 px straight down moves nothing, 20 px to the right raises it, and main has the value shown',
    at &&
      down === start &&
      dragged === true &&
      shown > start &&
      reached &&
      orientation === 'horizontal',
    JSON.stringify({ start, down, shown, inMain, orientation }),
  )
  // The value back, as a double-click resets a knob: the default.
  if (at) {
    for (const clickCount of [1, 2]) {
      await app.mouse({ type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount })
      await app.mouse({ type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount })
    }
  }
  const reset = await waitFor(
    app,
    `Number(${SLIDER('cutoff')}?.getAttribute('aria-valuenow')) === ${start}`,
  )
  check('a double-click on the slider puts Cutoff back at its default', reset === true, `${start}`)

  // Performance: the macro knobs and the display, no groups.
  const toPerformance = await setEngineView(app, 'performance')
  const performance = await perEngine(app)
  check(
    'Performance draws no parameter groups on any engine: the eight macro knobs, the display under the panel shown at 1280×800, no scroll, and the band draws no second macro row',
    toPerformance &&
      (await savedView(app)) === 'performance' &&
      performance !== null &&
      Object.keys(performance).length === 11 &&
      Object.values(performance).every(
        (e) =>
          e.view === 'performance' &&
          e.scroll === 0 &&
          e.wide === 0 &&
          e.groups === 0 &&
          e.rows === 0 &&
          e.macros === 8 &&
          e.slotShown === 'true' &&
          e.bandMacros === 'none',
      ),
    JSON.stringify({ toPerformance, performance }),
  )

  // Knobs again: the panel and the slot as they were.
  const toKnobs = await setEngineView(app, 'knobs')
  const after = await app.eval(`({
    view: ${ENGINE_VIEW},
    slot: Math.round(document.querySelector('.scope-slot').getBoundingClientRect().height),
    groups: ${PANEL}.querySelectorAll('.group-row .group').length,
    sliders: ${PANEL}.querySelectorAll('.knob.slider').length,
  })`)
  check(
    'Knobs puts the two rows of knobs and the slot back as they were',
    toKnobs &&
      (await savedView(app)) === 'knobs' &&
      after.view === 'knobs' &&
      after.slot === before.slot &&
      after.groups > 0 &&
      after.sliders === 0,
    JSON.stringify({ before, after }),
  )
  return checks
}
