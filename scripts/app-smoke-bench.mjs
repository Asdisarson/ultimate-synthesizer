/**
 * The app smoke's Bench view clauses (#236), SC off. Checks read the page and
 * main's patch (`sc:bench` `get`); what the mouse does is real clicks.
 *
 *   driveBenchOff(app)   drive phase, at 1280×800:
 *     view      the rail's Bench item swaps the panel for the view: the empty
 *               chain's hint, one amount per engine, nothing scrolls and the
 *               rail still fits
 *     chain     a processor picked in "Add a processor" joins the chain, takes
 *               the focus and shows its knobs; a second one too; a click on
 *               the first chip brings its knobs back; Bypass reaches main
 *     mirror    a change made elsewhere (a `sc:bench` set, as the MCP's) shows
 *               on the knob
 *     connect   a modulator is added, Connect is pressed, and a click on a
 *               knob connects it: main's patch has the connection, the knob
 *               its tag and the modulator its row; Escape ends a waiting
 *               Connect with nothing connected
 *     snapshot  Store then slot 1 fills it in main; the slot can be recalled
 *     files     a patch saved by name shows as the patch's name and in the
 *               list; New empties the chain; the pick opens it again
 *     back      an engine picked on the rail brings its panel back
 *
 * Returns one { label, ok, detail } per check and leaves the window at
 * 1280×800 on Subtractive with the Bench empty.
 */
import { click, pickWithMouse, RAIL, waitFor } from './app-smoke-panel.mjs'

const ITEM = `document.querySelector('.bench-toggle')`
const VIEW = `document.querySelector('.bench')`
const CHIPS = `[...document.querySelectorAll('.bench-chip')].map((chip) => chip.textContent)`
const FOCUS = `(document.querySelector('.bench-chip[aria-current="true"]')?.textContent ?? null)`
const KNOBS = `[...document.querySelectorAll('.bench-module .bench-knob')].map((knob) => knob.dataset.param)`
const BENCH_KNOB = (param) =>
  `document.querySelector('.bench-module .bench-knob[data-param="${param}"]')`

const patch = async (app) => (await app.eval(`window.usyn.invoke('sc:bench', { op: 'get' })`)).patch
const send = (app, command) =>
  app.eval(`window.usyn.invoke('sc:bench', ${JSON.stringify(command)})`)

export async function driveBenchOff(app) {
  const checks = []
  await app.size(1280, 800)
  await send(app, { op: 'load', patch: {} })
  await click(app, ITEM)
  const up = await waitFor(app, `${VIEW} !== null`)
  const empty = await app.eval(`(() => {
    const area = document.querySelector('.panel-area')
    const rail = document.querySelector('.rail')
    return {
      current: ${ITEM}.getAttribute('aria-current'),
      hint: document.querySelector('.bench-empty')?.textContent ?? null,
      inputs: document.querySelectorAll('.bench-input').length,
      scroll: area.scrollHeight - area.clientHeight,
      wide: area.scrollWidth - area.clientWidth,
      rail: rail.scrollHeight - rail.clientHeight,
    }
  })()`)
  checks.push({
    label:
      'drive: the rail’s Bench item opens the Bench view at 1280×800: the empty chain’s hint, an amount for each of the 11 engines, nothing scrolls and the rail still fits (#236)',
    ok:
      up === true &&
      empty.current === 'true' &&
      /chain is empty/.test(empty.hint ?? '') &&
      empty.inputs === 11 &&
      empty.scroll === 0 &&
      empty.wide === 0 &&
      empty.rail === 0,
    detail: JSON.stringify(empty),
  })

  await pickWithMouse(app, `document.querySelector('.bench-add-processor select')`, 'gen')
  await waitFor(app, `${FOCUS} === 'Generator'`)
  const genKnobs = await app.eval(KNOBS)
  await pickWithMouse(app, `document.querySelector('.bench-add-processor select')`, 'comb')
  await waitFor(app, `${FOCUS} === 'Comb'`)
  const combKnobs = await app.eval(KNOBS)
  await click(app, `document.querySelector('.bench-chip[data-type="gen"]')`)
  const backOnGen = await waitFor(app, `${FOCUS} === 'Generator'`)
  await click(app, `document.querySelector('.bench-bypass')`)
  await waitFor(
    app,
    `document.querySelector('.bench-chip[data-type="gen"]')?.dataset.bypassed === 'true'`,
  )
  const chained = await patch(app)
  const fit = await app.eval(`(() => {
    const area = document.querySelector('.panel-area')
    return area.scrollHeight - area.clientHeight
  })()`)
  checks.push({
    label:
      'drive: a processor picked in the Bench’s list joins the chain, takes the focus and shows its knobs; a chip’s click brings its own back; Bypass reaches main; still no scroll',
    ok:
      JSON.stringify(await app.eval(CHIPS)) === JSON.stringify(['Generator', 'Comb']) &&
      genKnobs.length === 7 &&
      combKnobs.includes('decay') &&
      backOnGen === true &&
      chained.processors.map((p) => p.type).join() === 'gen,comb' &&
      chained.processors[0].bypass === true &&
      fit === 0,
    detail: `chips ${JSON.stringify(await app.eval(CHIPS))}, gen ${genKnobs}, comb ${combKnobs}, back on the first ${backOnGen}, types ${chained.processors.map((p) => p.type).join()}, bypass ${chained.processors[0]?.bypass}, scroll ${fit}`,
  })

  const comb = chained.processors[1].id
  await click(app, `document.querySelector('.bench-chip[data-type="comb"]')`)
  await send(app, { op: 'set', id: comb, params: { decay: 9 } })
  const mirrored = await waitFor(
    app,
    `${BENCH_KNOB('decay')}?.querySelector('.knob')?.getAttribute('aria-valuenow') === '9'`,
  )
  checks.push({
    label: 'drive: a Bench change made elsewhere (sc:bench set, as the MCP’s) shows on the knob',
    ok: mirrored === true,
    detail: String(
      await app.eval(
        `${BENCH_KNOB('decay')}?.querySelector('.knob')?.getAttribute('aria-valuenow')`,
      ),
    ),
  })

  await pickWithMouse(app, `document.querySelector('.bench-add-modulator select')`, 'agitate')
  await waitFor(app, `document.querySelector('.bench-modulator') !== null`)
  // Escape ends a waiting Connect.
  await click(app, `document.querySelector('.bench-connect')`)
  const waiting = await waitFor(app, `document.querySelectorAll('.bench-target').length > 0`)
  await app.key('Escape')
  const let_go = await waitFor(app, `document.querySelectorAll('.bench-target').length === 0`)
  const none = (await patch(app)).connections.length
  await click(app, `document.querySelector('.bench-connect')`)
  await waitFor(app, `${BENCH_KNOB('decay')}?.querySelector('.bench-target') !== null`)
  await click(app, `${BENCH_KNOB('decay')}.querySelector('.bench-target')`)
  await waitFor(app, `document.querySelector('.bench-connection') !== null`)
  const connected = await patch(app)
  const shown = await app.eval(`({
    tag: ${BENCH_KNOB('decay')}?.querySelector('.bench-moved')?.textContent ?? null,
    row: document.querySelector('.bench-connection-to')?.textContent ?? null,
    targets: document.querySelectorAll('.bench-target').length,
  })`)
  checks.push({
    label:
      'drive: Connect on a modulator, then a click on a knob, connects them (main’s patch, the knob’s tag, the modulator’s row); Escape ends a waiting Connect with nothing connected',
    ok:
      waiting === true &&
      let_go === true &&
      none === 0 &&
      connected.connections.length === 1 &&
      connected.connections[0].to.module === comb &&
      connected.connections[0].to.param === 'decay' &&
      shown.tag === '1' &&
      shown.row === 'Comb · Decay' &&
      shown.targets === 0,
    detail: `${JSON.stringify(connected.connections)} ${JSON.stringify(shown)}`,
  })

  await click(app, `document.querySelector('.bench-store')`)
  await click(app, `document.querySelector('.bench-slot[data-slot="0"]')`)
  const filled = await waitFor(
    app,
    `document.querySelector('.bench-slot[data-slot="0"]')?.dataset.filled === 'true'`,
  )
  const stored = (await patch(app)).processors[1].snapshots[0]
  checks.push({
    label:
      'drive: Store, then slot 1, keeps the knobs as a snapshot in main; the slot can be recalled',
    ok:
      filled === true &&
      stored?.decay === 9 &&
      (await app.eval(`document.querySelector('.bench-slot[data-slot="0"]').disabled`)) === false,
    detail: JSON.stringify(stored),
  })

  await send(app, { op: 'save', name: 'Smoke bench' })
  const named = await waitFor(
    app,
    `document.querySelector('.bench-name')?.textContent === 'Smoke bench'`,
  )
  await click(app, `document.querySelector('.bench-new')`)
  const emptied = await waitFor(app, `document.querySelector('.bench-empty') !== null`)
  // The view reads the saved names when it comes up: close it and open it again.
  await click(app, ITEM)
  await click(app, ITEM)
  const listed = await waitFor(
    app,
    `[...document.querySelectorAll('.bench-open option')].some((o) => o.value === 'Smoke bench')`,
  )
  await pickWithMouse(app, `document.querySelector('.bench-open select')`, 'Smoke bench')
  const reopened = await waitFor(app, `${CHIPS}.join() === 'Generator,Comb'`)
  checks.push({
    label:
      'drive: a Bench patch saved by name shows as the patch’s name; New empties the chain; picking it in the list opens it again',
    ok: named === true && emptied === true && listed === true && reopened === true,
    detail: `named ${named}, emptied ${emptied}, listed ${listed}, chips ${JSON.stringify(await app.eval(CHIPS))}`,
  })

  // The player (#242): its eight knobs and its Record line fit; with SC off it records nothing.
  await send(app, { op: 'load', patch: {} })
  await pickWithMouse(app, `document.querySelector('.bench-add-processor select')`, 'play')
  await waitFor(app, `${FOCUS} === 'Player'`)
  const player = await app.eval(`(() => {
    const area = document.querySelector('.panel-area')
    return {
      knobs: ${KNOBS},
      record: document.querySelector('.bench-record')?.disabled ?? null,
      once: document.querySelector('.bench-once')?.disabled ?? null,
      sources: document.querySelectorAll('.bench-record-source option').length,
      scroll: area.scrollHeight - area.clientHeight,
      wide: area.scrollWidth - area.clientWidth,
    }
  })()`)
  checks.push({
    label:
      'drive: the Player shows its eight knobs and its Record line (the Bench or one of 11 engines), off while SC is off; nothing scrolls (#242)',
    ok:
      player.knobs.length === 8 &&
      player.knobs.includes('heads') &&
      player.record === true &&
      player.once === true &&
      player.sources === 12 &&
      player.scroll === 0 &&
      player.wide === 0,
    detail: JSON.stringify(player),
  })

  await click(app, RAIL('Subtractive'))
  const back = await waitFor(
    app,
    `${VIEW} === null && document.querySelector('.engine-panel') !== null`,
  )
  checks.push({
    label: 'drive: an engine picked on the rail brings its panel back from the Bench view',
    ok: back === true,
    detail: String(back),
  })
  await send(app, { op: 'deletePatch', name: 'Smoke bench' })
  await send(app, { op: 'load', patch: {} })
  return checks
}
