/**
 * The app smoke's live display slot clauses (#38). Checks read the page —
 * the slot's `data-shown` / `data-live`, and `window.__usynScope`, which its
 * canvas controller fills as it draws (frames, draws, draw cost, the drawn
 * frame's peak and RMS) — plus what a WS (MCP-style) client receives.
 *
 *   driveScopeOff(app)            drive phase, SC off:
 *     1280×800    on every engine the slot is hidden and watches nothing (no
 *                 room: the panel already uses the whole height)
 *     1600×1000   on Subtractive it shows, idle ("SuperCollider is off");
 *                 on Sampler and Granular (sample module) it stays hidden;
 *                 no engine's panel scrolls
 *
 *   driveScopeLive(app, client)   auto-boot, SC up, master at −90 dB:
 *     acceptance  at 1600×1000 a held A4 shows live data — frames drawn, the
 *                 drawn frame's peak at 440 Hz (within a semitone) — and the
 *                 slot goes quiet (RMS 0, no peak) after the release
 *     isolation   while it animates, App, Header, the engine panel and the
 *                 slot itself never re-render; the WS client gets no `scope`
 *                 frames
 *     cost        the canvas's average draw (FFT + paint) stays under 4 ms
 *     hidden      the window hidden (visibilitychange) or back at 1280×800,
 *                 the slot stops watching and main sends no more frames;
 *                 visible again, they flow
 *
 * Each returns one { label, ok, detail } per check, and leaves the window at
 * 1280×800 on Subtractive with no note held.
 */
import { click, RAIL, until, waitFor } from './app-smoke-panel.mjs'

const SLOT = `document.querySelector('.scope-slot')`
const SCOPE = `(window.__usynScope ?? null)`
const A4 = 69
const A4_HZ = 440
const SEMITONE = 2 ** (1 / 12)
/** Frames a 30 Hz stream sends in this long: enough to tell flowing from stopped. */
const SETTLE_MS = 600
/** The slot's own budget per draw (analysis + canvas), averaged. */
const DRAW_BUDGET_MS = 4

const slotState = (app) =>
  app.eval(`(() => {
    const slot = ${SLOT}
    const area = document.querySelector('.panel-area')
    return {
      shown: slot?.dataset.shown ?? null,
      live: slot?.dataset.live ?? null,
      height: Math.round(slot?.getBoundingClientRect().height ?? -1),
      watching: ${SCOPE}?.watching ?? null,
      scroll: area.scrollHeight - area.clientHeight,
      idle: getComputedStyle(slot.querySelector('.scope-idle')).display !== 'none',
    }
  })()`)

/** Click each rail engine in turn and read the slot on it. */
async function perEngine(app) {
  return app.eval(`(async () => {
    const out = {}
    for (const item of document.querySelectorAll('.rail-item')) {
      item.click()
      await new Promise((resolve) => setTimeout(resolve, 120))
      const slot = ${SLOT}
      const area = document.querySelector('.panel-area')
      out[item.innerText.trim().split('\\n')[0]] = {
        shown: slot.dataset.shown,
        watching: ${SCOPE}?.watching ?? null,
        scroll: area.scrollHeight - area.clientHeight,
      }
    }
    document.querySelector('.rail-item')?.click()
    await new Promise((resolve) => setTimeout(resolve, 120))
    return out
  })()`)
}

export async function driveScopeOff(app) {
  const checks = []
  await app.size(1280, 800)
  const small = await perEngine(app)
  checks.push({
    label:
      'drive: at 1280×800 the display slot is hidden and watches nothing on every engine (#38)',
    ok:
      small !== null &&
      Object.keys(small).length === 10 &&
      Object.values(small).every((e) => e.shown === 'false' && e.watching === false),
    detail: JSON.stringify(small),
  })

  await app.size(1600, 1000)
  const big = await perEngine(app)
  const sampleEngines = ['Sampler', 'Granular']
  checks.push({
    label:
      'drive: at 1600×1000 the slot shows on engines without a sample and stays hidden on Sampler and Granular; no panel scrolls (#38)',
    ok:
      big !== null &&
      Object.entries(big).every(([name, e]) =>
        sampleEngines.includes(name)
          ? e.shown === 'false' && e.watching === false
          : e.shown === 'true' && e.watching === true,
      ) &&
      Object.values(big).every((e) => e.scroll === 0),
    detail: JSON.stringify(big),
  })

  const idle = await waitFor(app, `${SLOT}.dataset.live === 'false' && ${SCOPE}?.draws > 0`)
  const state = await slotState(app)
  checks.push({
    label: 'drive: SC off, the shown slot reads idle ("No signal — SuperCollider is off")',
    ok: idle === true && state?.idle === true && state.live === 'false',
    detail: JSON.stringify(state),
  })

  await app.size(1280, 800)
  const errors = await app.errors()
  checks.push({
    label: 'drive: no renderer errors after resizing the display slot in and out',
    ok: errors?.length === 0,
    detail: JSON.stringify(errors),
  })
  return checks
}

export async function driveScopeLive(app, client) {
  const checks = []
  const before = await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'list' }).then((r) => ({ sub: r.state.params.subtractive.sub }))`,
  )
  await app.eval(`(async () => {
    await window.usyn.invoke('sc:setVolume', -90)
    window.__smokeScopeEvents = 0
    window.usyn.onEvent((e) => { if (e.kind === 'scope') window.__smokeScopeEvents += 1 })
  })()`)
  // Subtractive with its sub off: the saw's fundamental is the loudest partial.
  await click(app, RAIL('Subtractive'))
  await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'setParams', engine: 'subtractive', params: { sub: 0 } })`,
  )
  await app.size(1600, 1000)
  const watching = await waitFor(
    app,
    `${SLOT}?.dataset.shown === 'true' && ${SCOPE}?.watching === true && ${SLOT}.dataset.live === 'true'`,
  )

  const renders = await app.eval('({ ...window.__usynRenders })')
  const drawsBefore = (await app.eval(`${SCOPE}?.draws`)) ?? 0
  const wsBefore = client.eventsOf('scope').length
  await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'noteOn', note: ${A4}, velocity: 64, source: 'smoke-scope' })`,
  )
  const sounding = await waitFor(
    app,
    `(() => {
      const s = ${SCOPE}
      return s && s.draws - ${drawsBefore} >= 20 && s.rms > 0 && s.peakHz !== null &&
        s.peakHz > ${A4_HZ / SEMITONE} && s.peakHz < ${A4_HZ * SEMITONE} ? { ...s } : null
    })()`,
  )
  const rendersAfter = await app.eval('({ ...window.__usynRenders })')
  checks.push({
    label:
      'auto-boot: with a held A4 the display slot shows live data — 20+ frames drawn, the drawn peak at 440 Hz within a semitone (#38)',
    ok: watching === true && sounding !== null,
    detail: `watching ${watching}, slot ${JSON.stringify(sounding ?? (await app.eval(SCOPE)))}`,
  })
  checks.push({
    label:
      'auto-boot: while the slot animates, App, Header, the engine panel and the slot itself never re-render (#38)',
    ok:
      sounding !== null &&
      ['app', 'header', 'panel', 'scope'].every(
        (name) => (renders?.[name] ?? 0) >= 1 && rendersAfter?.[name] === renders[name],
      ),
    detail: `renders before ${JSON.stringify(renders)}, after ${JSON.stringify(rendersAfter)}`,
  })
  checks.push({
    label: `auto-boot: a scope draw (FFT + canvas) averages under ${DRAW_BUDGET_MS} ms`,
    ok: sounding !== null && sounding.drawAvgMs < DRAW_BUDGET_MS,
    detail: `avg ${sounding?.drawAvgMs?.toFixed(3)} ms, worst ${sounding?.drawMaxMs?.toFixed(3)} ms over ${sounding?.draws} draws`,
  })

  await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'noteOff', note: ${A4}, source: 'smoke-scope' })`,
  )
  const quiet = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.rms === 0 && s.peakHz === null ? { ...s } : null })()`,
  )
  checks.push({
    label: 'auto-boot: after the release the slot goes quiet — RMS 0, no peak (#38)',
    ok: quiet !== null,
    detail: JSON.stringify(quiet ?? (await app.eval(SCOPE))),
  })

  const wsScope = client.eventsOf('scope').length - wsBefore
  const rendererScope = await app.eval('window.__smokeScopeEvents')
  checks.push({
    label: 'auto-boot: scope frames reach the renderer but never the WS (MCP) client (#38)',
    ok: rendererScope > 0 && wsScope === 0,
    detail: `renderer ${rendererScope}, WS ${wsScope}`,
  })

  // The window hidden (a visibilitychange, as Chromium fires it): no work at all —
  // the slot unwatches and main stops sending; visible again, the frames come back.
  const setVisibility = (state) =>
    app.eval(`(() => {
      if (${JSON.stringify(state)} === 'hidden') {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      } else {
        delete document.visibilityState
      }
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      return document.visibilityState
    })()`)
  const hiddenState = await setVisibility('hidden')
  const hiddenUnwatched = await waitFor(app, `${SCOPE}?.watching === false`)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const hiddenMark = await app.eval('window.__smokeScopeEvents')
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  const hiddenLater = await app.eval('window.__smokeScopeEvents')
  const visibleState = await setVisibility('visible')
  const rewatched = await waitFor(
    app,
    `${SCOPE}?.watching === true && window.__smokeScopeEvents > ${hiddenLater}`,
  )
  checks.push({
    label:
      'auto-boot: the window hidden, the slot unwatches and main sends no scope frames; visible again, they flow (#38)',
    ok:
      hiddenState === 'hidden' &&
      hiddenUnwatched === true &&
      hiddenLater === hiddenMark &&
      visibleState === 'visible' &&
      rewatched === true,
    detail: `hidden ${hiddenState}, unwatched ${hiddenUnwatched}, frames ${hiddenMark} → ${hiddenLater} over ${SETTLE_MS} ms; visible ${visibleState}, flowing again ${rewatched}`,
  })

  // Hidden again: the slot unwatches, and main stops tapping and sending.
  await app.size(1280, 800)
  const unwatched = await waitFor(app, `${SCOPE}?.watching === false`)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const mark = await app.eval('window.__smokeScopeEvents')
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  const later = await app.eval('window.__smokeScopeEvents')
  checks.push({
    label: 'auto-boot: at 1280×800 the slot unwatches and main sends no more scope frames (#38)',
    ok: unwatched === true && later === mark,
    detail: `unwatched ${unwatched}, frames ${mark} → ${later} over ${SETTLE_MS} ms`,
  })

  const errors = await app.errors()
  checks.push({
    label: 'auto-boot: no renderer errors while the display slot ran',
    ok: errors?.length === 0,
    detail: JSON.stringify(errors),
  })

  await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'setParams', engine: 'subtractive', params: { sub: ${Number(before?.sub ?? 0.3)} } })`,
  )
  await until(async () => (await app.eval(`${SCOPE}?.watching`)) === false)
  return checks
}
