/**
 * The envelope's dots under a real mouse (#114), SC off. On Subtractive:
 *
 *   the peak, 30 px right            Attack grows in main; the dot ends under the
 *                                    pointer; Decay, Sustain and Release keep their values
 *   the decay end, right and down    Decay grows and Sustain falls
 *   the sustain end, 25 px left      Release grows
 *   after the button is up           a further move changes nothing
 *   a double-click on the drawing    opens it over the whole window; a dot still drags
 *                                    there; Escape, or Done, puts it back
 *   focus                            stays on the knob that had it: a dot never takes it
 *
 * Values are read from main (`sc:getSnapshot`), positions from the page.
 */

const SETTLE = 'await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'
const ENGINE = 'subtractive'
/** How far the dot may sit from the pointer after a drag: the params' step grid, in px. */
const FOLLOW_PX = 2

async function read(app) {
  return app.eval(`(async () => {
    ${SETTLE}
    const snapshot = await window.usyn.invoke('sc:getSnapshot')
    const params = snapshot.engine.params.${ENGINE}
    const centre = (node) => {
      const box = document.querySelector('.envelope-node[data-node="' + node + '"]')?.getBoundingClientRect()
      return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null
    }
    return {
      attack: params.attack, decay: params.decay, sustain: params.sustain, release: params.release,
      peak: centre('peak'), decayEnd: centre('decayEnd'), sustainEnd: centre('sustainEnd'),
      focus: document.activeElement?.closest('[data-param]')?.getAttribute('data-param') ?? document.activeElement?.tagName ?? null,
    }
  })()`)
}

export async function driveEnvelope(app) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: envelope: ${label}`, ok: Boolean(ok), detail })

  await app.eval(`(async () => {
    const rail = [...document.querySelectorAll('.rail-item')]
    rail.find((el) => el.innerText.includes('Subtractive'))?.click()
    ${SETTLE}
    // Focus sits on a knob, as after the user turned one: the dots must leave it there.
    document.querySelector('.engine-panel [data-param="cutoff"] .knob')?.focus()
  })()`)

  const press = ({ x, y }) =>
    app.mouse({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  const release = ({ x, y }) =>
    app.mouse({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  const move = ({ x, y }, buttons) =>
    app.mouse({ type: 'mouseMoved', x, y, button: buttons ? 'left' : 'none', buttons })
  /** A real drag of one dot by (dx, dy), in a few steps as a hand moves. */
  const drag = async (from, dx, dy) => {
    const to = { x: from.x + dx, y: from.y + dy }
    await press(from)
    for (const part of [0.25, 0.5, 0.75, 1]) {
      await move({ x: from.x + dx * part, y: from.y + dy * part }, 1)
    }
    await release(to)
    return to
  }
  const near = (a, b) => Boolean(a && b) && Math.hypot(a.x - b.x, a.y - b.y) <= FOLLOW_PX

  try {
    await dragDots()
  } finally {
    // Back to the preset's values, so the checks after this one start where they expect.
    await app.eval(`window.usyn.invoke('sc:engine', { op: 'presets', action: 'init' })`)
  }
  return results

  async function dragDots() {
    const start = await read(app)
    check(
      'the drawing shows three dots',
      start.peak && start.decayEnd && start.sustainEnd,
      JSON.stringify(start),
    )
    if (!start.peak || !start.decayEnd || !start.sustainEnd) return

    const peakTo = await drag(start.peak, 30, 0)
    const afterPeak = await read(app)
    check(
      'the peak dragged 30 px right: Attack grows in main and the dot ends under the pointer',
      afterPeak.attack > start.attack && near(afterPeak.peak, { x: peakTo.x, y: start.peak.y }),
      `${start.attack} → ${afterPeak.attack}; dot ${JSON.stringify(afterPeak.peak)}, pointer ${JSON.stringify(peakTo)}`,
    )
    check(
      'that drag leaves Decay, Sustain and Release as they were',
      afterPeak.decay === start.decay &&
        afterPeak.sustain === start.sustain &&
        afterPeak.release === start.release,
      JSON.stringify(afterPeak),
    )

    const decayTo = await drag(afterPeak.decayEnd, 20, 15)
    const afterDecay = await read(app)
    check(
      'the decay end dragged right and down: Decay grows, Sustain falls, the dot ends under the pointer',
      afterDecay.decay > afterPeak.decay &&
        afterDecay.sustain < afterPeak.sustain &&
        afterDecay.attack === afterPeak.attack &&
        near(afterDecay.decayEnd, decayTo),
      `${JSON.stringify(afterPeak)} → ${JSON.stringify(afterDecay)}; pointer ${JSON.stringify(decayTo)}`,
    )

    const sustainTo = await drag(afterDecay.sustainEnd, -25, 0)
    const afterRelease = await read(app)
    check(
      'the sustain end dragged 25 px left: Release grows and the dot ends under the pointer',
      afterRelease.release > afterDecay.release &&
        afterRelease.decay === afterDecay.decay &&
        near(afterRelease.sustainEnd, { x: sustainTo.x, y: afterDecay.sustainEnd.y }),
      `${afterDecay.release} → ${afterRelease.release}; dot ${JSON.stringify(afterRelease.sustainEnd)}, pointer ${JSON.stringify(sustainTo)}`,
    )

    await move({ x: sustainTo.x - 40, y: sustainTo.y - 20 }, 0)
    const afterUp = await read(app)
    check(
      'a move after the button is up changes nothing',
      afterUp.release === afterRelease.release && afterUp.sustain === afterRelease.sustain,
      JSON.stringify(afterUp),
    )
    // Opened over the whole window by a double-click on the drawing, a dot still drags there.
    const plot = await app.eval(`(() => {
      const box = document.querySelector('.envelope-plot').getBoundingClientRect()
      return { x: box.x + box.width * 0.9, y: box.y + box.height * 0.2 }
    })()`)
    const large = () =>
      app.eval(`(async () => {
        ${SETTLE}
        const view = document.querySelector('.envelope-view[data-large]')
        const box = view?.getBoundingClientRect()
        return view
          ? {
              covers: box.width >= innerWidth - 1 && box.height >= innerHeight - 1,
              readout: [...view.querySelectorAll('.envelope-readout dt')].map((el) => el.textContent),
              holders: document.querySelectorAll('.envelope-view').length,
            }
          : null
      })()`)
    const doubleClick = async (at) => {
      for (const clickCount of [1, 2]) {
        await app.mouse({ type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount })
        await app.mouse({ type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount })
      }
    }
    await doubleClick(plot)
    const opened = await large()
    check(
      'a double-click on the drawing opens it over the whole window, with the four values named and its place in the row held',
      opened?.covers &&
        opened.readout.join() === 'Attack,Decay,Sustain,Release' &&
        opened.holders === 2,
      JSON.stringify(opened),
    )
    await app.screenshot('.run/screens/app-smoke-envelope-large.png')
    const before = await read(app)
    const largeTo = before.peak ? await drag(before.peak, 120, 0) : null
    const afterLarge = await read(app)
    check(
      'in the large drawing the peak still drags: Attack grows and the dot ends under the pointer',
      largeTo &&
        afterLarge.attack > before.attack &&
        near(afterLarge.peak, { x: largeTo.x, y: before.peak.y }),
      `${before.attack} → ${afterLarge.attack}; dot ${JSON.stringify(afterLarge.peak)}, pointer ${JSON.stringify(largeTo)}`,
    )
    await app.key('Escape')
    const closedByKey = await large()
    await doubleClick(plot)
    const reopened = await large()
    await app.eval(
      `[...document.querySelectorAll('.envelope-large-head button')].find((b) => b.textContent === 'Done')?.click()`,
    )
    const closedByDone = await large()
    check(
      'Escape puts it back; a double-click opens it again and Done puts it back',
      closedByKey === null && reopened?.covers && closedByDone === null,
      JSON.stringify({ closedByKey, reopened, closedByDone }),
    )
    check(
      'focus stays on the Cutoff knob through all three drags: a dot never takes it',
      [start, afterPeak, afterDecay, afterRelease].every((state) => state.focus === 'cutoff'),
      JSON.stringify([start.focus, afterPeak.focus, afterDecay.focus, afterRelease.focus]),
    )
  }
}
