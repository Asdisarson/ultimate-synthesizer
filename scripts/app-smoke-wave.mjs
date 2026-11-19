/**
 * The sample overview's markers under a real mouse (#114), SC off.
 *
 * On the Sampler, Start and End:
 *   a press at 30% of the overview   takes Start (the nearer): 0.3 in main, the
 *                                    marker under the pointer; dragged to 45% it
 *                                    is 0.45; after the button is up a further
 *                                    move changes nothing
 *   a press at 85%                   takes End: 0.85; dragged left past Start it
 *                                    stops just after it (0.46)
 *   Loop on                          the stretch between the two is tinted
 *   a double-click on the overview   opens it over the whole window with Start,
 *                                    End, Loop and the sample named, and leaves
 *                                    both markers where they were; a press there
 *                                    still moves one; Escape puts it back
 *
 * On the Sampler as a kit (#132), its slices:
 *   Cut in 8                         eight slices in main, a line for each on the
 *                                    overview flagged from C1, and no Start or End
 *   a press at 30%                   takes the nearest slice point (25%): it
 *                                    follows the pointer, and main has it once the
 *                                    button is up; dragged past the next point it
 *                                    stops short of it; Start and End stay put
 *   Clear                            no slices in main, Start and End back; the
 *                                    overview is where and as wide as it was
 *                                    throughout, kit or not
 *
 * On Granular, Position: a press at 50% is 0.5, dragged to 80% it is 0.8, and
 * the same double-click.
 *
 * Focus stays where it was throughout. Values are read from main
 * (`sc:getSnapshot`), positions from the page.
 */

const SETTLE = 'await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'
/** How far a marker may sit from the pointer: the param's step, in px. */
const FOLLOW_PX = 2

const selectEngine = (app, label) =>
  app.eval(`(async () => {
    const rail = [...document.querySelectorAll('.rail-item')]
    rail.find((el) => el.querySelector('.rail-label')?.textContent === '${label}')?.click()
    for (let i = 0; i < 40 && !document.querySelector('.sample-plot'); i++) { ${SETTLE} }
    ${SETTLE}
  })()`)

const read = (app, engine) =>
  app.eval(`(async () => {
    ${SETTLE}
    const snapshot = await window.usyn.invoke('sc:getSnapshot')
    const wave = document.querySelector('.sample-wave:not([aria-hidden])')
    const plot = wave?.querySelector('.sample-plot')?.getBoundingClientRect()
    const large = document.querySelector('.sample-wave[data-large]')
    const box = large?.getBoundingClientRect()
    const loop = wave?.querySelector('.sample-loop')?.getBoundingClientRect()
    return {
      params: snapshot.engine.params.${engine},
      plot: plot ? { x: plot.x, y: plot.y, width: plot.width, height: plot.height } : null,
      markers: Object.fromEntries(
        [...(wave?.querySelectorAll('.sample-marker') ?? [])].map((el) => [
          el.dataset.marker,
          el.getBoundingClientRect().x,
        ]),
      ),
      loop: loop ? { x: loop.x, width: loop.width } : null,
      slices: snapshot.engine.slices?.sampler ?? null,
      sliceLines: [...(wave?.querySelectorAll('.sample-slice') ?? [])].map((el) => ({
        x: el.getBoundingClientRect().x,
        label: el.textContent,
      })),
      large: large
        ? {
            covers: box.width >= innerWidth - 1 && box.height >= innerHeight - 1,
            readout: [...large.querySelectorAll('.sample-readout dt')].map((el) => el.textContent),
            holders: document.querySelectorAll('.sample-wave').length,
          }
        : null,
      focus: document.activeElement?.tagName ?? null,
    }
  })()`)

/** Click a button of the Slices row by its text. */
const clickSlices = (app, text) =>
  app.eval(`(async () => {
    const button = [...document.querySelectorAll('.sample-slices button')].find(
      (el) => el.textContent.trim() === ${JSON.stringify(text)},
    )
    button?.click()
    ${SETTLE}
    return Boolean(button)
  })()`)

/** Wait (a frame at a time, a second at most) until main's slice points pass `test` (an expression over points). */
const untilSlices = (app, test) =>
  app.eval(`(async () => {
    for (let i = 0; i < 60; i++) {
      const points = (await window.usyn.invoke('sc:getSnapshot')).engine.slices?.sampler?.points ?? []
      if (${test}) return true
      ${SETTLE}
    }
    return false
  })()`)

export async function driveWave(app) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: sample marker: ${label}`, ok: Boolean(ok), detail })
  const press = ({ x, y }, clickCount = 1) =>
    app.mouse({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount })
  const release = ({ x, y }, clickCount = 1) =>
    app.mouse({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount })
  const move = ({ x, y }, buttons) =>
    app.mouse({ type: 'mouseMoved', x, y, button: buttons ? 'left' : 'none', buttons })
  const at = (plot, fraction) => ({
    x: plot.x + plot.width * fraction,
    y: plot.y + plot.height * 0.7,
  })
  const close = (a, b, by = 0.011) => Math.abs(a - b) <= by
  const under = (state, id, point) => Math.abs(state.markers[id] - point.x) <= FOLLOW_PX
  const doubleClick = async (where) => {
    for (const clickCount of [1, 2]) {
      await press(where, clickCount)
      await release(where, clickCount)
    }
  }
  /** Press at `from`, read, drag to `to` in two moves, read, release. */
  const dragMarker = async (engine, plot, from, to) => {
    await press(at(plot, from))
    const pressed = await read(app, engine)
    await move(at(plot, (from + to) / 2), 1)
    await move(at(plot, to), 1)
    const dragged = await read(app, engine)
    await release(at(plot, to))
    return { pressed, dragged }
  }
  const focuses = []

  try {
    // ---- The Sampler: Start and End ----
    await selectEngine(app, 'Sampler')
    const start = await read(app, 'sampler')
    focuses.push(start.focus)
    if (!start.plot) {
      check('Sampler: the overview is shown', false, JSON.stringify(start))
    } else {
      const plot = start.plot
      const first = await dragMarker('sampler', plot, 0.3, 0.45)
      await move(at(plot, 0.1), 0)
      const afterUp = await read(app, 'sampler')
      check(
        'Sampler: a press at 30% takes Start: 0.3 in main, its marker under the pointer, End untouched; dragged to 45% it is 0.45; after the button is up a move changes nothing',
        close(first.pressed.params.start, 0.3) &&
          under(first.pressed, 'start', at(plot, 0.3)) &&
          first.pressed.params.end === 1 &&
          close(first.dragged.params.start, 0.45) &&
          under(first.dragged, 'start', at(plot, 0.45)) &&
          afterUp.params.start === first.dragged.params.start,
        JSON.stringify(
          [first.pressed.params, first.dragged.params, afterUp.params].map((p) => [p.start, p.end]),
        ),
      )

      const second = await dragMarker('sampler', plot, 0.85, 0.2)
      const startNow = second.dragged.params.start
      check(
        'Sampler: a press at 85% takes End: 0.85, Start untouched; dragged left past Start it stops just after it',
        close(second.pressed.params.end, 0.85) &&
          under(second.pressed, 'end', at(plot, 0.85)) &&
          second.pressed.params.start === afterUp.params.start &&
          close(second.dragged.params.end, startNow + 0.01, 0.002) &&
          second.dragged.params.end > startNow,
        JSON.stringify([second.pressed.params, second.dragged.params].map((p) => [p.start, p.end])),
      )

      // End back out to 80%, then Loop: the stretch between the two is tinted.
      await dragMarker('sampler', plot, 0.47, 0.8)
      const unlooped = await read(app, 'sampler')
      await app.eval(
        `window.usyn.invoke('sc:engine', { op: 'setParams', engine: 'sampler', params: { loop: 1 } })`,
      )
      const looped = await read(app, 'sampler')
      check(
        'Sampler: with Loop off nothing is tinted; with Loop on the stretch from Start to End is',
        unlooped.loop === null &&
          looped.loop !== null &&
          Math.abs(looped.loop.x - looped.markers.start) <= FOLLOW_PX &&
          Math.abs(looped.loop.x + looped.loop.width - looped.markers.end) <= FOLLOW_PX &&
          looped.loop.width > 10,
        JSON.stringify({ unlooped: unlooped.loop, looped: looped.loop, markers: looped.markers }),
      )

      await doubleClick(at(plot, 0.6))
      const opened = await read(app, 'sampler')
      await app.screenshot('.run/screens/app-smoke-wave-large.png')
      const inLarge = opened.plot ? at(opened.plot, 0.6) : null
      if (inLarge) {
        await press(inLarge)
        await release(inLarge)
      }
      const moved = await read(app, 'sampler')
      await app.key('Escape')
      const closed = await read(app, 'sampler')
      check(
        'Sampler: a double-click opens the overview over the whole window, naming Start, End, Loop and the sample, its place in the module held, and leaves both markers where they were; a press at 60% there moves Start, the nearer, to 0.6 and leaves End; Escape puts it back',
        opened.large?.covers &&
          opened.large.readout.join() === 'Start,End,Loop,Sample' &&
          opened.large.holders === 2 &&
          opened.params.start === looped.params.start &&
          opened.params.end === looped.params.end &&
          close(moved.params.start, 0.6) &&
          moved.params.end === looped.params.end &&
          closed.large === null,
        JSON.stringify({
          opened: opened.large,
          kept: [opened.params.start, opened.params.end],
          moved: [moved.params.start, moved.params.end],
          closed: closed.large,
        }),
      )
      focuses.push(
        first.pressed.focus,
        second.dragged.focus,
        opened.focus,
        moved.focus,
        closed.focus,
      )
    }

    // ---- The Sampler as a kit: its slices (#132) ----
    const before = await read(app, 'sampler')
    if (before.plot) {
      const clicked = await clickSlices(app, 'Cut in 8')
      await untilSlices(app, 'points.length === 8')
      const cut = await read(app, 'sampler')
      const plot = cut.plot
      await app.screenshot('.run/screens/app-smoke-wave-kit.png')
      check(
        'Sampler: Cut in 8 makes eight slices of one length in main, a line for each on the overview flagged from C1, the first at its left edge, and Start and End stand down',
        clicked &&
          cut.slices?.points.length === 8 &&
          cut.slices.frames === null &&
          close(cut.slices.points[2], 0.25, 1e-9) &&
          cut.sliceLines.length === 8 &&
          cut.sliceLines[0].label === 'C1' &&
          cut.sliceLines[7].label === 'G1' &&
          Math.abs(cut.sliceLines[0].x - plot.x) <= FOLLOW_PX &&
          Object.keys(cut.markers).length === 0 &&
          // The Slices row and the kit's summary take no room: the overview has not moved.
          JSON.stringify(cut.plot) === JSON.stringify(before.plot),
        JSON.stringify({ slices: cut.slices, lines: cut.sliceLines, markers: cut.markers }),
      )

      // A press at 30%: the third point (25%) is the nearest. It follows the pointer at once;
      // main has it when the button is up.
      await press(at(plot, 0.3))
      const pressed = await read(app, 'sampler')
      await move(at(plot, 0.33), 1)
      const dragging = await read(app, 'sampler')
      await release(at(plot, 0.33))
      await untilSlices(app, 'Math.abs(points[2] - 0.33) < 0.006')
      const dropped = await read(app, 'sampler')
      // Dragged far right, it stops short of the next point (37.5%).
      await press(at(plot, 0.33))
      await move(at(plot, 0.6), 1)
      await move(at(plot, 0.9), 1)
      await release(at(plot, 0.9))
      await untilSlices(app, 'points[2] > 0.36')
      const bounded = await read(app, 'sampler')
      check(
        'Sampler: a press at 30% takes the nearest slice point, which follows the pointer; main has it once the button is up; dragged past the next point it stops short of it; the other points, Start and End stay put',
        Math.abs(pressed.sliceLines[2].x - at(plot, 0.3).x) <= FOLLOW_PX &&
          Math.abs(dragging.sliceLines[2].x - at(plot, 0.33).x) <= FOLLOW_PX &&
          close(dragging.slices.points[2], 0.25, 1e-9) &&
          close(dropped.slices.points[2], 0.33, 0.006) &&
          close(bounded.slices.points[2], 0.37, 0.002) &&
          bounded.slices.points[2] < bounded.slices.points[3] &&
          bounded.slices.points.length === 8 &&
          close(bounded.slices.points[1], 0.125, 1e-9) &&
          close(bounded.slices.points[3], 0.375, 1e-9) &&
          bounded.params.start === before.params.start &&
          bounded.params.end === before.params.end,
        JSON.stringify({
          pressed: pressed.sliceLines[2],
          dragging: [dragging.sliceLines[2], dragging.slices.points[2]],
          dropped: dropped.slices.points,
          bounded: bounded.slices.points,
        }),
      )

      await clickSlices(app, 'Clear')
      await untilSlices(app, 'points.length === 0')
      const cleared = await read(app, 'sampler')
      check(
        'Sampler: Clear leaves no slices in main or on the overview, Start and End are back, and the overview is where it was',
        cleared.slices?.points.length === 0 &&
          cleared.sliceLines.length === 0 &&
          Object.keys(cleared.markers).join() === 'start,end' &&
          JSON.stringify(cleared.plot) === JSON.stringify(before.plot),
        JSON.stringify({ slices: cleared.slices, markers: cleared.markers }),
      )
      focuses.push(pressed.focus, dropped.focus, cleared.focus)
    }

    // ---- Granular: Position ----
    await selectEngine(app, 'Granular')
    const grain = await read(app, 'granular')
    if (!grain.plot) {
      check('Granular: the overview is shown', false, JSON.stringify(grain))
    } else {
      const plot = grain.plot
      const drag = await dragMarker('granular', plot, 0.5, 0.8)
      await doubleClick(at(plot, 0.3))
      const opened = await read(app, 'granular')
      await app.key('Escape')
      const closed = await read(app, 'granular')
      check(
        'Granular: a press at 50% puts Position at 0.5 with its marker under the pointer; dragged to 80% it is 0.8; a double-click opens the overview large, naming Position and the sample, and leaves it at 0.8; Escape puts it back',
        close(drag.pressed.params.position, 0.5) &&
          under(drag.pressed, 'position', at(plot, 0.5)) &&
          close(drag.dragged.params.position, 0.8) &&
          opened.large?.covers &&
          opened.large.readout.join() === 'Position,Sample' &&
          opened.params.position === drag.dragged.params.position &&
          closed.large === null,
        JSON.stringify({
          pressed: drag.pressed.params.position,
          dragged: drag.dragged.params.position,
          opened: opened.large,
          kept: opened.params.position,
        }),
      )
      focuses.push(drag.pressed.focus, opened.focus, closed.focus)
    }

    check(
      'the overview never takes focus',
      focuses.every((focus) => focus === focuses[0]),
      JSON.stringify(focuses),
    )
  } finally {
    // Back to where the checks after this one expect: both engines' presets, Subtractive on the rail.
    await app.eval(`(async () => {
      await window.usyn.invoke('sc:engine', { op: 'presets', action: 'init', engine: 'sampler' })
      await window.usyn.invoke('sc:engine', { op: 'presets', action: 'init', engine: 'granular' })
    })()`)
    await selectEngine(app, 'Subtractive')
  }
  return results
}
