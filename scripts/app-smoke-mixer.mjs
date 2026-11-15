/**
 * The app smoke's mixer clauses (#96). Every check reads what the page shows
 * and what main holds (its `sc:mix` / `sc:mod` answers, the WS client's
 * events), never the renderer's own state.
 *
 *   driveMixerOff(app, client)   drive phase, SC off:
 *     open        a real click on the rail's Mixer item swaps the engine
 *                 panel for the mixer (seven strip rows in rail order, the two
 *                 returns, the master row, the macro bank); the rail shows no
 *                 current engine while it is open
 *     fit         both tabs fit 1280×800 and 1600×1000 without the panel area
 *                 scrolling, and the strip list doesn't scroll with nothing open
 *     mute        a real click on FM's M reaches main (`mix get`) and a WS
 *                 client's `mix` event; a second click clears it
 *     fader       ArrowUp on FM's level fader moves its level in main by one
 *                 step, and the key-up ends the hold
 *     slots       a chip opens the inline editor under FM's row with the
 *                 returns, master and bank still in view; a type picked in its
 *                 select puts a chorus in slot 0 (and lets go of focus), Later
 *                 moves it to slot 1 (`moves`), Bypassed bypasses it, Clear
 *                 empties the slot, Esc closes the editor
 *     mod         the Modulation tab: six source rows; LFO 1's Assign to… adds
 *                 an assignment (main holds one, the row shows it) and its ×
 *                 removes it
 *     learn       a real right-click on macro knob M1 opens the learn menu
 *                 (no focus taken); Learn MIDI arms it in main; Esc disarms
 *     typing      key KeyA still plays (lights C4) with the mixer open
 *     row         back on the engine panel, the effects row shows four chips
 *                 and the sends; a chip opens a popover without taking focus,
 *                 Esc closes it; its Mixer button opens the mixer again
 *
 *   driveMixerLive(app)   auto-boot, SC up:
 *     meters      with the mixer open, a note held on the rail's engine moves
 *                 that strip's stereo meter and no other's; the frames
 *                 re-render the meters alone, never the mixer, App or the
 *                 Header; released, the meter falls back to silence
 *
 * Returns one { label, ok, detail } per check, and leaves the mix as it found
 * it (FM's slot 0 empty, M off, the level back), the mixer closed, the first
 * engine selected and the window at 1280×800.
 */
import { centerOf, click, pickWithMouse, until, waitFor } from './app-smoke-panel.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const TOGGLE = `document.querySelector('.mixer-toggle')`
const MIXER = `document.querySelector('.mixer')`
const TAB = (tab) => `document.querySelector('.mixer-tabs [data-tab="${tab}"]')`
const STRIP = (engine) => `document.querySelector('.mixer-strip[data-engine="${engine}"]')`
const CHIP = (engine, slot) => `${STRIP(engine)}?.querySelector('.slot-chip[data-slot="${slot}"]')`
const EDITOR = `document.querySelector('.insert-editor')`
const EDITOR_BUTTON = (text) =>
  `[...document.querySelectorAll('.insert-editor .insert-head button')].find((b) => b.textContent.trim() === '${text}')`
const FADER = (engine) => `${STRIP(engine)}?.querySelector('.mixer-fader')`
const MUTE = (engine) => `${STRIP(engine)}?.querySelector('[data-tone="mute"]')`
const MACRO_KNOB = `document.querySelector('.macro-bank [data-param="macro1"] .knob')`
const MENU = `document.querySelector('.knob-menu')`
const C4_STATE = `(document.querySelector('.keyboard-strip .key[data-midi="60"]')?.dataset.state ?? null)`
const EFFECTS = `document.querySelector('.engine-panel .effects-row')`
const FIRST_RAIL = `document.querySelector('.rail-item')`
const CURRENT_RAIL_LABEL = `document.querySelector('.rail-item[aria-current="true"] .rail-label')?.textContent`
const LFO0_ROW = '.mod-row[data-source="lfo:0"]'

const PANEL_FIT = `(() => {
  const area = document.querySelector('.panel-area')
  const strips = document.querySelector('.mixer-strips')
  return {
    tab: document.querySelector('.mixer')?.dataset.tab ?? null,
    overflow: area.scrollHeight - area.clientHeight,
    overflowX: area.scrollWidth - area.clientWidth,
    strips: strips ? strips.scrollHeight - strips.clientHeight : null,
  }
})()`

/** The editor's place against the rows that must stay in view under it. */
const EDITOR_VIEW = `(() => {
  const area = document.querySelector('.panel-area').getBoundingClientRect()
  const editor = document.querySelector('.insert-editor')?.getBoundingClientRect()
  const inView = (el) => {
    const box = el?.getBoundingClientRect()
    return Boolean(box) && box.top >= area.top - 1 && box.bottom <= area.bottom + 1
  }
  return {
    editor: Boolean(editor),
    underFm: editor ? editor.top >= ${STRIP('fm')}.getBoundingClientRect().bottom - 1 : false,
    returns: inView(document.querySelector('.mixer-return[data-return="delay"]')),
    master: inView(document.querySelector('.mixer-master')),
    bank: inView(document.querySelector('.macro-bank')),
  }
})()`

/** Each bar's cover, 1 fully covered (silent) to 0: `scaleX(n)` read without a regex (its escapes don't survive this string). */
const METER_COVER = (engine) =>
  `[...(${STRIP(engine)}?.querySelectorAll('.strip-meter .meter-cover') ?? [])].map((el) => { const t = el.style.transform; return t.startsWith('scaleX(') ? Number(t.slice(7, -1)) : 1 })`

/** Where the page sits sideways: a focus() can scroll an overflow-hidden ancestor and push the rail off-screen. */
const SIDEWAYS = `(() => { const w = document.querySelector('.workspace'); const p = document.querySelector('.panel-area'); return { html: document.documentElement.scrollLeft, body: document.body.scrollLeft, workspace: w ? [w.scrollLeft, w.scrollWidth - w.clientWidth] : null, panel: p ? [p.scrollLeft, p.scrollWidth - p.clientWidth] : null, mixer: (() => { const m = document.querySelector('.mixer'); return m ? [m.scrollLeft, m.scrollWidth - m.clientWidth] : null })() } })()`

export async function driveMixerLive(app) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `auto-boot: mixer: ${label}`, ok: Boolean(ok), detail })
  const source = 'smoke-mixer-meter'
  const renders = () => app.eval('({ ...window.__usynRenders })')
  const releaseNote = () =>
    app.eval(`window.usyn.invoke('sc:engine', { op: 'noteOff', note: 57, source: '${source}' })`)
  const engine = (await app.eval(`window.usyn.invoke('sc:engine', { op: 'list' })`))?.state
    ?.activeEngine
  const other = engine === 'fm' ? 'subtractive' : 'fm'
  try {
    await click(app, TOGGLE)
    await waitFor(app, `${MIXER} !== null`)
    const before = await renders()
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 57, velocity: 100, source: '${source}' })`,
    )
    // Both of the strip's bars uncover (stereo); the other strip's stay covered.
    const moved = await waitFor(
      app,
      `(() => { const covers = ${METER_COVER(engine)}; return covers.length === 2 && covers.every((c) => c < 0.98) ? { held: covers, other: ${METER_COVER(other)} } : null })()`,
    )
    await releaseNote()
    const quiet = await waitFor(
      app,
      `(() => { const covers = ${METER_COVER(engine)}; return covers.every((c) => c === 1) ? covers : null })()`,
    )
    const after = await renders()
    const stillRendered = ['mixer', 'app', 'header'].filter(
      (name) => (after?.[name] ?? 0) !== (before?.[name] ?? 0),
    )
    check(
      "a note held on the rail's engine moves that strip's stereo meter and no other's, the frames re-render neither the mixer, App nor the Header, and the meter falls silent once released",
      moved?.other.length === 2 &&
        moved.other.every((c) => c === 1) &&
        quiet?.length === 2 &&
        stillRendered.length === 0 &&
        (before?.mixer ?? 0) >= 1,
      JSON.stringify({ engine, moved, quiet, before, after, stillRendered }),
    )
  } finally {
    await releaseNote()
    if (await app.eval(`${MIXER} !== null`)) await click(app, TOGGLE)
    await waitFor(app, `${MIXER} === null`)
  }
  return results
}

export async function driveMixerOff(app, client) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: mixer: ${label}`, ok: Boolean(ok), detail })
  const mix = async () => (await client.request('mix', { action: 'get' })).result
  const mod = async () => (await client.request('mod', { action: 'get' })).result
  const rack = async () => (await client.request('engine', { op: 'list' })).result?.state
  let railTarget = null
  const rightClick = async (element) => {
    const at = await centerOf(app, element)
    await app.mouse({ type: 'mouseMoved', ...at })
    await app.mouse({ type: 'mousePressed', ...at, button: 'right', buttons: 2, clickCount: 1 })
    await app.mouse({ type: 'mouseReleased', ...at, button: 'right', buttons: 0, clickCount: 1 })
  }

  await app.size(1280, 800)
  await click(app, FIRST_RAIL)
  const before = await mix()
  const levelBefore = before.strips.fm.levelDb

  try {
    // Open: the rail's Mixer item swaps the panel for the mixer; the rail has no current engine.
    await click(app, TOGGLE)
    const opened = await waitFor(
      app,
      `(() => {
        const mixer = ${MIXER}
        if (!mixer) return null
        return {
          pressed: ${TOGGLE}?.getAttribute('aria-current'),
          inRail: Boolean(${TOGGLE}?.closest('.rail')),
          inHeader: Boolean(document.querySelector('.header .mixer-toggle')),
          panel: Boolean(document.querySelector('.engine-panel')),
          strips: [...mixer.querySelectorAll('.mixer-strip')].map((row) => row.dataset.engine),
          returns: [...mixer.querySelectorAll('.mixer-return')].map((row) => row.dataset.return),
          master: Boolean(mixer.querySelector('.mixer-master')),
          bank: mixer.querySelectorAll('.macro-bank .knob').length,
          rail: document.querySelector('.rail-item[aria-current="true"]')?.textContent ?? null,
        }
      })()`,
    )
    check(
      "the rail's Mixer item (none in the header) swaps the engine panel for the mixer and is the rail's current item: seven strips in rail order, two returns, the master row, eight macro knobs, no current engine on the rail",
      opened?.pressed === 'true' &&
        opened.inRail &&
        !opened.inHeader &&
        !opened.panel &&
        opened.strips.join() === 'subtractive,fm,wavetable,additive,sampler,granular,physical' &&
        opened.returns.join() === 'reverb,delay' &&
        opened.master &&
        opened.bank === 8 &&
        opened.rail === null,
      JSON.stringify(opened),
    )

    // Fit: both tabs at both sizes; the strip list doesn't scroll with nothing open.
    const fits = []
    for (const [width, height] of [
      [1280, 800],
      [1600, 1000],
    ]) {
      await app.size(width, height)
      for (const tab of ['mix', 'mod']) {
        await click(app, TAB(tab))
        await sleep(100)
        fits.push({ size: `${width}x${height}`, ...(await app.eval(PANEL_FIT)) })
      }
    }
    await app.size(1280, 800)
    await click(app, TAB('mix'))
    check(
      'both tabs fit 1280×800 and 1600×1000 without scrolling, the strip list included',
      fits.length === 4 &&
        fits.every((fit) => fit.overflow === 0 && fit.overflowX === 0 && (fit.strips ?? 0) === 0),
      JSON.stringify(fits),
    )

    // Mute: a real click on FM's M reaches main and a WS client; a second clears it.
    const mixEvents = client.eventsOf('mix').length
    await click(app, MUTE('fm'))
    const muted = await until(async () => (await mix()).strips.fm.mute === true)
    const eventSaysMuted = await until(() =>
      client
        .eventsOf('mix')
        .slice(mixEvents)
        .some((frame) => frame.data.mix?.strips.fm.mute === true),
    )
    const shownMuted = await waitFor(
      app,
      `${MUTE('fm')}?.getAttribute('aria-pressed') === 'true' && ${STRIP('fm')}?.dataset.muted === 'true'`,
    )
    await click(app, MUTE('fm'))
    const unmuted = await until(async () => (await mix()).strips.fm.mute === false)
    check(
      "FM's M mutes the strip in main and in a WS client's mix event, shows on the row, and a second click clears it",
      muted && eventSaysMuted && shownMuted && unmuted,
      JSON.stringify({ muted, eventSaysMuted, shownMuted, unmuted }),
    )

    // Fader: ArrowUp on FM's level moves main by one step; the key-up ends the hold.
    await app.eval(`${FADER('fm')}?.focus()`)
    await app.key('ArrowUp', 'press')
    const raised = await until(async () => (await mix()).strips.fm.levelDb > levelBefore)
    const level = (await mix()).strips.fm.levelDb
    const shownLevel = await waitFor(
      app,
      `Number(${FADER('fm')}?.value) === ${level} ? ${FADER('fm')}.getAttribute('aria-valuetext') : null`,
    )
    await app.key('ArrowDown', 'press')
    const restored = await until(async () => (await mix()).strips.fm.levelDb === levelBefore)
    check(
      "ArrowUp on FM's level fader raises its level in main by one step (the fader reads it) and ArrowDown brings it back",
      raised && level - levelBefore === 0.5 && shownLevel && restored,
      JSON.stringify({ levelBefore, level, shownLevel, restored }),
    )
    await app.eval(`${FADER('fm')}?.blur()`)

    // Slots: the chip opens the inline editor with the fixed rows still in view.
    await click(app, CHIP('fm', 0))
    const editorView = await waitFor(
      app,
      `(() => { const view = ${EDITOR_VIEW}; return view.editor ? view : null })()`,
    )
    check(
      "FM's first chip opens the slot editor under its row, with the returns, the master row and the macro bank still in view",
      editorView?.underFm && editorView.returns && editorView.master && editorView.bank,
      JSON.stringify(editorView),
    )

    // A type picked in the select puts a chorus in slot 0 and lets go of focus.
    await pickWithMouse(app, `${EDITOR}?.querySelector('select')`, 'chorus')
    const chorusIn = await until(async () => (await mix()).inserts.fm[0]?.type === 'chorus')
    const afterPick = await waitFor(
      app,
      `(() => {
        const chip = ${CHIP('fm', 0)}
        if (!chip || chip.dataset.empty) return null
        return {
          chip: chip.textContent.trim(),
          knobs: document.querySelectorAll('.insert-editor .knob').length,
          focus: document.activeElement?.tagName ?? null,
        }
      })()`,
    )
    check(
      "a type picked in the editor's select puts a chorus in FM's slot 0 (main, the chip, its knobs) and lets go of focus",
      chorusIn &&
        afterPick?.chip === 'Chorus' &&
        afterPick.knobs > 0 &&
        afterPick.focus !== 'SELECT',
      JSON.stringify({ chorusIn, afterPick }),
    )

    // Later moves it to slot 1; Bypassed bypasses it; Clear empties the slot.
    await click(app, EDITOR_BUTTON('Later ▶'))
    const movedLater = await until(async () => {
      const inserts = (await mix()).inserts.fm
      return inserts[0] === null && inserts[1]?.type === 'chorus'
    })
    const editorFollowed = await waitFor(app, `${EDITOR}?.dataset.slot === '1'`)
    await click(app, EDITOR_BUTTON('◀ Earlier'))
    const movedBack = await until(async () => (await mix()).inserts.fm[0]?.type === 'chorus')
    await click(app, `${EDITOR}?.querySelector('[data-tone="on"]')`)
    const bypassed = await until(async () => (await mix()).inserts.fm[0]?.bypass === true)
    const chipBypassed = await waitFor(app, `${CHIP('fm', 0)}?.dataset.bypass === 'true'`)
    await click(app, EDITOR_BUTTON('Clear'))
    const cleared = await until(async () => (await mix()).inserts.fm[0] === null)
    const chipEmpty = await waitFor(app, `${CHIP('fm', 0)}?.dataset.empty === 'true'`)
    check(
      'Later moves the chorus to slot 1 (the editor follows it), Earlier brings it back, Bypassed bypasses it (the chip shows it), Clear empties the slot',
      movedLater && editorFollowed && movedBack && bypassed && chipBypassed && cleared && chipEmpty,
      JSON.stringify({
        movedLater,
        editorFollowed,
        movedBack,
        bypassed,
        chipBypassed,
        cleared,
        chipEmpty,
      }),
    )
    await app.key('Escape', 'press')
    const editorClosed = await waitFor(app, `${EDITOR} === null`)
    check('Esc closes the slot editor', editorClosed, JSON.stringify({ editorClosed }))

    // Modulation: LFO 1's Assign to… adds an assignment; its × removes it.
    await click(app, TAB('mod'))
    const modRows = await waitFor(
      app,
      `(() => { const rows = [...document.querySelectorAll('.mod-row')].map((row) => row.dataset.source); return rows.length ? rows : null })()`,
    )
    const assignSelect = `document.querySelector('${LFO0_ROW} .mod-add select')`
    const firstTarget = await app.eval(
      `[...(${assignSelect}?.options ?? [])].map((o) => o.value).find((v) => v !== '') ?? null`,
    )
    await pickWithMouse(app, assignSelect, firstTarget)
    const assigned = await until(async () => (await mod()).assignments.length === 1)
    const assignment = (await mod()).assignments[0]
    const shownAssignment = await waitFor(
      app,
      `document.querySelector('${LFO0_ROW} .mod-assign')?.dataset.target ?? null`,
    )
    await click(
      app,
      `document.querySelector('${LFO0_ROW} .mod-assign button[aria-label^="Remove"]')`,
    )
    const unassigned = await until(async () => (await mod()).assignments.length === 0)
    const rowCleared = await waitFor(
      app,
      `document.querySelector('${LFO0_ROW} .mod-assign') === null`,
    )
    check(
      "the Modulation tab shows six source rows; LFO 1's Assign to… adds an assignment in main (the row shows it), its × removes it",
      modRows?.join() === 'lfo:0,lfo:1,lfo:2,lfo:3,follower,macro' &&
        assigned &&
        assignment?.source.kind === 'lfo' &&
        assignment.source.index === 0 &&
        shownAssignment !== null &&
        unassigned &&
        rowCleared,
      JSON.stringify({ modRows, firstTarget, assignment, shownAssignment, unassigned, rowCleared }),
    )

    // Learn: a real right-click on M1 opens the menu without taking focus; Learn arms main; Esc disarms.
    await rightClick(MACRO_KNOB)
    const menu = await waitFor(
      app,
      `(() => {
        const menu = ${MENU}
        if (!menu) return null
        return {
          learn: Boolean(menu.querySelector('[data-action="learn"]')),
          noFocus: !menu.contains(document.activeElement),
        }
      })()`,
    )
    await click(app, `${MENU}?.querySelector('[data-action="learn"]')`)
    const armed = await until(async () => {
      const learning = (await rack())?.midiLearn?.learning
      return learning?.kind === 'macro' && learning.index === 0
    })
    const shownArmed = await waitFor(
      app,
      `document.querySelector('.macro-bank [data-param="macro1"]')?.hasAttribute('data-learning')`,
    )
    await app.key('Escape', 'press')
    const disarmed = await until(async () => (await rack())?.midiLearn?.learning == null)
    check(
      'a right-click on macro knob M1 opens the learn menu without taking focus; Learn MIDI arms it in main (the knob shows it); Esc disarms it',
      menu?.learn && menu.noFocus && armed && shownArmed && disarmed,
      JSON.stringify({ menu, armed, shownArmed, disarmed }),
    )

    // Typing: KeyA still plays with the mixer open.
    await click(app, TAB('mix'))
    await app.key('KeyA', 'down')
    const lit = await waitFor(app, `${C4_STATE} === 'held' ? 'held' : null`)
    await app.key('KeyA', 'up')
    const dark = await waitFor(app, `${C4_STATE} === null ? 'dark' : null`)
    check(
      'key KeyA still plays (lights C4) with the mixer open',
      lit === 'held' && dark === 'dark',
      JSON.stringify({ lit, dark }),
    )

    // The effects row on the engine panel: four chips, the sends, a popover, its Mixer button.
    railTarget = await app.eval(`(() => {
      const item = ${FIRST_RAIL}
      const box = item?.getBoundingClientRect()
      const sideways = ${SIDEWAYS}
      const at = box && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      return { box: box && [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)], at: at ? at.tagName + '.' + at.className : null, inRail: Boolean(at && item.contains(at)), sideways }
    })()`)
    await click(app, FIRST_RAIL)
    const row = await waitFor(
      app,
      `(() => {
        const row = ${EFFECTS}
        if (!row || ${MIXER}) return null
        return {
          chips: row.querySelectorAll('.slot-chip').length,
          sends: row.querySelector('.effects-sends')?.textContent ?? null,
          rail: ${CURRENT_RAIL_LABEL} ?? null,
        }
      })()`,
    )
    await click(app, `${EFFECTS}?.querySelector('.slot-chip[data-slot="0"]')`)
    const popover = await waitFor(
      app,
      `(() => {
        const editor = document.querySelector('.engine-panel .insert-editor[data-floating]')
        if (!editor) return null
        const area = document.querySelector('.panel-area').getBoundingClientRect()
        const box = editor.getBoundingClientRect()
        return {
          inside: box.top >= area.top && box.bottom <= area.bottom + 1 && box.right <= area.right + 1,
          focus: document.activeElement === document.body || document.activeElement === ${EFFECTS}?.querySelector('.slot-chip[data-slot="0"]'),
        }
      })()`,
    )
    await app.key('Escape', 'press')
    const popoverClosed = await waitFor(
      app,
      `document.querySelector('.engine-panel .insert-editor') === null`,
    )
    await click(app, `${EFFECTS}?.querySelector('.effects-mixer')`)
    const reopened = await waitFor(app, `${MIXER} !== null`)
    check(
      "the engine panel's effects row shows four chips and the sends; a chip opens a popover inside the panel without taking focus, Esc closes it; its Mixer button opens the mixer",
      row?.chips === 4 &&
        /Reverb \d+% · Delay \d+%/.test(row.sends ?? '') &&
        row.rail === 'Subtractive' &&
        popover?.inside &&
        popover.focus &&
        popoverClosed &&
        reopened,
      JSON.stringify({ railTarget, row, popover, popoverClosed, reopened }),
    )
  } catch (err) {
    // A step that found nothing to act on is one failed check, never a lost clause.
    check(
      'every step found what it acts on',
      false,
      `${err instanceof Error ? err.message : String(err)}; rail target ${JSON.stringify(railTarget)}; page: ${JSON.stringify(
        await app.eval(`({
          mixer: Boolean(${MIXER}),
          panel: Boolean(document.querySelector('.engine-panel')),
          effectsRow: Boolean(${EFFECTS}),
          rail: ${CURRENT_RAIL_LABEL} ?? null,
          focus: document.activeElement?.tagName ?? null,
          layers: document.querySelectorAll('.knob-menu, .insert-editor, .ps-panel').length,
          renders: window.__usynRenders ?? null,
        })`),
      )}`,
    )
  } finally {
    // Leave the mix as found, the mixer closed, the first engine selected, 1280×800.
    await app.key('Escape', 'press')
    await client.request('mix', {
      action: 'set',
      strips: { fm: { mute: false, levelDb: levelBefore } },
      inserts: {
        fm: [
          { slot: 0, clear: true },
          { slot: 1, clear: true },
        ],
      },
    })
    for (const assignment of (await mod()).assignments) {
      await client.request('mod', { action: 'set', unassign: [assignment.id] })
    }
    await app.size(1280, 800)
    await click(app, FIRST_RAIL)
    await waitFor(app, `${MIXER} === null && Boolean(document.querySelector('.engine-panel'))`)
  }
  return results
}
