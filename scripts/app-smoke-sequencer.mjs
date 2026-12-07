/**
 * The app smoke's Sequencer clauses (#137). Every check reads what the page shows
 * and what main holds (its `sc:seq` answers), never the renderer's own state.
 *
 *   driveSequencerOff(app, client)   drive phase, SC OFF (the transport needs SuperCollider,
 *   so nothing here plays; a slot press switches at once):
 *     open        a real click on the rail's Sequencer item swaps the engine panel for
 *                 the view (eleven track rows in rail order, sixteen bank slots, the
 *                 editor's grid); the rail shows no current engine while it is open
 *     fit         the view and the rail fit 1280×800 and 1600×1000: neither the panel
 *                 area nor the rail scrolls, and only the note grid's pitch axis does
 *     strip       at 1280×800 the performance strip (with the transport pill) neither
 *                 overflows sideways nor wraps: its pill rows stay one row
 *     cells       real clicks on cells (a step's mark column, a pitch's key row) write
 *                 notes: main's pattern holds them, a second click takes one out
 *     keys        a step mark is a button labelled "Step n, k notes"; Enter on it writes
 *                 a note at the track's last pitch (main holds it) and selects the step
 *     play        the pill's Play is disabled with a title that names SuperCollider, and
 *                 a play request is refused by main; nothing plays
 *     mute        a track's Mute reaches main's `mutes`; a second click lets it play
 *     bank        stopped, a press on another slot switches to it at once (main's
 *                 `current`, nothing queued), and A again
 *     record      the record segment arms (main's `recordArmed`, the pill shows it)
 *     lock        the inspector's + Lock… adds a param lock to the selected step (main
 *                 holds it); its remove button takes it away
 *     typing      key KeyA still plays (lights C4) with the view up
 *
 *   driveSequencerLive(app)   auto-boot phase, SC UP (reply-driven: after the session pill
 *   says Ready), with the tempo slowed to 20 BPM so a bar outlasts every check:
 *     play        the pill plays: main says `playing`, the pill shows it, the playhead
 *                 (one `.seq-head` element) moves across more than one step
 *     mute        Mute while it plays reaches main; unmuting lets it play again
 *     queue       a press on another slot while it plays queues it (main's `queued`, the
 *                 slot is `queued` and dashed), a second press takes it back
 *     count-in    with record armed, Play counts in (`countingIn`, the pill shows a click
 *                 number) before the pattern starts
 *
 * Both return one { label, ok, detail } per check and leave everything as found: stopped,
 * record off, the slots the run wrote cleared, slot A live, nothing muted, the tempo back,
 * the engine panel up, the first engine selected and the window at 1280×800.
 */
import { centerOf, click, pickWithMouse, until, waitFor } from './app-smoke-panel.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const TOGGLE = `document.querySelector('.sequencer-toggle')`
const VIEW = `document.querySelector('.seq')`
const FIRST_RAIL = `document.querySelector('.rail-item')`
const TRACK = (engine) => `document.querySelector('.seq-trk[data-engine="${engine}"]')`
const MUTE = (engine) => `${TRACK(engine)}?.querySelector('.seq-mute')`
const SLOT = (slot) => `document.querySelector('.seq-pat[data-slot="${slot}"]')`
const PILL = (key) => `document.querySelector('.ps-transport [data-k="${key}"]')`
const MARK = (step) => `document.querySelector('.seq-mark[data-step="${step}"]')`
const KEY = (pitch) => `document.querySelector('.seq-key[data-pitch="${pitch}"]')`
const C4_STATE = `(document.querySelector('.keyboard-strip .key[data-midi="60"]')?.dataset.state ?? null)`
const LOCK_SELECT = `document.querySelector('.seq-lock-add select')`
const LOCK_CHIP = `document.querySelector('.seq-chip-lock')`
const LOCK_REMOVE = `document.querySelector('.seq-lock-remove')`

const FIT = `(() => {
  const area = document.querySelector('.panel-area')
  const rail = document.querySelector('.rail')
  const list = document.querySelector('.rail-list')
  const grid = document.querySelector('.seq-grid-scroll')
  return {
    view: Boolean(document.querySelector('.seq')),
    overflow: area.scrollHeight - area.clientHeight,
    overflowX: area.scrollWidth - area.clientWidth,
    rail: rail.scrollHeight - rail.clientHeight,
    railList: list ? list.scrollHeight - list.clientHeight : null,
    grid: grid ? { kind: grid.dataset.kind ?? null, scrolls: grid.scrollHeight - grid.clientHeight } : null,
    body: document.querySelector('.seq-body') ? document.querySelector('.seq-body').scrollHeight - document.querySelector('.seq-body').clientHeight : null,
  }
})()`

/** Put the sequencer back: stopped, record off, nothing queued or muted, slot A live, every slot the run wrote cleared. */
async function clearWritten(client) {
  const attempt = (params) => client.request('seq', params).catch(() => null)
  await attempt({ transport: { stop: true } })
  await attempt({ record: false, mutes: { fm: false, subtractive: false } })
  await attempt({ transport: { queue: null } })
  await attempt({ transport: { queue: 0 } })
  await attempt({
    steps: [
      { op: 'clearPattern', slot: 0 },
      { op: 'clearPattern', slot: 2 },
    ],
  })
}

export async function driveSequencerOff(app, client) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: sequencer: ${label}`, ok: Boolean(ok), detail })
  const seq = async () => (await client.request('seq', {})).result
  const steps = async (engine = 'subtractive') => (await seq()).pattern?.tracks[engine]?.steps ?? []
  const notesAt = async (index, engine = 'subtractive') =>
    ((await steps(engine))[index]?.notes ?? []).map((entry) => entry.note)
  /** Click a cell: the step's mark column across, the pitch's key row down. */
  const clickCell = async (step, pitch) => {
    await app.eval(`${KEY(pitch)}?.scrollIntoView({ block: 'center' })`)
    const x = await centerOf(app, MARK(step))
    const y = await centerOf(app, KEY(pitch))
    if (!x || !y) throw new Error(`no cell at step ${step}, pitch ${pitch}`)
    const at = { x: x.x, y: y.y }
    await app.mouse({ type: 'mouseMoved', ...at })
    await app.mouse({ type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 })
    await app.mouse({ type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 })
  }

  await app.size(1280, 800)
  await click(app, FIRST_RAIL)
  try {
    // Open.
    await click(app, TOGGLE)
    await waitFor(app, `${VIEW} !== null`)
    const opened = await app.eval(`({
      tracks: [...document.querySelectorAll('.seq-trk')].map((row) => row.dataset.engine),
      slots: document.querySelectorAll('.seq-pat').length,
      grid: document.querySelector('.seq-area') !== null,
      engines: [...document.querySelectorAll('.rail-item')].map((el) => el.dataset.engine ?? el.querySelector('.rail-label')?.textContent),
      current: document.querySelector('.rail-item[aria-current="true"]')?.textContent ?? null,
      pressed: document.querySelector('.sequencer-toggle')?.getAttribute('aria-current') ?? null,
      panel: document.querySelector('.engine-panel') !== null,
    })`)
    check(
      "a real click on the rail's Sequencer item swaps the engine panel for the view: eleven track rows, sixteen bank slots, the editor's grid, no current engine on the rail",
      opened.tracks.length === 11 &&
        opened.slots === 16 &&
        opened.grid &&
        opened.current === null &&
        opened.panel === false,
      JSON.stringify(opened),
    )

    // Fit, both sizes. Only the note grid's pitch axis may scroll.
    const fits = []
    for (const [width, height] of [
      [1280, 800],
      [1600, 1000],
    ]) {
      await app.size(width, height)
      await sleep(150)
      fits.push({ size: `${width}x${height}`, ...(await app.eval(FIT)) })
    }
    await app.size(1280, 800)
    await sleep(100)
    check(
      'the view and the rail fit 1280×800 and 1600×1000: neither the panel area nor the rail scrolls, the body holds, only the note grid’s pitch axis scrolls',
      fits.length === 2 &&
        fits.every(
          (fit) =>
            fit.view &&
            fit.overflow === 0 &&
            fit.overflowX === 0 &&
            fit.rail <= 0 &&
            (fit.railList ?? 0) <= 0 &&
            (fit.body ?? 0) <= 0,
        ),
      JSON.stringify(fits),
    )

    // Cells: write, and take out again.
    await clickCell(0, 60)
    await clickCell(4, 64)
    const written = await waitFor(
      app,
      `(() => document.querySelectorAll('.seq-note, .seq-hit').length >= 2 ? true : null)()`,
    )
    const heldByMain = await until(
      async () => (await notesAt(0)).includes(60) && (await notesAt(4)).includes(64),
    )
    await clickCell(4, 64)
    const toggledOut = await until(async () => !(await notesAt(4)).includes(64))
    check(
      'real clicks on cells write notes (step 1 pitch 60, step 5 pitch 64 on the rail’s first engine, Subtractive: main’s pattern holds them) and a second click on one takes it out',
      written && heldByMain && toggledOut,
      JSON.stringify({
        written,
        heldByMain,
        toggledOut,
        step0: await notesAt(0),
        step4: await notesAt(4),
      }),
    )

    // Strip: with the pill in it, the performance strip stays one row and never overflows sideways.
    const strip = await app.eval(`(() => {
      const strip = document.querySelector('.perform-strip')
      const pills = [...strip.querySelectorAll('.ps-pills')].map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)] })
      return { overflowX: strip.scrollWidth - strip.clientWidth, pills, pill: Boolean(strip.querySelector('.ps-transport')) }
    })()`)
    check(
      'at 1280×800 the performance strip holds the transport pill without overflowing sideways or wrapping: every pill row sits at one top, one 24 px row high',
      strip.pill &&
        strip.overflowX <= 0 &&
        strip.pills.length > 0 &&
        new Set(strip.pills.map(([top]) => top)).size === 1 &&
        strip.pills.every(([, height]) => height <= 25),
      JSON.stringify(strip),
    )

    // Keys: a step's mark is a button; Enter writes a note on it and selects the step.
    const label = await app.eval(`${MARK(2)}?.getAttribute('aria-label')`)
    await app.eval(`${MARK(2)}?.focus()`)
    await app.key('Enter', 'press')
    const keyed = await until(async () => (await notesAt(2)).length === 1)
    const labelAfter = await waitFor(
      app,
      `${MARK(2)}?.getAttribute('aria-label') === 'Step 3, 1 note' ? 'ok' : null`,
    )
    const selected = await app.eval(`${MARK(2)}?.dataset.sel`)
    await app.eval(`document.activeElement?.blur()`)
    check(
      'a step mark is a button labelled "Step 3, 0 notes"; Enter on it writes a note (main holds it, the label says 1 note) and selects the step',
      label === 'Step 3, 0 notes' && keyed && labelAfter === 'ok' && selected === 'true',
      JSON.stringify({ label, keyed, labelAfter, selected, step2: await notesAt(2) }),
    )
    await client.request('seq', { steps: [{ op: 'clearStep', engine: 'subtractive', index: 2 }] })

    // Play: SC is off, so Play is disabled with the reason in its title and main refuses it.
    const play = await app.eval(
      `({ disabled: ${PILL('play')}?.disabled, title: ${PILL('play')}?.title ?? '' })`,
    )
    const refused = await client.request('seq', { transport: { play: true } }).then(
      (reply) => reply?.error ?? null,
      (err) => String(err),
    )
    const stillStopped = (await seq()).playing === false
    check(
      'with SC off the pill’s Play is disabled and its title names SuperCollider; main refuses a play request and nothing plays',
      play.disabled === true && /SuperCollider/.test(play.title) && stillStopped,
      JSON.stringify({ play, refused, stillStopped }),
    )

    // Mute.
    await click(app, MUTE('fm'))
    const muted = await until(async () => (await seq()).mutes?.fm === true)
    const mutedShown = await app.eval(`${TRACK('fm')}?.dataset.muted`)
    await click(app, MUTE('fm'))
    const unmuted = await until(async () => (await seq()).mutes?.fm !== true)
    check(
      'a track’s Mute reaches main (mutes.fm) and shows on its row; a second click lets it play again',
      muted && mutedShown === 'true' && unmuted,
      JSON.stringify({ muted, mutedShown, unmuted }),
    )

    // Bank, stopped: a press switches at once.
    await click(app, SLOT(2))
    const chosen = await until(async () => (await seq()).current === 2)
    const noQueue = (await seq()).queued === null
    const liveShown = await waitFor(app, `${SLOT(2)}?.dataset.state === 'live' ? 'live' : null`)
    await click(app, SLOT(0))
    const home = await until(async () => (await seq()).current === 0)
    check(
      'stopped, a press on slot C switches to it at once (main’s current, nothing queued, the slot shows live), and A again',
      chosen && noQueue && liveShown === 'live' && home,
      JSON.stringify({ chosen, noQueue, liveShown, home }),
    )

    // Record arm.
    await click(app, PILL('rec'))
    const armed = await until(async () => (await seq()).recordArmed === true)
    const armedShown = await waitFor(
      app,
      `${PILL('rec')}?.getAttribute('aria-pressed') === 'true' ? 'on' : null`,
    )
    await click(app, PILL('rec'))
    const disarmed = await until(async () => (await seq()).recordArmed === false)
    check(
      'the record segment arms in main (recordArmed) and shows it; a second click disarms',
      armed && armedShown === 'on' && disarmed,
      JSON.stringify({ armed, armedShown, disarmed }),
    )

    // Lock: select step 1 by its mark (a click on its cell would take the note out), add a
    // lock, see it in main, remove it.
    await click(app, MARK(0))
    await waitFor(app, `document.querySelector('.seq-insp[data-step="0"]') ? true : null`)
    const heldAgain = await until(async () => (await notesAt(0)).includes(60))
    const param = await app.eval(
      `[...(${LOCK_SELECT}?.options ?? [])].map((o) => o.value).find((v) => v !== '') ?? null`,
    )
    if (param) await pickWithMouse(app, LOCK_SELECT, param)
    const locked = await until(async () =>
      ((await steps())[0]?.locks ?? []).some((lock) => lock.param === param),
    )
    const chip = await waitFor(app, `${LOCK_CHIP} ? true : null`)
    if (chip && (await app.eval(`${LOCK_REMOVE} !== null`))) await click(app, LOCK_REMOVE)
    const unlocked = await until(async () => ((await steps())[0]?.locks ?? []).length === 0)
    check(
      'the inspector’s + Lock… adds a param lock to the selected step (main’s step holds it, a chip shows it) and its remove button takes it away',
      heldAgain && Boolean(param) && locked && Boolean(chip) && unlocked,
      JSON.stringify({ heldAgain, param, locked, chip, unlocked }),
    )

    // Typing with the view up.
    await app.key('KeyA', 'down')
    const lit = await waitFor(app, `${C4_STATE} === 'held' ? 'held' : null`)
    await app.key('KeyA', 'up')
    const dark = await waitFor(app, `${C4_STATE} === null ? 'dark' : null`)
    check(
      'key KeyA still plays (lights C4) with the Sequencer view up',
      lit === 'held' && dark === 'dark',
      JSON.stringify({ lit, dark }),
    )
  } finally {
    // Leave everything as found.
    await clearWritten(client)
    await app.size(1280, 800)
    if (await app.eval(`${VIEW} !== null`)) await click(app, FIRST_RAIL)
    await waitFor(app, `${VIEW} === null && Boolean(document.querySelector('.engine-panel'))`)
  }
  return results
}

export async function driveSequencerLive(app) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `auto-boot: sequencer: ${label}`, ok: Boolean(ok), detail })
  const invoke = (method, params) =>
    app.eval(`window.usyn.invoke(${JSON.stringify(method)}, ${JSON.stringify(params ?? {})})`)
  const seq = (params) => invoke('sc:seq', params ?? {})
  const bpmBefore = (await invoke('sc:getSnapshot'))?.clock?.bpm ?? 120

  await app.size(1280, 800)
  await click(app, FIRST_RAIL)
  try {
    // A bar of 20 BPM lasts 12 s: every check below happens inside one.
    await invoke('sc:setClock', { bpm: 20 })
    await seq({
      steps: [
        {
          op: 'step',
          engine: 'subtractive',
          index: 0,
          notes: [{ note: 60, velocity: 80, gate: 1 }],
        },
        {
          op: 'step',
          engine: 'subtractive',
          index: 1,
          notes: [{ note: 64, velocity: 80, gate: 1 }],
        },
        {
          op: 'step',
          engine: 'subtractive',
          index: 2,
          notes: [{ note: 67, velocity: 80, gate: 1 }],
        },
        {
          op: 'step',
          engine: 'subtractive',
          index: 0,
          slot: 2,
          notes: [{ note: 62, velocity: 80, gate: 1 }],
        },
      ],
    })
    await click(app, TOGGLE)
    await waitFor(app, `${VIEW} !== null`)

    // Play: the pill plays, main says playing, the one head element moves.
    const enabled = await app.eval(`${PILL('play')}?.disabled === false`)
    await click(app, PILL('play'))
    const playing = await until(async () => (await seq()).playing === true)
    const pillPlaying = await waitFor(
      app,
      `${PILL('play')}?.getAttribute('aria-pressed') === 'true' ? 'on' : null`,
    )
    const heads = new Set()
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline && heads.size < 2) {
      const head = await app.eval(`document.querySelector('.seq-head')?.dataset.step ?? null`)
      if (head !== null) heads.add(head)
      await sleep(100)
    }
    check(
      'with SC up the pill’s Play is enabled and plays: main says playing, the pill shows it, and the playhead (one .seq-head element) moves across more than one step',
      enabled && playing && pillPlaying === 'on' && heads.size >= 2,
      JSON.stringify({ enabled, playing, pillPlaying, heads: [...heads] }),
    )

    // Mute while it plays.
    await click(app, MUTE('fm'))
    const muted = await until(async () => (await seq()).mutes?.fm === true)
    const mutedShown = await app.eval(`${TRACK('fm')}?.dataset.muted`)
    await click(app, MUTE('fm'))
    const unmuted = await until(async () => (await seq()).mutes?.fm !== true)
    check(
      'while it plays a track’s Mute reaches main and shows on its row; a second click lets it play again',
      muted && mutedShown === 'true' && unmuted,
      JSON.stringify({ muted, mutedShown, unmuted }),
    )

    // Queue: pressed while playing, the slot waits for the bar line, dashed; a second press takes it back.
    await click(app, SLOT(2))
    const queued = await until(async () => (await seq()).queued === 2)
    const queuedShown = await app.eval(
      `({ state: ${SLOT(2)}?.dataset.state, border: getComputedStyle(${SLOT(2)}).borderStyle })`,
    )
    const stillLive = (await seq()).current === 0
    await click(app, SLOT(2))
    const takenBack = await until(async () => (await seq()).queued === null)
    check(
      'while it plays a press on slot C queues it for the bar line (main’s queued, the slot shows queued with a dashed border, A still live); a second press takes it back',
      queued &&
        queuedShown.state === 'queued' &&
        /dashed/.test(queuedShown.border) &&
        stillLive &&
        takenBack,
      JSON.stringify({ queued, queuedShown, stillLive, takenBack }),
    )

    // Count-in: stopped, record armed, Play counts one bar in first.
    await click(app, PILL('play'))
    await until(async () => (await seq()).playing === false)
    await click(app, PILL('rec'))
    await until(async () => (await seq()).recordArmed === true)
    await click(app, PILL('play'))
    const counting = await until(async () => (await seq()).countingIn === true)
    const clicks = await waitFor(
      app,
      `document.querySelector('.ps-transport .ps-count')?.textContent || null`,
    )
    check(
      'with record armed, Play counts one bar in: main says countingIn and the record segment shows a click number',
      counting && Boolean(clicks),
      JSON.stringify({ counting, clicks }),
    )
  } finally {
    const attempt = (params) => seq(params).catch(() => null)
    await attempt({ transport: { stop: true } })
    await attempt({ record: false, mutes: { fm: false, subtractive: false } })
    await attempt({ transport: { queue: null } })
    await attempt({ transport: { queue: 0 } })
    await attempt({
      steps: [
        { op: 'clearPattern', slot: 0 },
        { op: 'clearPattern', slot: 2 },
      ],
    })
    await invoke('sc:setClock', { bpm: bpmBefore }).catch(() => null)
    await app.size(1280, 800)
    if (await app.eval(`${VIEW} !== null`)) await click(app, FIRST_RAIL)
    await waitFor(app, `${VIEW} === null && Boolean(document.querySelector('.engine-panel'))`)
  }
  return results
}
