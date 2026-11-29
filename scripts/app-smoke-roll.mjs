/**
 * The app smoke's roll clauses (#142; drive phase, SC off — a roll needs no
 * SC). Real clicks on the roll bar and a group lock; every check reads what
 * the page shows (the knobs, the Back button, the lock) plus main's own record
 * (`sc:getSnapshot`, `sc:getSettings`):
 *
 *   randomize   Randomize moves Source and Tone knobs and leaves the Envelope's
 *               (locked by default); main holds a step back; Back is enabled
 *   back        Back puts every knob back and goes off again
 *   lock        a click on Tone's lock is saved in settings.json's rollLocks;
 *               the next Randomize leaves Tone's knobs and still moves Source's
 *
 * driveRollBar(app) returns one { label, ok, detail } per check and leaves the
 * FM engine as it found it (its params back, its Tone lock off again).
 */
import { click, RAIL, TITLE, waitFor } from './app-smoke-panel.mjs'

const ROLL = (text) =>
  `[...document.querySelectorAll('.roll-bar button')].find((el) => el.textContent.trim() === ${JSON.stringify(text)})`
const LOCK = (group) => `document.querySelector('[data-group="${group}"] .group-lock')`
const KNOBS = ['ratio', 'feedback', 'index', 'indexEnv', 'attack', 'release']
const SHOWN = `(() => Object.fromEntries(${JSON.stringify(KNOBS)}.map((id) => [
  id,
  document.querySelector('.engine-panel [data-param="' + id + '"] .knob')?.getAttribute('aria-valuenow') ?? null,
])))()`

const same = (a, b, ids) => ids.every((id) => a[id] === b[id])
const moved = (a, b, ids) => ids.some((id) => a[id] !== b[id])

async function rollAndRead(app, text, before) {
  await click(app, ROLL(text))
  await waitFor(app, `JSON.stringify(${SHOWN}) !== ${JSON.stringify(JSON.stringify(before))}`)
  return app.eval(SHOWN)
}

export async function driveRollBar(app) {
  const results = []
  const check = (label, ok, detail) => results.push({ label, ok: Boolean(ok), detail })

  await click(app, RAIL('FM'))
  await waitFor(app, `${TITLE} === 'FM'`)
  const start = await app.eval(SHOWN)

  const rolled = await rollAndRead(app, 'Randomize', start)
  const kept = await app.eval(`window.usyn.invoke('sc:getSnapshot').then((s) => s.engine.rollBack)`)
  // The step back rides the rack's state event, a frame or two after the knobs' own.
  const backOn = await waitFor(app, `!${ROLL('Back')}.disabled`)
  check(
    'roll bar: Randomize moves Source and Tone knobs, leaves the locked Envelope, and main keeps a step back (#142)',
    moved(start, rolled, ['ratio', 'feedback', 'index']) &&
      same(start, rolled, ['attack', 'release']) &&
      kept.includes('fm') &&
      backOn,
    JSON.stringify({ start, rolled, kept, backOn }),
  )

  const back = await rollAndRead(app, 'Back', rolled)
  const backOff = await waitFor(app, `${ROLL('Back')}.disabled`)
  check(
    'roll bar: Back puts every knob back and goes off again (#142)',
    same(start, back, KNOBS) && backOff,
    JSON.stringify({ back, backOff }),
  )

  await click(app, LOCK('tone'))
  const pressed = await waitFor(app, `${LOCK('tone')}.getAttribute('aria-pressed') === 'true'`)
  const saved = await app.eval(`window.usyn.invoke('sc:getSettings').then((s) => s.rollLocks)`)
  const locked = await rollAndRead(app, 'Randomize', back)
  check(
    'roll bar: Tone’s lock is saved in the settings, and the next Randomize leaves Tone and still moves Source (#142)',
    pressed &&
      JSON.stringify(saved.fm) === JSON.stringify(['tone', 'env', 'amp']) &&
      same(back, locked, ['index', 'attack', 'release']) &&
      moved(back, locked, ['ratio', 'feedback']),
    JSON.stringify({ saved, locked }),
  )

  // As found: the params back, Tone unlocked (the engine leaves the record at the defaults).
  await rollAndRead(app, 'Back', locked)
  await click(app, LOCK('tone'))
  await waitFor(app, `${LOCK('tone')}.getAttribute('aria-pressed') === 'false'`)
  const tidy = await app.eval(`window.usyn.invoke('sc:getSettings').then((s) => s.rollLocks)`)
  check(
    'roll bar: unlocking Tone again leaves FM at the default locks (out of the record) (#142)',
    tidy.fm === undefined,
    JSON.stringify(tidy),
  )
  await click(app, RAIL('Subtractive'))
  await waitFor(app, `${TITLE} === 'Subtractive'`)
  return results
}
