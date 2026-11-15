/**
 * The sample overview's marker under a real mouse (#114), SC off. On the Sampler
 * (Start) and on Granular (Position):
 *
 *   a press at 50% of the overview   the param is 0.5 in main and the marker is
 *                                    under the pointer
 *   dragged on to 80%                the param is 0.8; after the button is up a
 *                                    further move changes nothing
 *   a double-click on the overview   opens it over the whole window with the
 *                                    marker's name and the sample's, and leaves
 *                                    the marker where it was; a press there
 *                                    still moves the marker; Escape puts it back
 *   focus                            stays where it was
 *
 * Values are read from main (`sc:getSnapshot`), positions from the page.
 */

const SETTLE = 'await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'
/** How far the marker may sit from the pointer: the param's step, in px. */
const FOLLOW_PX = 2

const selectEngine = (app, label) =>
  app.eval(`(async () => {
    const rail = [...document.querySelectorAll('.rail-item')]
    rail.find((el) => el.querySelector('.rail-label')?.textContent === '${label}')?.click()
    for (let i = 0; i < 40 && !document.querySelector('.sample-plot'); i++) { ${SETTLE} }
    ${SETTLE}
  })()`)

const read = (app, engine, param) =>
  app.eval(`(async () => {
    ${SETTLE}
    const snapshot = await window.usyn.invoke('sc:getSnapshot')
    const plot = document.querySelector('.sample-wave:not([aria-hidden]) .sample-plot')?.getBoundingClientRect()
    const marker = document.querySelector('.sample-wave:not([aria-hidden]) .sample-marker')?.getBoundingClientRect()
    const large = document.querySelector('.sample-wave[data-large]')
    const box = large?.getBoundingClientRect()
    return {
      value: snapshot.engine.params.${engine}.${param},
      plot: plot ? { x: plot.x, y: plot.y, width: plot.width, height: plot.height } : null,
      markerX: marker ? marker.x : null,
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

  try {
    for (const { label, engine, param, name } of [
      { label: 'Sampler', engine: 'sampler', param: 'start', name: 'Start' },
      { label: 'Granular', engine: 'granular', param: 'position', name: 'Position' },
    ]) {
      await selectEngine(app, label)
      const start = await read(app, engine, param)
      if (!start.plot) {
        check(`${label}: the overview is shown`, false, JSON.stringify(start))
        continue
      }
      const half = at(start.plot, 0.5)
      await press(half)
      const pressed = await read(app, engine, param)
      const most = at(start.plot, 0.8)
      await move(at(start.plot, 0.65), 1)
      await move(most, 1)
      const dragged = await read(app, engine, param)
      await release(most)
      await move(at(start.plot, 0.2), 0)
      const after = await read(app, engine, param)
      check(
        `${label}: a press at 50% of the overview puts ${name} at 0.5 in main and the marker under the pointer; dragged to 80% it is 0.8; after the button is up a move changes nothing`,
        close(pressed.value, 0.5) &&
          Math.abs(pressed.markerX - half.x) <= FOLLOW_PX &&
          close(dragged.value, 0.8) &&
          Math.abs(dragged.markerX - most.x) <= FOLLOW_PX &&
          after.value === dragged.value,
        `${start.value} → ${pressed.value} → ${dragged.value} → ${after.value}; marker ${pressed.markerX} at pointer ${half.x}, ${dragged.markerX} at ${most.x}`,
      )

      // A double-click opens the overview over the whole window; a press there still moves the marker.
      const where = at(start.plot, 0.3)
      for (const clickCount of [1, 2]) {
        await press(where, clickCount)
        await release(where, clickCount)
      }
      const opened = await read(app, engine, param)
      if (label === 'Sampler') await app.screenshot('.run/screens/app-smoke-wave-large.png')
      const inLarge = opened.plot ? at(opened.plot, 0.6) : null
      if (inLarge) {
        await press(inLarge)
        await release(inLarge)
      }
      const moved = await read(app, engine, param)
      await app.key('Escape')
      const closed = await read(app, engine, param)
      check(
        `${label}: a double-click opens the overview over the whole window, naming ${name} and the sample, its place in the module held, and leaves ${name} at 0.8; a press at 60% there puts ${name} at 0.6; Escape puts it back`,
        opened.large?.covers &&
          opened.value === after.value &&
          opened.large.readout.join() === `${name},Sample` &&
          opened.large.holders === 2 &&
          close(moved.value, 0.6) &&
          Math.abs(moved.markerX - inLarge.x) <= FOLLOW_PX &&
          closed.large === null,
        JSON.stringify({
          opened: opened.large,
          kept: opened.value,
          moved: moved.value,
          closed: closed.large,
        }),
      )
      check(
        `${label}: the overview never takes focus`,
        [pressed, dragged, opened, moved, closed].every((state) => state.focus === start.focus),
        JSON.stringify([start.focus, pressed.focus, opened.focus, closed.focus]),
      )
    }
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
