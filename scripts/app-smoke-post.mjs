/**
 * The app smoke's post-window clauses (#6, #33): the renderer half of the post
 * window, seen on the page. Its own launch (USYN_NO_AUTOBOOT=1) boots a FAKE
 * sclang — a shell script named by USYN_SCLANG, outside the support dir — that
 * prints its output in three batches and then exits 3, so the boot fails.
 * Each batch waits for a go file the smoke creates: the script prints only
 * when the smoke is ready to look, with no guessed delays (a bounded wait in the
 * script ends it if the smoke never says go).
 *
 *   during boot   with the Code drawer open, the first batch shows while the
 *                 session pill reads booting — and the log follows it to the end
 *   held          scrolled up with a real wheel, the next batch lands without
 *                 moving it
 *   re-pinned     scrolled back down to the end, the next batch is followed again
 *   failed boot   the script exits: the pill is off, and the log keeps every
 *                 line printed plus main's "[usyn] boot failed: …"
 *   reload        a reloaded window shows the same lines (main's snapshot)
 *
 * No real SC runs here. The fake's pid lands in pids.json like sclang's, but it
 * is a /bin/sh, so teardown never signals it (killRecordedSc checks the binary),
 * and it has exited by then. One boot per launch: a second boot would SIGKILL
 * what pids.json names.
 *
 * drivePostWindow(app, fakeDir) returns one { label, ok, detail } per check.
 */
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { click, waitFor } from './app-smoke-panel.mjs'

const LINES_PER_BATCH = 60
const SESSION_STATE = `document.querySelector('.session-pill')?.dataset.state`
const LOG = `document.querySelector('#post-log')`
const LOG_TEXT = `(${LOG}?.textContent ?? '')`
/** The log is scrolled to its end (post-log.ts isPinnedToBottom's slack). */
const AT_END = `(() => { const el = ${LOG}; return !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= 24 })()`
const OVERFLOWS = `(() => { const el = ${LOG}; return !!el && el.scrollHeight > el.clientHeight + 100 })()`
const CODE_BUTTON = `document.querySelector('.header button[aria-pressed]')`
const BOOT_BUTTON = `[...document.querySelectorAll('.header button')].find((el) => el.textContent.trim() === 'Boot SC')`
const lastLine = (batch) => `smoke-post ${batch} line ${LINES_PER_BATCH}`
const shows = (text) => `${LOG_TEXT}.includes(${JSON.stringify(text)})`

/**
 * Write the fake sclang into `dir` (never the support dir: nothing there may
 * hold code — CLAUDE.md, scsynth's files). Returns its path, for USYN_SCLANG.
 */
export async function writeFakeSclang(dir) {
  const path = join(dir, 'fake-sclang')
  const script = `#!/bin/sh
# app-smoke's fake sclang (scripts/app-smoke-post.mjs): batches of post lines, then a failed boot.
dir="$(dirname "$0")"
batch() { i=1; while [ $i -le ${LINES_PER_BATCH} ]; do echo "smoke-post $1 line $i"; i=$((i+1)); done; }
waitgo() { n=0; while [ ! -e "$dir/$1" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done; }
batch one
waitgo go-two
batch two
waitgo go-three
batch three
waitgo go-exit
echo "smoke-post exiting"
exit 3
`
  await writeFile(path, script, 'utf8')
  await chmod(path, 0o755)
  return path
}

/** A real mouse-wheel notch of `deltaY` px over the post log. */
async function wheelLog(app, deltaY) {
  const at = await app.eval(`(() => {
    const r = ${LOG}.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  await app.mouse({ type: 'mouseMoved', ...at })
  await app.mouse({ type: 'mouseWheel', ...at, deltaX: 0, deltaY })
}

export async function drivePostWindow(app, fakeDir) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `post-window: ${label}`, ok: Boolean(ok), detail })
  const go = (name) => writeFile(join(fakeDir, name), '', 'utf8')
  try {
    // The drawer open (it takes no focus), then Boot SC: the fake starts printing.
    await click(app, CODE_BUTTON)
    const open = await waitFor(
      app,
      `${CODE_BUTTON}.getAttribute('aria-pressed') === 'true' && !document.querySelector('.code-drawer').inert`,
    )
    await click(app, BOOT_BUTTON)
    const during = await waitFor(
      app,
      `(() => {
        const r = ${LOG}.getBoundingClientRect()
        return ${SESSION_STATE} === 'booting' && ${shows(lastLine('one'))} && r.height > 0 && r.width > 0
      })()`,
    )
    const overflows = await app.eval(OVERFLOWS)
    const pinned = await waitFor(app, AT_END)
    check(
      'with the Code drawer open, the boot’s output shows while the session pill reads booting, and the log follows it to the end',
      open && during && overflows && pinned,
      JSON.stringify({ open, during, overflows, pinned }),
    )

    // Scrolled up with a real wheel: the next batch lands, the view stays put.
    await wheelLog(app, -100_000)
    const top = await waitFor(app, `${LOG}.scrollTop === 0`)
    await go('go-two')
    const two = await waitFor(app, shows(lastLine('two')))
    const held = await app.eval(`${LOG}.scrollTop === 0 && !${AT_END}`)
    check(
      'scrolled up (a real wheel), the next output lands without moving the view',
      top && two && held,
      JSON.stringify({ top, two, held }),
    )

    // Back down to the end: followed again.
    await wheelLog(app, 100_000)
    const end = await waitFor(app, AT_END)
    await go('go-three')
    const three = await waitFor(app, shows(lastLine('three')))
    const followed = await waitFor(app, AT_END)
    check(
      'scrolled back down to the end, new output is followed again',
      end && three && followed,
      JSON.stringify({ end, three, followed }),
    )

    // The fake exits mid-boot: a failed boot keeps everything it printed.
    await go('go-exit')
    const failed = await waitFor(
      app,
      `${SESSION_STATE} === 'off' && ${LOG_TEXT}.includes('[usyn] boot failed: ')`,
    )
    const kept = await app.eval(
      `${shows('smoke-post one line 1\n')} && ${shows(lastLine('three'))} && ${shows('smoke-post exiting')}`,
    )
    check(
      'the boot fails (sclang exits): the pill is off, and the log keeps every line printed plus "[usyn] boot failed: …"',
      failed && kept,
      JSON.stringify({ failed, kept, tail: await app.eval(`${LOG_TEXT}.slice(-200)`) }),
    )

    // A reloaded window mirrors main's post log from its snapshot.
    await app.reload()
    const reloaded = await waitFor(
      app,
      `${shows('smoke-post one line 1\n')} && ${shows('smoke-post exiting')} && ${LOG_TEXT}.includes('[usyn] boot failed: ')`,
    )
    check(
      'after a reload the post window shows the same output and the failure (main’s snapshot)',
      reloaded,
      JSON.stringify({ reloaded, head: await app.eval(`${LOG_TEXT}.slice(0, 80)`) }),
    )
  } finally {
    // Whatever happened, the fake gets its last go and exits.
    for (const name of ['go-two', 'go-three', 'go-exit']) await go(name).catch(() => {})
  }
  return results
}
