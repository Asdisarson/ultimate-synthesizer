/**
 * The app smoke's preset-bar clauses (#30; drive phase, SC off — presets need
 * no SC). Real clicks and keys on the page; every check reads what the page
 * shows (the select, its User group, the dirty dot, the inline field and
 * messages, the knob) plus main's own record (`sc:getSnapshot`):
 *
 *   Init              after a preset, Init and one edit: the select reads Init
 *                     (dirty), never the old preset — main names no preset
 *                     (#27's note)
 *   save as           Save as…, a typed name, Enter: the select reads it, the
 *                     User group lists it, it is clean, focus is back on the page
 *   factory name      refused inline; nothing saved; Esc closes the field
 *   replace           a user preset's name asks "Replace …?" first; Replace
 *                     overwrites it with the knobs as they are
 *   save              Save overwrites the current user preset (dirty → clean)
 *   save on factory   Save on a factory preset opens the name field instead
 *   delete            Delete asks once more; confirmed, the preset is gone and
 *                     the select reads Init
 *
 * drivePresetBar(app, client) returns one { label, ok, detail } per check and
 * leaves the subtractive engine active, Init on FM and no user presets.
 */
import { getEngine } from '@usyn/sc-core/engines'
import { click, KNOB, pickWithMouse, RAIL, TITLE, until, waitFor } from './app-smoke-panel.mjs'

export const SELECT = `document.querySelector('.preset-select select')`
export const NAME_FIELD = `document.querySelector('.preset-bar .preset-name')`
export const DIRTY = `document.querySelector('.preset-bar .preset-dirty')?.dataset.dirty === 'true'`
/** A preset-bar button by its exact text. */
export const BUTTON = (text) =>
  `[...document.querySelectorAll('.preset-bar button')].find((el) => el.textContent.trim() === ${JSON.stringify(text)})`
/** The bar's mode and buttons as the page has them — what a click that can't happen says. */
const BAR_STATE = `(() => {
  const bar = document.querySelector('.preset-bar')
  if (!bar) return { mounted: false }
  return {
    mounted: true,
    mode: bar.dataset.mode,
    buttons: [...bar.querySelectorAll('button')].map((el) => el.textContent.trim() + (el.disabled ? ' (disabled)' : '')),
  }
})()`

/**
 * A real click on the preset-bar button `text` once it can take one: the page
 * mounted and the bar in the mode that shows it (Save as… only exists while
 * idle), enabled (not busy with the last action). Without the wait a click
 * could find nothing ("nothing to click … Save as…", #30/#38), or land on a
 * disabled button and do nothing. Throws, naming the bar's state, if it never can.
 */
export async function clickBarButton(app, text, timeoutMs) {
  const button = BUTTON(text)
  const ready = await waitFor(
    app,
    `(() => { const b = ${button}; return !!b && !b.disabled })()`,
    timeoutMs,
  )
  if (!ready) {
    throw new Error(
      `preset bar: "${text}" never clickable — ${JSON.stringify(await app.eval(BAR_STATE))}`,
    )
  }
  await click(app, button)
}

/** The User group's option texts. */
export const USER_OPTIONS = `[...document.querySelectorAll('.preset-select optgroup[label="User"] option')].map((el) => el.textContent)`
const MESSAGE = `(document.querySelector('.preset-bar .preset-message')?.textContent ?? null)`

/** KeyboardEvent.code for each character a smoke name uses (lower case, digits, space). */
function codeOf(char) {
  if (char === ' ') return 'Space'
  if (/^[a-z]$/.test(char)) return `Key${char.toUpperCase()}`
  if (/^[0-9]$/.test(char)) return `Digit${char}`
  throw new Error(`no key for '${char}' (smoke names are lower case, digits and spaces)`)
}

/** Type `text` with real key presses into whatever has focus. */
export async function typeText(app, text) {
  for (const char of text) await app.key(codeOf(char), 'press')
}

const snapshot = (app) => app.eval(`window.usyn.invoke('sc:getSnapshot')`)

export async function drivePresetBar(app, client) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: preset bar: ${label}`, ok: Boolean(ok), detail })
  const fm = getEngine('fm')
  const bell = fm.presets[1].name
  const NAME = 'smoke pad'
  const selectIs = (value) => waitFor(app, `${SELECT}?.value === ${JSON.stringify(value)}`)
  const setIndex = async (value) => {
    await client.request('setParams', { params: { 'fm.index': value } })
    return waitFor(app, `${KNOB('index')}?.getAttribute('aria-valuenow') === '${value}'`)
  }
  const fmPreset = async () => (await snapshot(app))?.engine.presets.fm
  const fmUser = async () => (await snapshot(app))?.engine.userPresets.fm
  const savedIndex = async (name) => {
    const listed = await client.request('engine', { op: 'presets', action: 'list', engine: 'fm' })
    return listed.result?.presets?.user.find((preset) => preset.name === name)?.params.index
  }

  try {
    await click(app, RAIL('FM'))
    await waitFor(app, `${TITLE} === 'FM'`)

    // Init, then one edit: the select must not read the preset loaded before.
    await client.request('engine', { op: 'presets', action: 'load', engine: 'fm', name: bell })
    await selectIs(`preset:${bell}`)
    await pickWithMouse(app, SELECT, 'init')
    const atInit = await waitFor(
      app,
      `${SELECT}?.value === 'init' && ${KNOB('index')}?.getAttribute('aria-valuenow') === '${fm.params.find((p) => p.id === 'index').default}'`,
    )
    await setIndex(3)
    await new Promise((resolve) => setTimeout(resolve, 200)) // any late state event lands
    const afterEdit = await app.eval(`${SELECT}?.value`)
    const initDirty = await app.eval(DIRTY)
    const mainInit = await fmPreset()
    check(
      `after ${bell}, Init and one edit the select reads Init with the dirty dot, never ${bell}; main names no preset (#27 note)`,
      atInit && afterEdit === 'init' && initDirty && mainInit?.name === null,
      JSON.stringify({ atInit, select: afterEdit, dirty: initDirty, main: mainInit }),
    )

    // Save as…: a typed name and Enter.
    await clickBarButton(app, 'Save as…')
    const fieldFocused = await waitFor(app, `document.activeElement === ${NAME_FIELD}`)
    await typeText(app, NAME)
    await app.key('Enter', 'press')
    const saved = await selectIs(`preset:${NAME}`)
    const listed = await app.eval(USER_OPTIONS)
    const clean = !(await app.eval(DIRTY))
    const main = await fmPreset()
    // The field closes (and focus falls back to the page) when main answers the
    // save, which may land after the select already reads the new name: wait for it.
    const back = await waitFor(app, `document.activeElement === document.body`)
    const focusedAt = back
      ? 'body'
      : await app.eval(
          `(() => { const a = document.activeElement; return a ? a.tagName + (a.className ? '.' + a.className : '') + (a.getAttribute('aria-label') ? '[' + a.getAttribute('aria-label') + ']' : '') : String(a) })()`,
        )
    check(
      `Save as…, "${NAME}" typed and Enter: the select reads it, the User group lists it, no dirty dot, main has it current; focus back on the page`,
      fieldFocused &&
        saved &&
        JSON.stringify(listed) === JSON.stringify([NAME]) &&
        clean &&
        main?.name === NAME &&
        main.dirty === false &&
        back,
      JSON.stringify({ fieldFocused, saved, listed, clean, main, back, focusedAt }),
    )

    // A factory name is refused inline, and Esc closes the field.
    await clickBarButton(app, 'Save as…')
    await waitFor(app, `document.activeElement === ${NAME_FIELD}`)
    await typeText(app, bell.toLowerCase())
    await app.key('Enter', 'press')
    const refusal = await waitFor(app, `/factory/i.test(${MESSAGE} ?? '') && ${MESSAGE}`)
    const stillOpen = await app.eval(`${NAME_FIELD} !== null`)
    await app.key('Escape', 'press')
    const closed = await waitFor(app, `${NAME_FIELD} === null`)
    const userAfterRefusal = await fmUser()
    check(
      `a factory name ("${bell.toLowerCase()}") is refused inline and nothing is saved; Esc closes the field`,
      refusal && stillOpen && closed && JSON.stringify(userAfterRefusal) === JSON.stringify([NAME]),
      JSON.stringify({ refusal, stillOpen, closed, user: userAfterRefusal }),
    )

    // A user preset's name asks to replace it; Replace overwrites it.
    await setIndex(5)
    const dirtyBefore = await waitFor(app, DIRTY)
    await clickBarButton(app, 'Save as…')
    await waitFor(app, `document.activeElement === ${NAME_FIELD}`)
    await typeText(app, NAME)
    await app.key('Enter', 'press')
    const asked = await waitFor(app, `${MESSAGE} === ${JSON.stringify(`Replace “${NAME}”?`)}`)
    const notYet = await savedIndex(NAME)
    await clickBarButton(app, 'Replace')
    const replaced = await until(async () => (await savedIndex(NAME)) === 5)
    const cleanAgain = await waitFor(app, `!(${DIRTY})`)
    check(
      `Save as… "${NAME}" again asks "Replace “${NAME}”?" before anything is saved; Replace overwrites it (Index 5) and clears the dirty dot`,
      dirtyBefore && asked && notYet !== 5 && replaced && cleanAgain,
      JSON.stringify({ dirtyBefore, asked, before: notYet, after: await savedIndex(NAME) }),
    )

    // Save overwrites the current user preset at once.
    await setIndex(7)
    const dirtyAt7 = await waitFor(app, DIRTY)
    await clickBarButton(app, 'Save')
    const overwritten = await until(async () => (await savedIndex(NAME)) === 7)
    const cleanAt7 = await waitFor(app, `!(${DIRTY})`)
    check(
      `Save overwrites "${NAME}" with the knobs as they are (Index 7): dirty dot on, then off`,
      dirtyAt7 && overwritten && cleanAt7 && (await app.eval(`${NAME_FIELD} === null`)),
      JSON.stringify({ dirtyAt7, saved: await savedIndex(NAME), cleanAt7 }),
    )

    // On a factory preset Save has nothing of the user's to overwrite: it opens Save as.
    await pickWithMouse(app, SELECT, `preset:${bell}`)
    await selectIs(`preset:${bell}`)
    await clickBarButton(app, 'Save')
    const opensField = await waitFor(app, `document.activeElement === ${NAME_FIELD}`)
    await app.key('Escape', 'press')
    await waitFor(app, `${NAME_FIELD} === null`)
    check(
      `Save on a factory preset (${bell}) opens the name field instead of overwriting; the user presets stay`,
      opensField && JSON.stringify(await fmUser()) === JSON.stringify([NAME]),
      JSON.stringify({ opensField, user: await fmUser() }),
    )

    // Delete asks once more.
    await pickWithMouse(app, SELECT, `preset:${NAME}`)
    await selectIs(`preset:${NAME}`)
    await clickBarButton(app, 'Delete')
    const confirm = await waitFor(app, `${MESSAGE} === ${JSON.stringify(`Delete “${NAME}”?`)}`)
    const kept = JSON.stringify(await fmUser()) === JSON.stringify([NAME])
    await clickBarButton(app, 'Delete')
    const gone = await until(async () => (await fmUser())?.length === 0)
    const readsInit = await selectIs('init')
    const empty = await app.eval(USER_OPTIONS)
    check(
      `Delete asks "Delete “${NAME}”?" first (still saved), then deletes it: the select reads Init and the User group is empty`,
      confirm && kept && gone && readsInit && JSON.stringify(empty) === '["No saved presets yet"]',
      JSON.stringify({ confirm, kept, gone, readsInit, options: empty }),
    )
  } finally {
    await client.request('engine', { op: 'presets', action: 'init', engine: 'fm' })
    await client.request('engine', { op: 'select', engine: 'subtractive' })
    await waitFor(app, `${TITLE} === 'Subtractive'`)
  }
  return results
}
