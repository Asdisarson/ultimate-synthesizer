/**
 * The app smoke's live-panel clauses (drive phase, SC off — knobs need no SC;
 * #27). Every check reads what the page shows, plus main's own record
 * (`sc:getSnapshot`) or what a WS (MCP-style) client is sent — never the raw
 * renderer bridge events:
 *
 *   acceptance        a real click on FM in the rail, a real 10 px drag on its
 *                     Index knob: the knob moves, main stores the value
 *                     (snapshot) and a WS client is sent it; no renderer errors
 *   held until let go a WS setParams during the drag doesn't move the knob (the
 *                     hand holds it); then each way a drag can end without a
 *                     pointerup the knob sees — window blur, lost capture, a
 *                     move with the button up, the panel swapped by an MCP
 *                     select mid-drag — lets go: the next WS setParams shows
 *   presets / mod     a WS preset load moves the knob and the preset select; a
 *                     WS mod-wheel move shows in the macro row
 *   preset keys       a mouse pick in the preset select loads it and lets go of
 *                     focus, so an "i" next changes nothing; with the select
 *                     focused (tabbed to), I / B / M / Q never reach its
 *                     type-ahead (which would load a preset or Init)
 *   choice            a click on a segment (the physical model) reaches main
 *
 * driveLivePanel(app, client) returns one { label, ok, detail } per check and
 * leaves the subtractive engine active, Init loaded on FM, the mod wheel at 0.
 */
import { getEngine, presetParams } from '@usyn/sc-core/engines'

export const KNOB = (param) =>
  `document.querySelector('.engine-panel [data-param="${param}"] .knob')`
export const RAIL = (label) =>
  `[...document.querySelectorAll('.rail-item')].find((el) => el.querySelector('.rail-label')?.textContent === '${label}')`
const ACTIVE = `document.querySelector('.rail-item[aria-current="true"] .rail-label')?.textContent`
export const TITLE = `document.querySelector('#engine-title')?.textContent`
const TIMEOUT_MS = 10_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll a page expression until it is truthy: its value, or null at the deadline. */
export async function waitFor(app, expression, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await app.eval(expression)
    if (value) return value
    if (Date.now() >= deadline) return null
    await sleep(50)
  }
}

export async function until(predicate, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(50)
  }
}

/** The center of an element, as a page expression's bounding box. */
export async function centerOf(app, element) {
  return app.eval(`(() => {
    const box = ${element}?.getBoundingClientRect()
    return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null
  })()`)
}

export async function click(app, element) {
  const at = await centerOf(app, element)
  if (!at) throw new Error(`nothing to click: ${element}`)
  await app.mouse({ type: 'mouseMoved', ...at })
  await app.mouse({ type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 })
  await app.mouse({ type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 })
}

/**
 * Pick the option of value `value` in a select as the mouse does: a real click on it (which
 * focuses it, as a pick leaves it), then the choice as its popup delivers it —
 * the value set and a `change`. The popup itself is a native menu on macOS,
 * which CDP's input events can't reach (verified: arrows and Enter sent after
 * the click don't change the value), so that one step is synthesized.
 */
export async function pickWithMouse(app, select, value) {
  // A select low in a list that scrolls (Settings at 1280×800) is brought into view first.
  await app.eval(`${select}?.scrollIntoView({ block: 'nearest' })`)
  await click(app, select)
  await app.eval(`(() => {
    const select = ${select}
    select.value = ${JSON.stringify(value)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

const shown = (app, param) => app.eval(`${KNOB(param)}?.getAttribute('aria-valuenow') ?? null`)
const stored = async (app, engine, param) =>
  (await app.eval(`window.usyn.invoke('sc:getSnapshot')`))?.engine.params[engine][param]

export async function driveLivePanel(app, client) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: live panel: ${label}`, ok: Boolean(ok), detail })
  const fm = getEngine('fm')
  const setIndex = (value) => client.request('setParams', { params: { 'fm.index': value } })
  const showsIndex = (value) =>
    waitFor(app, `${KNOB('index')}?.getAttribute('aria-valuenow') === '${value}'`)

  /**
   * Press the Index knob and drag it 10 px up — the drag holds it — and wait
   * until main has the dragged value, so a WS change sent next lands after it.
   * Returns the knob's center and the pointer's id.
   */
  const pressAndDrag = async () => {
    const at = await centerOf(app, KNOB('index'))
    const start = await shown(app, 'index')
    await app.eval(
      `addEventListener('pointerdown', (e) => { window.__panelPointer = e.pointerId }, { capture: true, once: true })`,
    )
    await app.mouse({ type: 'mouseMoved', ...at })
    await app.mouse({ type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 })
    await app.mouse({ type: 'mouseMoved', x: at.x, y: at.y - 10, button: 'left', buttons: 1 })
    const moved = await waitFor(
      app,
      `(() => {
      const now = ${KNOB('index')}?.getAttribute('aria-valuenow')
      return now !== '${start}' && now
    })()`,
    )
    await until(async () => (await stored(app, 'fm', 'index')) === Number(moved))
    return at
  }
  const letGo = (at) =>
    app.mouse({ type: 'mouseReleased', x: at.x, y: at.y - 10, button: 'left', buttons: 0 })

  try {
    // The acceptance: select FM, drag a knob → main has the value, errors empty.
    await click(app, RAIL('FM'))
    const onFm = await waitFor(app, `${ACTIVE} === 'FM' && ${TITLE} === 'FM'`)
    const before = Number(await shown(app, 'index'))
    const at = await pressAndDrag()
    const dragged = Number(await shown(app, 'index'))
    await letGo(at)
    const inMain = await until(async () => (await stored(app, 'fm', 'index')) === dragged)
    const overWs = await until(() =>
      client.eventsOf('engine').some((frame) => frame.data.state.params.fm.index === dragged),
    )
    const settled = Number(await shown(app, 'index'))
    // The knob shows main's value again only once main's `ui` params event (the
    // echo of the drag's send) has reached the window: a fresh MCP value shows.
    await setIndex(2.5)
    const echoed = await showsIndex(2.5)
    const errors = await app.errors()
    check(
      'select FM in the rail, drag its Index knob 10 px: the knob moves, main stores the value and a WS (MCP) client is sent it, the param event echoes back (the next MCP value shows); no renderer errors (#27 acceptance)',
      onFm &&
        dragged > before &&
        inMain &&
        overWs &&
        settled === dragged &&
        echoed &&
        errors?.length === 0,
      `rail FM ${onFm}, index ${before} → ${dragged} (shown after release ${settled}), main ${inMain}, WS ${overWs}, echo settled ${echoed}, errors ${JSON.stringify(errors)}`,
    )

    // While the hand holds it, Claude's change waits; window blur lets go.
    const blurAt = await pressAndDrag()
    const held = Number(await shown(app, 'index'))
    await setIndex(1)
    await sleep(300)
    const whileHeld = Number(await shown(app, 'index'))
    await app.eval(`window.dispatchEvent(new Event('blur'))`)
    const afterBlur = await showsIndex(1)
    await letGo(blurAt)
    check(
      'a WS setParams during a drag leaves the held knob be; a window blur (no pointerup) lets go, and the MCP value shows (#26 review)',
      whileHeld === held && afterBlur,
      `held at ${held}, during the drag ${whileHeld}, after blur ${afterBlur ? 1 : await shown(app, 'index')}`,
    )

    // Lost pointer capture mid-drag.
    const lostAt = await pressAndDrag()
    const hadCapture = await app.eval(`(() => {
      const knob = ${KNOB('index')}
      const had = knob.hasPointerCapture(window.__panelPointer)
      knob.releasePointerCapture(window.__panelPointer)
      return had
    })()`)
    // The browser fires lostpointercapture with the next pointer event.
    await app.mouse({
      type: 'mouseMoved',
      x: lostAt.x,
      y: lostAt.y - 12,
      button: 'left',
      buttons: 1,
    })
    await setIndex(4)
    const afterLost = await showsIndex(4)
    await letGo(lostAt)
    check(
      'a drag that loses pointer capture lets go: the next WS setParams shows',
      hadCapture && afterLost,
      `had capture ${hadCapture}, shown ${await shown(app, 'index')}`,
    )

    // A move with the button already up: the release the knob never saw.
    const upAt = await pressAndDrag()
    await app.mouse({ type: 'mouseMoved', x: upAt.x, y: upAt.y - 20, button: 'none', buttons: 0 })
    await setIndex(5)
    const afterUp = await showsIndex(5)
    await letGo(upAt)
    check(
      'a drag ended by a move with the button up lets go: the next WS setParams shows',
      afterUp,
      `shown ${await shown(app, 'index')}`,
    )

    // The panel swapped mid-drag (an MCP select): the unmounting knob lets go.
    const swapAt = await pressAndDrag()
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    const swapped = await waitFor(app, `${TITLE} === 'Subtractive'`)
    await letGo(swapAt)
    await setIndex(3.5)
    await client.request('engine', { op: 'select', engine: 'fm' })
    const afterSwap = (await waitFor(app, `${TITLE} === 'FM'`)) && (await showsIndex(3.5))
    check(
      'a knob unmounted mid-drag (an MCP select swaps the panel) lets go: back on FM, the MCP value shows',
      swapped && afterSwap,
      `swapped ${swapped}, shown ${await shown(app, 'index')}`,
    )

    // A preset load from the MCP moves the knobs and the select.
    const bell = fm.presets[1]
    const bellIndex = presetParams(fm, bell).index
    await client.request('engine', { op: 'presets', action: 'load', engine: 'fm', name: bell.name })
    const loaded = await waitFor(
      app,
      `document.querySelector('.preset-select select')?.value === ${JSON.stringify(`preset:${bell.name}`)} &&
        ${KNOB('index')}?.getAttribute('aria-valuenow') === '${bellIndex}'`,
    )
    check(
      `a WS preset load (${bell.name}) moves the Index knob to ${bellIndex} and the preset select to it`,
      loaded,
      `select ${await app.eval(`document.querySelector('.preset-select select')?.value`)}, index ${await shown(app, 'index')}`,
    )

    // A pick in the preset select, then keys: they never change the preset.
    // Chromium's select jumps to the option a printable key starts (type-ahead)
    // and fires `change` — "i" would pick Init and wipe the patch (#27 review).
    const pick = fm.presets[2]
    const pickParams = presetParams(fm, pick)
    const SELECT = `document.querySelector('.preset-select select')`
    const fmParams = async () =>
      (await app.eval(`window.usyn.invoke('sc:getSnapshot')`))?.engine.params.fm
    const isPick = async () => {
      const params = await fmParams()
      return (
        (await app.eval(`${SELECT}?.value`)) === `preset:${pick.name}` &&
        fm.params.every((param) => params?.[param.id] === pickParams[param.id])
      )
    }
    await pickWithMouse(app, SELECT, `preset:${pick.name}`)
    const pickLoaded = await until(isPick)
    const letGoFocus = await app.eval(`document.activeElement !== ${SELECT}`)
    await app.key('KeyI', 'press')
    await sleep(300)
    const afterI = await isPick()
    check(
      `a mouse pick of ${pick.name} in the preset select loads it and lets go of focus; an "i" pressed next changes neither the preset nor the params`,
      pickLoaded && letGoFocus && afterI,
      `loaded ${pickLoaded}, focus left ${letGoFocus}, unchanged after i ${afterI}, select ${await app.eval(`${SELECT}?.value`)}`,
    )

    // A keyboard user who tabs to the select keeps it — but printable keys
    // that play no note never reach its type-ahead.
    await app.eval(`${SELECT}.focus()`)
    for (const code of ['KeyI', 'KeyB', 'KeyM', 'KeyQ']) await app.key(code, 'press')
    await sleep(300)
    const stillFocused = await app.eval(`document.activeElement === ${SELECT}`)
    const afterKeys = await isPick()
    await app.eval(`${SELECT}.blur()`)
    check(
      'with the preset select focused (tabbed to), I / B / M / Q never pick a preset: the preset and the params stay',
      stillFocused && afterKeys,
      `focused ${stillFocused}, unchanged ${afterKeys}, select ${await app.eval(`${SELECT}?.value`)}`,
    )

    // The mod wheel, moved by the MCP, shows in the macro row.
    await client.request('engine', { op: 'mod', value: 0.5 })
    const mod = await waitFor(app, `document.querySelector('.macro-value')?.textContent === '50%'`)
    check(
      'a WS mod-wheel move (0.5) shows in the macro row (50%)',
      mod,
      await app.eval(`document.querySelector('.macro-value')?.textContent`),
    )

    // A choice param: a click on a segment reaches main.
    await click(app, RAIL('Physical'))
    await waitFor(app, `${TITLE} === 'Physical'`)
    await click(
      app,
      `[...document.querySelectorAll('[data-param="model"] .segment')].find((el) => el.textContent === 'Tube')`,
    )
    const tube = await until(async () => (await stored(app, 'physical', 'model')) === 2)
    const pressed = await app.eval(
      `document.querySelector('[data-param="model"] [aria-pressed="true"]')?.textContent`,
    )
    check(
      'a click on the physical model’s Tube segment reaches main (model 2) and shows pressed',
      tube && pressed === 'Tube',
      `main ${await stored(app, 'physical', 'model')}, pressed ${pressed}`,
    )
  } finally {
    await client.request('engine', { op: 'mod', value: 0 })
    await client.request('engine', { op: 'setParams', engine: 'physical', params: { model: 0 } })
    await client.request('engine', { op: 'presets', action: 'init', engine: 'fm' })
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    await waitFor(app, `${TITLE} === 'Subtractive'`)
  }
  return results
}
