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
 *   Scope view   the rail's Scope item, at 1280×800, in both phases:
 *     off        the view replaces the panel with two sized screens, idle, no
 *                scroll; the rail still fits; the item goes back to the panel
 *     live       a held A4 draws on both screens (peak at 440 Hz) under the
 *                draw budget, the waveform locked to the note (two cycles of
 *                440 Hz); the source list on Subtractive shows the raw engine
 *                (far above the output at −90 dB), on FM silence, and back on
 *                Output the faded mix; Freeze stops the watch, main's frames and the
 *                draws, and holds the picture past the release; unfrozen it
 *                runs again; an engine picked on the rail brings its panel
 *                back and the watch ends
 *
 *   Mini scope   the header's small waveform, at 1280×800:
 *     off        it sits in the header, sized, shown and watching, and the
 *                header still fits; it steps aside while the Scope view is up
 *                and a real click on it opens that view
 *     live       it keeps main's frames flowing where the slot has no room,
 *                and shares the watch with the slot and the view: the frames
 *                stop only when nothing shows the scope (the view frozen)
 *
 * Each returns one { label, ok, detail } per check, and leaves the window at
 * 1280×800 on Subtractive with no note held.
 */
import { click, RAIL, until, waitFor } from './app-smoke-panel.mjs'

const SLOT = `document.querySelector('.scope-slot')`
const MINI = `document.querySelector('.mini-scope')`
const MINI_SCOPE = `(window.__usynMiniScope ?? null)`
const VIEW = `document.querySelector('.scope-view')`
const SCOPE_ITEM = `document.querySelector('.scope-toggle')`
const FREEZE = `document.querySelector('.scope-freeze')`
const SOURCE = `document.querySelector('.scope-source select')`
/** The raw engine's level is the voice's own: orders above the output at −90 dB (about 1e-6). */
const RAW_RMS = 0.005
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

const viewState = (app) =>
  app.eval(`(() => {
    const view = ${VIEW}
    const area = document.querySelector('.panel-area')
    const rail = document.querySelector('.rail')
    const screens = [...(view?.querySelectorAll('.scope-screen canvas') ?? [])].map((canvas) => {
      const box = canvas.getBoundingClientRect()
      return [Math.round(box.width), Math.round(box.height)]
    })
    return {
      up: view !== null,
      panel: document.querySelector('.engine-panel') !== null,
      current: ${SCOPE_ITEM}?.getAttribute('aria-current') ?? null,
      shown: view?.dataset.shown ?? null,
      live: view?.dataset.live ?? null,
      screens,
      scope: ${SCOPE} ? { ...${SCOPE} } : null,
      scroll: area.scrollHeight - area.clientHeight,
      railOverflow: rail.scrollHeight - rail.clientHeight,
      freeze: ${FREEZE}?.getAttribute('aria-pressed') ?? null,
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
      Object.keys(small).length === 11 &&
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
  // The header's mini scope: there at the smallest window, and the header still fits.
  const miniState = () =>
    app.eval(`(() => {
      const mini = ${MINI}
      const header = document.querySelector('.header')
      const box = mini?.getBoundingClientRect()
      return {
        there: mini !== null,
        shown: mini?.dataset.shown ?? null,
        size: box ? [Math.round(box.width), Math.round(box.height)] : null,
        watching: ${MINI_SCOPE}?.watching ?? null,
        headerOverflow: header.scrollWidth - header.clientWidth,
        view: ${VIEW} !== null,
      }
    })()`)
  await waitFor(app, `${MINI}?.dataset.shown === 'true'`)
  const miniOff = await miniState()
  checks.push({
    label:
      'drive: at 1280×800 the header carries the mini scope — sized, shown and watching — and the header still fits',
    ok:
      miniOff?.there === true &&
      miniOff.shown === 'true' &&
      miniOff.size[0] >= 72 &&
      miniOff.size[1] >= 20 &&
      miniOff.watching === true &&
      miniOff.headerOverflow <= 0,
    detail: JSON.stringify(miniOff),
  })
  await click(app, MINI)
  await waitFor(app, `${VIEW} !== null`)
  const miniAside = await miniState()
  checks.push({
    label:
      'drive: a real click on the mini scope opens the Scope view, and it steps aside while that view is up',
    ok: miniAside?.view === true && miniAside.there === false,
    detail: JSON.stringify(miniAside),
  })
  await click(app, SCOPE_ITEM)
  await waitFor(app, `${VIEW} === null && ${MINI} !== null`)

  // #208: the rail as icons only. The workspace alone narrows; the strips keep their column.
  const railState = () =>
    app.eval(`(async () => {
      const rail = document.querySelector('.rail').getBoundingClientRect()
      const area = document.querySelector('.panel-area')
      const strip = document.querySelector('.kb-start').getBoundingClientRect()
      const label = document.querySelector('.rail-item .rail-label')
      return {
        rail: Math.round(rail.width),
        scroll: area.scrollHeight - area.clientHeight,
        stripColumn: Math.round(strip.width),
        label: getComputedStyle(label).display,
        items: document.querySelectorAll('.rail-item').length,
        saved: (await window.usyn.invoke('sc:getSettings')).ui.railNarrow,
      }
    })()`)
  const railWide = await railState()
  await click(app, `document.querySelector('.rail-narrow')`)
  await waitFor(app, `document.querySelector('.workspace').dataset.rail === 'narrow'`)
  await new Promise((resolve) => setTimeout(resolve, 150))
  const railNarrow = await railState()
  await click(app, `document.querySelector('.rail-narrow')`)
  await waitFor(app, `document.querySelector('.workspace').dataset.rail === undefined`)
  await new Promise((resolve) => setTimeout(resolve, 150))
  const railBack = await railState()
  checks.push({
    label:
      "drive: the rail's toggle folds it to icons (56 px, names hidden, eleven engines still there), the panel still fits, the strips keep their column, and the choice is saved; a second press brings the names back (#208)",
    ok:
      railWide?.rail >= 180 &&
      railWide.saved === false &&
      railNarrow?.rail === 56 &&
      railNarrow.label === 'none' &&
      railNarrow.items === 11 &&
      railNarrow.scroll === 0 &&
      railNarrow.stripColumn === railWide.stripColumn &&
      railNarrow.saved === true &&
      railBack?.rail === railWide.rail &&
      railBack.saved === false,
    detail: JSON.stringify({ railWide, railNarrow, railBack }),
  })

  // #224: compact density draws the panel smaller, which gives the display its room at 1280×800.
  const setDensity = (density) =>
    app.eval(`(async () => {
      document.querySelector('[aria-label="Settings"]').click()
      await new Promise((resolve) => setTimeout(resolve, 250))
      document.querySelector('.segment[data-density="${density}"]').click()
      await new Promise((resolve) => setTimeout(resolve, 400))
      document.querySelector('[aria-label="Settings"]').click()
      await new Promise((resolve) => setTimeout(resolve, 200))
      return document.querySelector('.app').dataset.density ?? 'comfortable'
    })()`)
  const slotHeight = () =>
    app.eval(`Math.round(document.querySelector('.scope-slot').getBoundingClientRect().height)`)
  const slotBefore = await slotHeight()
  const nowCompact = await setDensity('compact')
  const compact = await perEngine(app)
  const slotCompact = await slotHeight()
  const nowComfortable = await setDensity('comfortable')
  const slotAfter = await slotHeight()
  checks.push({
    label:
      'drive: compact density (Settings) draws the panel lower at 1280×800, giving the slot under it at least 60 px more, with no panel scrolling on any engine; comfortable puts the size back (#224)',
    ok:
      nowCompact === 'compact' &&
      slotCompact >= slotBefore + 60 &&
      compact !== null &&
      Object.keys(compact).length === 11 &&
      Object.values(compact).every((e) => e.scroll === 0) &&
      nowComfortable === 'comfortable' &&
      slotAfter === slotBefore,
    detail: `slot ${slotBefore} → ${slotCompact} → ${slotAfter} px, ${JSON.stringify(compact)}`,
  })

  // The Scope view: the whole panel area at the smallest window, idle while SC is off.
  await click(app, SCOPE_ITEM)
  const viewIdle = await waitFor(
    app,
    `${VIEW}?.dataset.shown === 'true' && ${VIEW}.dataset.live === 'false' && ${SCOPE}?.draws > 0`,
  )
  const up = await viewState(app)
  checks.push({
    label:
      "drive: at 1280×800 the rail's Scope item swaps the panel for the Scope view — two sized screens, idle, nothing scrolls and the rail still fits",
    ok:
      viewIdle === true &&
      up?.up === true &&
      up.panel === false &&
      up.current === 'true' &&
      up.scope?.screens === 2 &&
      up.screens.length === 2 &&
      up.screens.every(([w, h]) => w > 600 && h > 150) &&
      up.scroll === 0 &&
      up.railOverflow <= 0,
    detail: JSON.stringify(up),
  })
  await click(app, SCOPE_ITEM)
  const back = await viewState(app)
  checks.push({
    label:
      'drive: the Scope item pressed again brings the engine panel back, and nothing is watched',
    ok:
      back?.up === false &&
      back.panel === true &&
      back.current === null &&
      back.scope?.watching === false,
    detail: JSON.stringify(back),
  })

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

  // Hidden again: the slot unwatches. The header's mini scope still watches, so the
  // frames keep coming for it — one watch in main, shared.
  await app.size(1280, 800)
  const unwatched = await waitFor(app, `${SCOPE}?.watching === false`)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const mark = await app.eval('window.__smokeScopeEvents')
  const miniDraws = await app.eval(`${MINI_SCOPE}?.draws ?? 0`)
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  const later = await app.eval('window.__smokeScopeEvents')
  const mini = await app.eval(`${MINI_SCOPE} ? { ...${MINI_SCOPE} } : null`)
  // SC up, the header is at its fullest (Ready, Quit SC, the SR and CPU readouts): the
  // mini scope gives way, and the header's last button is still inside the window.
  const headerFit = await app.eval(`(() => {
    const end = document.querySelector('.header-end').getBoundingClientRect()
    const box = ${MINI}.getBoundingClientRect()
    return { right: Math.round(end.right), window: window.innerWidth, mini: Math.round(box.width) }
  })()`)
  checks.push({
    label:
      'auto-boot: at 1280×800 the slot unwatches (#38) and the mini scope keeps the frames flowing, drawing them under the draw budget, in a header that still fits',
    ok:
      unwatched === true &&
      later > mark &&
      mini?.watching === true &&
      mini.draws > miniDraws &&
      mini.drawAvgMs < DRAW_BUDGET_MS &&
      headerFit.right <= headerFit.window &&
      // With the sample rate out of a narrow header (#209) the mini scope has its width.
      headerFit.mini >= 120,
    detail: `slot unwatched ${unwatched}, frames ${mark} → ${later} over ${SETTLE_MS} ms, mini ${JSON.stringify(mini)}, header ${JSON.stringify(headerFit)}`,
  })

  checks.push(...(await driveScopeViewLive(app)))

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

/** The Scope view with SC up, at 1280×800 on Subtractive (sub off, master at −90 dB). */
async function driveScopeViewLive(app) {
  const checks = []
  const frames = () => app.eval('window.__smokeScopeEvents')
  const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  await click(app, SCOPE_ITEM)
  const watching = await waitFor(
    app,
    `${VIEW}?.dataset.shown === 'true' && ${SCOPE}?.watching === true && ${VIEW}.dataset.live === 'true'`,
  )
  await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'noteOn', note: ${A4}, velocity: 64, source: 'smoke-scope' })`,
  )
  const sounding = await waitFor(
    app,
    `(() => {
      const s = ${SCOPE}
      return s && s.screens === 2 && s.draws >= 20 && s.rms > 0 && s.peakHz !== null &&
        s.peakHz > ${A4_HZ / SEMITONE} && s.peakHz < ${A4_HZ * SEMITONE} ? { ...s } : null
    })()`,
  )
  const up = await viewState(app)
  checks.push({
    label:
      'auto-boot: at 1280×800 the Scope view draws a held A4 on both screens — the peak at 440 Hz, nothing scrolls',
    ok: watching === true && sounding !== null && up?.screens.length === 2 && up.scroll === 0,
    detail: `watching ${watching}, view ${JSON.stringify(up)}`,
  })
  checks.push({
    label: `auto-boot: a Scope view draw (one FFT, two screens) averages under ${DRAW_BUDGET_MS} ms`,
    ok: sounding !== null && sounding.drawAvgMs < DRAW_BUDGET_MS,
    detail: `avg ${sounding?.drawAvgMs?.toFixed(3)} ms, worst ${sounding?.drawMaxMs?.toFixed(3)} ms over ${sounding?.draws} draws`,
  })

  // The source list: an engine is read before its inserts, strip and master.
  const pick = (value) =>
    app.eval(`(() => {
      const select = ${SOURCE}
      select.focus()
      select.value = ${JSON.stringify(value)}
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return { value: select.value, focused: document.activeElement === select, options: select.options.length }
    })()`)
  const outputRms = sounding?.rms ?? null
  const picked = await pick('subtractive')
  const raw = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.rms > ${RAW_RMS} && s.peakHz > ${A4_HZ / SEMITONE} && s.peakHz < ${A4_HZ * SEMITONE} && s.lockHz !== null ? { ...s } : null })()`,
  )
  // On the raw engine: the output at −90 dB is under the scope's silence floor, where nothing locks.
  checks.push({
    label:
      "auto-boot: the Scope view's waveform locks to the held A4 on the raw engine — two cycles of 440 Hz within a semitone — and claims no pitch for the output under the silence floor",
    ok:
      raw !== null &&
      raw.lockHz > A4_HZ / SEMITONE &&
      raw.lockHz < A4_HZ * SEMITONE &&
      sounding?.lockHz === null,
    detail: `raw lockHz ${raw?.lockHz}, output lockHz ${sounding?.lockHz}`,
  })
  await pick('fm')
  const other = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.rms === 0 && s.peakHz === null ? { ...s } : null })()`,
  )
  await pick('output')
  const mixed = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.rms > 0 && s.rms < ${RAW_RMS} / 100 && s.peakHz !== null ? { ...s } : null })()`,
  )
  checks.push({
    label:
      "auto-boot: the Scope view's source list — Subtractive shows the raw engine at its own level, FM silence, Output the faded mix again; a pick lets go of focus",
    ok:
      picked?.options === 12 &&
      picked.value === 'subtractive' &&
      picked.focused === false &&
      raw !== null &&
      other !== null &&
      mixed !== null,
    detail: `picked ${JSON.stringify(picked)}, output rms ${outputRms}, raw ${raw?.rms}, fm ${other?.rms}, output again ${mixed?.rms}`,
  })

  // #211: the tuner in the waveform's label needs a lock, so it is read on the raw engine;
  // Save picture writes one PNG under the instance's own pictures folder.
  await pick('subtractive')
  await waitFor(app, `${SCOPE}?.lockHz !== null && ${SCOPE}.rms > ${RAW_RMS}`)
  await click(app, `document.querySelector('.scope-save')`)
  const savedName = await waitFor(
    app,
    `(() => { const text = document.querySelector('.scope-saved')?.textContent ?? ''; return /scope-\\d{8}-\\d{6}(-\\d+)?\\.png/.exec(text)?.[0] ?? null })()`,
  )
  await pick('output')
  await waitFor(app, `${SCOPE}?.rms > 0 && ${SCOPE}.rms < ${RAW_RMS} / 100`)
  checks.push({
    label:
      'auto-boot: Save picture writes the two screens as one PNG, named by main, with a way to show it (#211)',
    ok:
      typeof savedName === 'string' &&
      (await app.eval(`document.querySelector('.scope-reveal') !== null`)) === true,
    detail: `saved ${savedName}`,
  })

  // #212: the upper screen as the stereo picture (main's tap reads the two sides), the lower
  // as the spectrum over time; both keep drawing, and the picks go back.
  const PICK = (mode) => `document.querySelector('.scope-pick-option[data-mode="${mode}"]')`
  await click(app, PICK('stereo'))
  const stereoDraws = (await app.eval(`${SCOPE}?.draws`)) ?? 0
  const stereo = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.mode === 'stereo' && s.draws - ${stereoDraws} >= 5 && s.rms > 0 ? { ...s } : null })()`,
  )
  await click(app, PICK('spectrogram'))
  const overTimeDraws = (await app.eval(`${SCOPE}?.draws`)) ?? 0
  const overTime = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.draws - ${overTimeDraws} >= 5 && ${PICK('spectrogram')}.dataset.selected === 'true' ? s.draws : null })()`,
  )
  await click(app, PICK('scope'))
  await click(app, PICK('spectrum'))
  const monoAgain = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.mode === 'scope' && s.rms > 0 && s.peakHz > ${A4_HZ / SEMITONE} && s.peakHz < ${A4_HZ * SEMITONE} })()`,
  )
  checks.push({
    label:
      "auto-boot: the Scope view's upper screen draws the stereo picture and its lower the spectrum over time, each from live frames; picked back, the waveform and spectrum show the A4 again (#212)",
    ok:
      stereo !== null &&
      overTime !== null &&
      monoAgain === true &&
      (await app.errors())?.length === 0,
    detail: `stereo ${JSON.stringify(stereo)}, over time draws ${overTime}, back ${monoAgain}`,
  })

  // Freeze: the watch ends, main sends nothing, and the picture stays past the release.
  await click(app, FREEZE)
  const frozen = await waitFor(app, `${SCOPE}?.frozen === true && ${SCOPE}.watching === false`)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const mark = await frames()
  const heldBefore = await app.eval(`({ ...${SCOPE} })`)
  await app.eval(
    `window.usyn.invoke('sc:engine', { op: 'noteOff', note: ${A4}, source: 'smoke-scope' })`,
  )
  await settle()
  const later = await frames()
  const held = await viewState(app)
  checks.push({
    label:
      "auto-boot: Freeze stops the watch and main's frames, and holds the picture past the release — still the A4, still live",
    ok:
      frozen === true &&
      later === mark &&
      held?.freeze === 'true' &&
      held.live === 'true' &&
      held.scope?.frames === heldBefore?.frames &&
      held.scope?.peakHz === heldBefore?.peakHz &&
      held.scope?.rms > 0,
    detail: `frozen ${frozen}, frames ${mark} → ${later} over ${SETTLE_MS} ms, view ${JSON.stringify(held)}`,
  })

  await click(app, FREEZE)
  const running = await waitFor(
    app,
    `(() => { const s = ${SCOPE}; return s && s.frozen === false && s.watching === true && s.rms === 0 && s.peakHz === null })()`,
  )
  checks.push({
    label: 'auto-boot: unfrozen, the Scope view runs again and shows the silence after the release',
    ok: running === true,
    detail: JSON.stringify(await app.eval(SCOPE)),
  })

  // An engine picked on the rail: its panel is back, the slot has no room at this
  // size, and the mini scope is in the header again, watching.
  await click(app, RAIL('Subtractive'))
  const unwatched = await waitFor(
    app,
    `${VIEW} === null && ${SCOPE}?.watching === false && ${MINI} !== null && ${MINI_SCOPE}?.watching === true`,
  )
  await new Promise((resolve) => setTimeout(resolve, 200))
  const afterMark = await frames()
  await settle()
  const afterLater = await frames()
  const back = await viewState(app)
  checks.push({
    label:
      'auto-boot: an engine picked on the rail brings its panel back from the Scope view, and the mini scope watches again',
    ok:
      unwatched === true && back?.panel === true && back.current === null && afterLater > afterMark,
    detail: `back ${unwatched}, frames ${afterMark} → ${afterLater}, view ${JSON.stringify(back)}`,
  })
  return checks
}
