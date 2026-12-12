/**
 * The app smoke's mixer clauses (#96). Every check reads what the page shows
 * and what main holds (its `sc:mix` / `sc:mod` answers, the WS client's
 * events), never the renderer's own state.
 *
 *   driveMixerOff(app, client)   drive phase, SC off:
 *     open        a real click on the rail's Mixer item swaps the engine
 *                 panel for the mixer (eleven strip rows in rail order, the three
 *                 returns, the master row, the macro bank); the rail shows no
 *                 current engine while it is open
 *     fit         the three tabs fit 1280×800 and 1600×1000 without the panel area
 *                 scrolling; the strip list shows seven whole rows at 1280×800 and ten
 *                 at 1600×1000, and scrolls past them (#193)
 *     mute        a real click on FM's M reaches main (`mix get`) and a WS
 *                 client's `mix` event; a second click clears it
 *     fader       ArrowUp on FM's level fader moves its level in main by one
 *                 step, and the key-up ends the hold
 *     slots       a chip opens the inline editor under FM's row with the
 *                 returns, master and bank still in view; a type picked in its
 *                 select puts a chorus in slot 0 (and lets go of focus), Later
 *                 moves it to slot 1 (`moves`), Bypassed bypasses it, Clear
 *                 empties the slot; an EQ (the most knobs, the Mix last, #174)
 *                 keeps the editor's head on one row and the panel unscrolled,
 *                 its Delta waits for SC; Esc closes the editor
 *     mod         the Modulation tab: six source rows; LFO 1's Assign to… adds
 *                 an assignment (main holds one, the row shows it) and its ×
 *                 removes it
 *     learn       a real right-click on macro knob M1 opens the learn menu
 *                 (no focus taken); Learn MIDI arms it in main; Esc disarms
 *     typing      key KeyA still plays (lights C4) with the mixer open
 *     row         back on the engine panel, the effects row shows four chips
 *                 and the sends; a chip holding an EQ opens a popover inside
 *                 the panel without taking focus, Esc closes it; its Mixer
 *                 button opens the mixer again
 *
 *   driveMixerLive(app)   auto-boot, SC up:
 *     meters      with the mixer open, a note held on the rail's engine moves
 *                 that strip's stereo meter and no other's; the frames
 *                 re-render the meters alone, never the mixer, App or the
 *                 Header; released, the meter falls back to silence
 *     delta       a chorus's Delta turns delta listen on in main (#174) and
 *                 lights; Bypassed ends it, and the button lets go
 *
 * Returns one { label, ok, detail } per check, and leaves the mix as it found
 * it (FM's and Subtractive's slot 0 empty, M off, the level back), the mixer closed, the first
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

    // Delta listen (#174), heard on the strip's meter: a closed gate (mix 1) is
    // silence, and its delta is the whole dry sound (wet − dry = −dry). So the
    // meter moving and stopping shows the node got delta 1 and delta 0, not
    // only main's own state. The note is velocity 40 (well under the gate's
    // 0 dB threshold) and sounds first through the gate at mix 0, so a silent
    // meter is the gate's doing. Bypassed ends delta and the dry comes back.
    const mainMix = () => app.eval(`window.usyn.invoke('sc:mix', { action: 'get' })`)
    const covers = () => app.eval(METER_COVER(engine))
    const sounding = `(() => { const c = ${METER_COVER(engine)}; return c.length === 2 && c.some((v) => v < 0.98) ? c : null })()`
    const silent = `(() => { const c = ${METER_COVER(engine)}; return c.length === 2 && c.every((v) => v === 1) ? c : null })()`
    const gateMix = (mix) =>
      app.eval(
        `window.usyn.invoke('sc:mix', { action: 'set', inserts: { ${engine}: [{ slot: 0, type: 'gate', params: { thresholdDb: 0, mix: ${mix} } }] } })`,
      )
    const noteOn = () =>
      app.eval(
        `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 57, velocity: 40, source: '${source}' })`,
      )
    const deltaOn = async (on) =>
      until(async () => {
        const delta = (await mainMix())?.delta
        return on ? delta?.engine === engine && delta.slot === 0 : delta === null
      })
    await gateMix(0)
    await click(app, CHIP(engine, 0))
    const ready = await waitFor(app, `${EDITOR_BUTTON('Delta')}?.disabled === false`)
    await noteOn()
    const dryFirst = await waitFor(app, sounding)
    await gateMix(1)
    const gated = await waitFor(app, silent)
    await click(app, EDITOR_BUTTON('Delta'))
    const listening = await deltaOn(true)
    const lit = await waitFor(
      app,
      `${EDITOR_BUTTON('Delta')}?.getAttribute('aria-pressed') === 'true'`,
    )
    const heardDelta = await waitFor(app, sounding)
    await click(app, EDITOR_BUTTON('Delta'))
    const off = await deltaOn(false)
    const gatedAgain = await waitFor(app, silent)
    await releaseNote()
    await click(app, EDITOR_BUTTON('Delta'))
    const again = await deltaOn(true)
    await click(app, `${EDITOR}?.querySelector('[data-tone="on"]')`)
    const ended = await until(async () => {
      const after = await mainMix()
      return after?.inserts[engine][0]?.bypass === true && after.delta === null
    })
    const letGo = await waitFor(
      app,
      `${EDITOR_BUTTON('Delta')}?.getAttribute('aria-pressed') === 'false'`,
    )
    await noteOn()
    const dryBack = await waitFor(app, sounding)
    await releaseNote()
    check(
      "a closed gate's Delta turns delta listen on in main, lights, and its strip's meter sounds (the node hears delta 1); Delta again silences it (delta 0); Bypassed ends it, the button lets go and the dry sounds",
      ready &&
        dryFirst &&
        gated &&
        listening &&
        lit &&
        heardDelta &&
        off &&
        gatedAgain &&
        again &&
        ended &&
        letGo &&
        dryBack,
      JSON.stringify({
        ready,
        dryFirst,
        gated,
        listening,
        lit,
        heardDelta,
        off,
        gatedAgain,
        again,
        ended,
        letGo,
        dryBack,
        covers: await covers(),
      }),
    )
  } finally {
    await app.eval(
      `window.usyn.invoke('sc:mix', { action: 'set', inserts: { ${engine}: [{ slot: 0, clear: true }] } })`,
    )
    await app.key('Escape', 'press')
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
      "the rail's Mixer item (none in the header) swaps the engine panel for the mixer and is the rail's current item: eleven strips in rail order, three returns, the master row, eight macro knobs, no current engine on the rail",
      opened?.pressed === 'true' &&
        opened.inRail &&
        !opened.inHeader &&
        !opened.panel &&
        opened.strips.join() ===
          'subtractive,fm,wavetable,additive,sampler,granular,physical,vowel,drum,organ,fm4' &&
        opened.returns.join() === 'reverb,delay,drive' &&
        opened.master &&
        opened.bank === 8 &&
        opened.rail === null,
      JSON.stringify(opened),
    )

    // The limiter light and the clip finder (#183): there, off with SC off, and saying the marking is approximate.
    const limiter = await app.eval(`(() => {
      const light = document.querySelector('.mixer-master .limiter-light')
      const marks = [...document.querySelectorAll('.mixer-strip .loudest-mark')]
      return {
        light: light ? { on: light.dataset.on, title: light.title, label: light.getAttribute('aria-label') } : null,
        marks: marks.map((mark) => mark.dataset.on),
        // No row's name is cut short by the light or a mark.
        clipped: [...document.querySelectorAll('.mixer-row .mixer-name')]
          .filter((name) => name.scrollWidth > name.clientWidth + 1)
          .map((name) => name.textContent.trim()),
        border: light ? getComputedStyle(light).borderTopWidth : null,
      }
    })()`)
    check(
      'the Master row has the limiter light, off with SC off (a bordered pill), its title saying the strip marking is approximate; every strip row has its mark, off; no row name is cut short',
      limiter?.light?.on === 'false' &&
        limiter.light.label === 'Limiter idle' &&
        /approximate/.test(limiter.light.title) &&
        limiter.marks.length === 11 &&
        limiter.marks.every((on) => on === 'false') &&
        limiter.clipped.length === 0 &&
        limiter.border === '1px',
      JSON.stringify(limiter),
    )

    // The loudness readout (#184): on the Master row, dashes with SC off, and the row's knobs still all in view.
    const loudness = await app.eval(`(() => {
      const readout = document.querySelector('.mixer-master .loudness')
      const knobs = document.querySelector('.mixer-master .mixer-master-knobs')
      return {
        figures: [...(readout?.querySelectorAll('.loudness-figure') ?? [])].map((el) => el.textContent),
        unit: readout?.querySelector('.loudness-unit')?.textContent ?? null,
        title: readout?.title ?? null,
        knobs: knobs?.querySelectorAll('.knob').length ?? 0,
        knobsCut: knobs ? knobs.scrollWidth - knobs.clientWidth : null,
        // Width and the mono check (#188): the last knob, and a button that needs SC.
        lastKnob: [...(knobs?.querySelectorAll('[data-param]') ?? [])].at(-1)?.dataset.param ?? null,
        mono: (() => {
          const button = knobs?.querySelector('[data-master="mono"]')
          return button ? { pressed: button.getAttribute('aria-pressed'), disabled: button.disabled } : null
        })(),
        note: knobs?.querySelector('[data-master="mono"]')?.hasAttribute('data-note') ?? null,
        // No knob's label or value is cut by its narrow cell.
        cutLabels: [...(knobs?.querySelectorAll('[data-param] *') ?? [])]
          .filter((el) => el.children.length === 0 && el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent),
      }
    })()`)
    check(
      'the Master row shows the loudness readout (M and S as dashes with SC off, in LUFS, its title saying what they are), Width as its twelfth knob and the Mono check, off and disabled with SC off, no note; every knob in view',
      JSON.stringify(loudness?.figures) === JSON.stringify(['M–', 'S–']) &&
        loudness.unit === 'LUFS' &&
        /400 ms/.test(loudness.title) &&
        loudness.knobs === 12 &&
        loudness.lastKnob === 'width' &&
        loudness.mono?.pressed === 'false' &&
        loudness.mono.disabled === true &&
        loudness.note === false &&
        loudness.cutLabels.length === 0 &&
        loudness.knobsCut <= 0,
      JSON.stringify(loudness),
    )

    // The reverb's Duck knob (#187): on its row with Size and Damp, nothing cut.
    const reverbRow = await app.eval(`(() => {
      const row = document.querySelector('.mixer-return[data-return="reverb"]')
      const knobs = row?.querySelector('.mixer-knobs')
      return {
        knobs: [...(knobs?.querySelectorAll('[data-param]') ?? [])].map((knob) => knob.dataset.param),
        cut: knobs ? knobs.scrollWidth - knobs.clientWidth : null,
      }
    })()`)
    check(
      'the reverb row has Size, Damp and Duck knobs, none cut',
      JSON.stringify(reverbRow?.knobs) === JSON.stringify(['size', 'damp', 'duck']) &&
        reverbRow.cut <= 0,
      JSON.stringify(reverbRow),
    )

    // The drive return's row and each strip's third send (#189); no row's content is taller than its row.
    const driveRow = await app.eval(`(() => {
      const row = document.querySelector('.mixer-return[data-return="drive"]')
      const rows = [...document.querySelectorAll('.mixer .mixer-row')]
      return {
        knobs: [...(row?.querySelectorAll('.mixer-knobs [data-param]') ?? [])].map((knob) => knob.dataset.param),
        fader: Boolean(row?.querySelector('input[type="range"]')),
        sends: [...document.querySelectorAll('.mixer-strip[data-engine="fm"] .mixer-knobs [data-param]')].map((knob) => knob.dataset.param),
        // A child that sticks out of its row above or below it.
        tall: rows.filter((r) => {
          const box = r.getBoundingClientRect()
          return [...r.children].some((child) => {
            const inner = child.getBoundingClientRect()
            return inner.height > 0 && (inner.top < box.top - 1 || inner.bottom > box.bottom + 1)
          })
        }).length,
        rowHeights: [...new Set(rows.map((r) => Math.round(r.getBoundingClientRect().height)))],
      }
    })()`)
    check(
      'the drive return has its row (a Drive knob and a level fader) and every strip a third send; nothing sticks out of a row',
      JSON.stringify(driveRow?.knobs) === JSON.stringify(['driveDb']) &&
        driveRow.fader &&
        JSON.stringify(driveRow.sends) ===
          JSON.stringify(['sendReverb', 'sendDelay', 'sendDrive', 'pan']) &&
        driveRow.tall === 0,
      JSON.stringify(driveRow),
    )

    // Freeze and Brake on the delay row (#185, #186): Freeze reaches main with SC off and comes back off; the row holds its buttons.
    const DELAY_ROW = `document.querySelector('.mixer-return[data-return="delay"]')`
    await click(app, `${DELAY_ROW}?.querySelector('[data-delay="freeze"]')`)
    const frozen = await until(async () => (await mix()).returns.delay.freeze === true)
    const freezeLit = await waitFor(
      app,
      `${DELAY_ROW}?.querySelector('[data-delay="freeze"]')?.getAttribute('aria-pressed') === 'true'`,
    )
    await click(app, `${DELAY_ROW}?.querySelector('[data-delay="freeze"]')`)
    const thawed = await until(async () => (await mix()).returns.delay.freeze === false)
    const delayRow = await app.eval(`(() => {
      const row = ${DELAY_ROW}
      const chips = row?.querySelector('.mixer-chips')
      return {
        brake: row?.querySelector('[data-delay="brake"]')?.getAttribute('aria-pressed') ?? null,
        cut: chips ? chips.scrollWidth - chips.clientWidth : null,
        ...${PANEL_FIT},
      }
    })()`)
    check(
      'the delay row has Freeze and Brake: Freeze goes on in main and lights, then off again; Brake is off; the row holds them without a cut and the panel is unscrolled',
      frozen &&
        Boolean(freezeLit) &&
        thawed &&
        delayRow?.brake === 'false' &&
        delayRow.cut <= 0 &&
        delayRow.overflow === 0 &&
        delayRow.overflowX === 0,
      JSON.stringify({ frozen, freezeLit, thawed, delayRow }),
    )

    // Fit: every tab at both sizes. The strip list holds seven rows at 1280×800 and ten at
    // 1600×1000 and scrolls past that (the user's pick on #193); the returns, the master and
    // the bank never move. All eleven show from a window about 1012 px tall.
    const ENGINE_ROWS = 11
    const STRIP_ROW_PX = 43
    const fits = []
    for (const [width, height] of [
      [1280, 800],
      [1600, 1000],
    ]) {
      await app.size(width, height)
      for (const tab of ['mix', 'bus', 'mod']) {
        await click(app, TAB(tab))
        await sleep(100)
        fits.push({ size: `${width}x${height}`, ...(await app.eval(PANEL_FIT)) })
      }
    }
    await app.size(1280, 800)
    await click(app, TAB('mix'))
    check(
      'the three tabs fit 1280×800 and 1600×1000 with the panel unscrolled; the strip list scrolls past seven whole rows at 1280×800 (#193) and past ten at 1600×1000 (the eleventh is 12 px short there)',
      fits.length === 6 &&
        fits.filter((fit) => fit.strips !== null).length === 2 &&
        fits.every(
          (fit) =>
            fit.overflow === 0 &&
            fit.overflowX === 0 &&
            (fit.strips === null ||
              (fit.strips > 0 &&
                fit.strips <= STRIP_ROW_PX * (ENGINE_ROWS - (fit.size === '1280x800' ? 7 : 10)))),
        ),
      JSON.stringify(fits),
    )

    // The Buses tab (#190): a chain of four slots for each return and for the master; an
    // insert picked on the master reaches main as the master's (the mix's, with SC off too),
    // its editor stays inside the panel, and Clear empties it.
    await click(app, TAB('bus'))
    const BUS = (chain) => `document.querySelector('.bus-chain[data-chain="${chain}"]')`
    const busShown = await waitFor(
      app,
      `(() => {
        const chains = [...document.querySelectorAll('.bus-chain')]
        if (chains.length === 0) return null
        return chains.map((chain) => [chain.dataset.chain, chain.querySelectorAll('.slot-chip').length])
      })()`,
    )
    await click(app, `${BUS('master')}?.querySelector('.slot-chip')`)
    await waitFor(app, `Boolean(${BUS('master')}?.querySelector('.insert-editor select'))`)
    await pickWithMouse(app, `${BUS('master')}?.querySelector('.insert-editor select')`, 'eq')
    const masterIn = await until(async () => (await mix()).inserts.master?.[0]?.type === 'eq')
    // Main has it; the window draws it a frame later.
    await waitFor(
      app,
      `${BUS('master')}?.querySelector('.slot-chip')?.textContent.trim() === 'EQ' && ${BUS('master')}?.querySelectorAll('.insert-editor .insert-knobs .param').length > 0`,
    ).catch(() => null)
    const busFit = await app.eval(`(() => ({
      chip: ${BUS('master')}?.querySelector('.slot-chip')?.textContent.trim() ?? null,
      knobs: ${BUS('master')}?.querySelectorAll('.insert-editor .insert-knobs .param').length ?? 0,
      ...${PANEL_FIT},
    }))()`)
    await click(
      app,
      `[...(${BUS('master')}?.querySelectorAll('.insert-editor button') ?? [])].find((b) => b.textContent.trim() === 'Clear')`,
    )
    const masterOut = await until(async () => (await mix()).inserts.master?.[0] === null)
    await click(app, TAB('mix'))
    check(
      'the Buses tab has a chain of four slots for the reverb, the delay, the drive and the master; an EQ picked on the master reaches main, its editor fits the panel, and Clear empties the slot',
      JSON.stringify(busShown) ===
        JSON.stringify([
          ['reverb', 4],
          ['delay', 4],
          ['drive', 4],
          ['master', 4],
        ]) &&
        masterIn &&
        busFit?.chip === 'EQ' &&
        busFit.knobs === 7 &&
        busFit.overflow === 0 &&
        busFit.overflowX === 0 &&
        masterOut,
      JSON.stringify({ busShown, masterIn, busFit, masterOut }),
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
    // The EQ has the most knobs, the Mix last (#174): the head stays one row, nothing scrolls.
    await pickWithMouse(app, `${EDITOR}?.querySelector('select')`, 'eq')
    const eqIn = await until(async () => (await mix()).inserts.fm[0]?.type === 'eq')
    const eqView = await waitFor(
      app,
      `(() => {
        const view = ${EDITOR_VIEW}
        const head = document.querySelector('.insert-editor .insert-head')
        const knobs = [...document.querySelectorAll('.insert-editor .insert-knobs [data-param]')]
        if (!view.editor || knobs.length === 0) return null
        // One row: every child's middle within a few pixels of the first's.
        const middles = [...head.children].map((el) => { const box = el.getBoundingClientRect(); return box.top + box.height / 2 })
        const wrapped = middles.some((middle) => Math.abs(middle - middles[0]) > 8)
        const delta = ${EDITOR_BUTTON('Delta')}
        // The head never wraps (no-wrap flex): too wide, it would stick out past the panel instead.
        const area = document.querySelector('.panel-area').getBoundingClientRect()
        const edges = [document.querySelector('.insert-editor'), ...head.children].map((el) => el.getBoundingClientRect())
        return {
          ...view,
          inside: edges.every((box) => box.left >= area.left - 1 && box.right <= area.right + 1),
          ...${PANEL_FIT},
          headRows: wrapped ? 2 : 1,
          last: knobs.at(-1)?.dataset.param ?? null,
          knobs: knobs.length,
          deltaDisabled: delta ? delta.disabled : null,
        }
      })()`,
    )
    check(
      'an EQ in the slot editor: seven knobs with the Mix last, the head on one row, Delta disabled with SC off, the editor inside the panel, the fixed rows in view and the panel unscrolled',
      eqIn &&
        eqView?.knobs === 7 &&
        eqView.last === 'mix' &&
        eqView.headRows === 1 &&
        eqView.deltaDisabled === true &&
        eqView.inside &&
        eqView.returns &&
        eqView.master &&
        eqView.bank &&
        eqView.overflow === 0 &&
        eqView.overflowX === 0,
      JSON.stringify({ eqIn, eqView }),
    )
    // The resonator (#175): its ratio sets are a select among its knobs; a pick
    // reaches main as a whole index and lets go of focus.
    await pickWithMouse(app, `${EDITOR}?.querySelector('select')`, 'resonator')
    const resonatorIn = await until(async () => (await mix()).inserts.fm[0]?.type === 'resonator')
    const RATIOS = `document.querySelector('.insert-editor .insert-pick select')`
    const ratiosShown = await waitFor(
      app,
      `(() => {
        const select = ${RATIOS}
        if (!select) return null
        return {
          chip: ${CHIP('fm', 0)}?.textContent.trim() ?? null,
          options: [...select.options].map((option) => option.textContent),
          // The pick carries data-param too: count the knobs alone.
          knobs: document.querySelectorAll('.insert-editor .insert-knobs .param').length,
        }
      })()`,
    )
    await pickWithMouse(app, RATIOS, '2')
    const ratiosPicked = await until(async () => (await mix()).inserts.fm[0]?.params.ratios === 2)
    const ratiosAfter = await app.eval(`(() => ({
      focus: document.activeElement?.tagName ?? null,
      ...${PANEL_FIT},
    }))()`)
    check(
      'a resonator in the slot editor: its ratio sets a select (Harmonic to Major), a pick sends Fifths to main and lets go of focus, the panel unscrolled',
      resonatorIn &&
        ratiosShown?.chip === 'Reson' &&
        JSON.stringify(ratiosShown.options) ===
          JSON.stringify(['Harmonic', 'Octaves', 'Fifths', 'Minor', 'Major']) &&
        ratiosShown.knobs === 4 &&
        ratiosPicked &&
        ratiosAfter?.focus !== 'SELECT' &&
        ratiosAfter.overflow === 0 &&
        ratiosAfter.overflowX === 0,
      JSON.stringify({ resonatorIn, ratiosShown, ratiosPicked, ratiosAfter }),
    )
    // The width (#176): four knobs and the Mix, no pick, the panel still unscrolled.
    await pickWithMouse(app, `${EDITOR}?.querySelector('select')`, 'width')
    const widthIn = await until(async () => (await mix()).inserts.fm[0]?.type === 'width')
    const widthShown = await waitFor(
      app,
      `(() => {
        const knobs = [...document.querySelectorAll('.insert-editor .insert-knobs .param')]
        if (${CHIP('fm', 0)}?.textContent.trim() !== 'Width' || knobs.length === 0) return null
        return {
          knobs: knobs.map((knob) => knob.dataset.param),
          picks: document.querySelectorAll('.insert-editor .insert-pick').length,
          ...${PANEL_FIT},
        }
      })()`,
    )
    check(
      'a width in the slot editor: Width, Mono below, Haas, Output and the Mix as knobs, no pick, the panel unscrolled',
      widthIn &&
        JSON.stringify(widthShown?.knobs) ===
          JSON.stringify(['width', 'monoHz', 'haasMs', 'outDb', 'mix']) &&
        widthShown.picks === 0 &&
        widthShown.overflow === 0 &&
        widthShown.overflowX === 0,
      JSON.stringify({ widthIn, widthShown }),
    )
    // The two-band dynamics (#180) has the most knobs of any insert, nine: the editor still fits.
    await pickWithMouse(app, `${EDITOR}?.querySelector('select')`, 'multiband')
    const bandsIn = await until(async () => (await mix()).inserts.fm[0]?.type === 'multiband')
    const bandsShown = await waitFor(
      app,
      `(() => {
        const knobs = [...document.querySelectorAll('.insert-editor .insert-knobs .param')]
        if (${CHIP('fm', 0)}?.textContent.trim() !== '2-band' || knobs.length === 0) return null
        const view = ${EDITOR_VIEW}
        const area = document.querySelector('.panel-area').getBoundingClientRect()
        const box = document.querySelector('.insert-editor').getBoundingClientRect()
        return {
          ...view,
          knobs: knobs.length,
          last: knobs.at(-1)?.dataset.param ?? null,
          inside: box.left >= area.left - 1 && box.right <= area.right + 1,
          ...${PANEL_FIT},
        }
      })()`,
    )
    check(
      'a two-band dynamics in the slot editor: nine knobs with the Mix last, the editor inside the panel, the fixed rows in view and the panel unscrolled',
      bandsIn &&
        bandsShown?.knobs === 9 &&
        bandsShown.last === 'mix' &&
        bandsShown.inside &&
        bandsShown.returns &&
        bandsShown.master &&
        bandsShown.bank &&
        bandsShown.overflow === 0 &&
        bandsShown.overflowX === 0,
      JSON.stringify({ bandsIn, bandsShown }),
    )
    // The pack's other types (#177 to #179): each goes in from the select, its chip and knobs as its spec says.
    for (const [type, chip, knobs] of [
      ['transient', 'Trans', ['attackDb', 'sustainDb', 'detectMs', 'outDb', 'mix']],
      ['lofi', 'Lo-fi', ['crackle', 'hiss', 'hissHz', 'sagDb', 'sagHz', 'mix']],
      [
        'envfilter',
        'Env flt',
        ['cutoffHz', 'resonance', 'sensDb', 'depthOct', 'attackMs', 'releaseMs', 'mix'],
      ],
      ['rotary', 'Rotary', ['speed', 'slowHz', 'fastHz', 'depth', 'mix']],
    ]) {
      await pickWithMouse(app, `${EDITOR}?.querySelector('select')`, type)
      const typeIn = await until(async () => (await mix()).inserts.fm[0]?.type === type)
      const shown = await waitFor(
        app,
        `(() => {
          const knobs = [...document.querySelectorAll('.insert-editor .insert-knobs .param')]
          if (${CHIP('fm', 0)}?.textContent.trim() !== ${JSON.stringify(chip)} || knobs.length === 0) return null
          return { knobs: knobs.map((knob) => knob.dataset.param), ...${PANEL_FIT} }
        })()`,
      )
      check(
        `a ${type} in the slot editor: its chip reads ${chip}, its knobs in spec order with the Mix last, the panel unscrolled`,
        typeIn &&
          JSON.stringify(shown?.knobs) === JSON.stringify(knobs) &&
          shown.overflow === 0 &&
          shown.overflowX === 0,
        JSON.stringify({ typeIn, shown }),
      )
    }
    await click(app, EDITOR_BUTTON('Clear'))
    await until(async () => (await mix()).inserts.fm[0] === null)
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
    // An EQ in the chip's slot: the popover with the most knobs (#174).
    await client.request('mix', {
      action: 'set',
      inserts: { subtractive: [{ slot: 0, type: 'eq' }] },
    })
    await waitFor(
      app,
      `${EFFECTS}?.querySelector('.slot-chip[data-slot="0"]')?.dataset.empty !== 'true'`,
    )
    await click(app, `${EFFECTS}?.querySelector('.slot-chip[data-slot="0"]')`)
    const popover = await waitFor(
      app,
      `(() => {
        const editor = document.querySelector('.engine-panel .insert-editor[data-floating]')
        if (!editor || !editor.querySelector('.insert-knobs')) return null
        const area = document.querySelector('.panel-area').getBoundingClientRect()
        const box = editor.getBoundingClientRect()
        return {
          inside: box.top >= area.top && box.bottom <= area.bottom + 1 && box.left >= area.left - 1 && box.right <= area.right + 1,
          knobs: editor.querySelectorAll('.insert-knobs [data-param]').length,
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
      "the engine panel's effects row shows four chips and the sends; a chip holding an EQ opens a popover inside the panel, all seven knobs, without taking focus, Esc closes it; its Mixer button opens the mixer",
      row?.chips === 4 &&
        /Reverb \d+% · Delay \d+%/.test(row.sends ?? '') &&
        row.rail === 'Subtractive' &&
        popover?.inside &&
        popover.knobs === 7 &&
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
        subtractive: [{ slot: 0, clear: true }],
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
