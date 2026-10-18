/**
 * The app smoke's sample drop zone clauses (#31). Files are dragged from the
 * OS onto the page with real CDP drag events (the driver's `dropFiles`:
 * Input.dispatchDragEvent dragEnter / dragOver / drop), so the page gets File
 * objects backed by real paths and `webUtils.getPathForFile` resolves them —
 * the same path a Finder drag takes. Every check reads what the page shows,
 * plus main's own record (`sc:getSnapshot`). Fixtures are written into the
 * instance's own support dir, never anywhere of the user's.
 *
 * driveSampleDropOff(app, supportDir) — drive phase, SC off:
 *   off               the sampler names its remembered (built-in) sample; a
 *                     dropped WAV is refused inline ("Boot SuperCollider…")
 *   elsewhere         a file dropped on the header changes nothing: the page
 *                     stays the app (no navigation to the file), no error
 *
 * driveSampleDropLive(app, supportDir) — auto-boot, SC ready:
 *   drop              a 1.5 s 32 kHz mono WAV dropped on the sample module:
 *                     the page shows its name, 1.50 s, Mono, 32.0 kHz; main
 *                     plays it from a new buffer and remembers its path
 *   plays             a note on the sampler is a voice of the sampler, and ends
 *   bad file          a text file named .wav: an inline error, and the
 *                     previous sample's name and length still shown and played
 *   built-in          Use built-in: back to a11wlk01.wav, nothing remembered
 *
 * Both leave the subtractive engine active.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sineWav } from '@usyn/sc-core'
import { click, RAIL, TITLE, until, waitFor } from './app-smoke-panel.mjs'

const ZONE = '.engine-panel .sample-area'
const NAME = `(document.querySelector('${ZONE} .sample-file')?.textContent ?? null)`
const FACTS = `[...document.querySelectorAll('${ZONE} .sample-facts dd')].map((el) => el.textContent)`
const MESSAGE = `(() => { const el = document.querySelector('${ZONE} .sample-message'); return el ? { text: el.textContent, role: el.getAttribute('role') } : null })()`
const BUILT_IN_TAG = `Boolean(document.querySelector('${ZONE} .sample-name .tag'))`
const BUTTON = (text) =>
  `[...document.querySelectorAll('${ZONE} button')].find((el) => el.textContent.trim() === ${JSON.stringify(text)})`
const LOAD_TIMEOUT_MS = 20_000

const snapshot = (app) => app.eval(`window.usyn.invoke('sc:getSnapshot')`)

/** The fixtures, in the instance's own dir: a 220 Hz tone at 32 kHz, and text named .wav. */
async function fixtures(supportDir) {
  const dir = join(supportDir, 'fixtures')
  await mkdir(dir, { recursive: true })
  const tone = join(dir, 'smoke tone 220.wav')
  const bad = join(dir, 'not audio.wav')
  await writeFile(tone, sineWav({ freq: 220, seconds: 1.5, sampleRate: 32_000, amp: 0.2 }))
  await writeFile(bad, 'this is text, not a sound file\n')
  return { tone, bad }
}

async function selectEngine(app, label) {
  await click(app, RAIL(label))
  return waitFor(app, `${TITLE} === ${JSON.stringify(label)}`)
}

export async function driveSampleDropOff(app, supportDir) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `drive: sample drop: ${label}`, ok: Boolean(ok), detail })
  const { tone } = await fixtures(supportDir)
  try {
    await selectEngine(app, 'Sampler')
    const named = await waitFor(app, `${NAME} === 'a11wlk01.wav' && ${BUILT_IN_TAG}`)
    const status = await app.eval(MESSAGE)
    check(
      'with SC off, the sampler names the sample it will load, built-in, and when',
      named && status?.text === 'Loads when SuperCollider boots',
      `name ${await app.eval(NAME)}, message ${JSON.stringify(status)}`,
    )

    await app.dropFiles(ZONE, [tone])
    const refused = await waitFor(app, `${MESSAGE}?.role === 'alert' && ${MESSAGE}.text`)
    const after = await snapshot(app)
    check(
      'a WAV dropped with SC off is refused inline; nothing is remembered',
      refused === 'Boot SuperCollider to load a sample' &&
        after?.engine.storedSamples.sampler.path === null &&
        (await app.eval(NAME)) === 'a11wlk01.wav',
      `message ${JSON.stringify(refused)}, stored ${JSON.stringify(after?.engine.storedSamples)}`,
    )

    const href = await app.eval('location.href')
    await app.eval('window.__smokeBeforeDrop = true')
    await app.dropFiles('.header', [tone])
    await new Promise((resolve) => setTimeout(resolve, 500))
    const stayed = await app
      .eval(`({ href: location.href, same: window.__smokeBeforeDrop === true })`)
      .catch((err) => ({ error: err.message }))
    const errors = await app.errors()
    check(
      'a file dropped outside the drop zone (the header) neither navigates nor loads anything',
      stayed.same === true && stayed.href === href && errors?.length === 0,
      `${JSON.stringify(stayed)} (was ${href}), errors ${JSON.stringify(errors)}`,
    )
  } finally {
    await selectEngine(app, 'Subtractive').catch(() => {})
  }
  return results
}

export async function driveSampleDropLive(app, supportDir) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `auto-boot: sample drop: ${label}`, ok: Boolean(ok), detail })
  const { tone, bad } = await fixtures(supportDir)
  try {
    await selectEngine(app, 'Sampler')
    // The built-in sample is loaded (its facts show) before anything is dropped.
    await waitFor(app, `${NAME} === 'a11wlk01.wav' && ${FACTS}[0] !== '–'`, LOAD_TIMEOUT_MS)
    const before = (await snapshot(app))?.engine.samples.sampler

    // Acceptance: "Driver loads a fixture WAV and the duration appears."
    await app.dropFiles(ZONE, [tone])
    const shown = await waitFor(
      app,
      `${NAME} === 'smoke tone 220.wav' && ${FACTS}[0] === '1.50 s' && ${FACTS}`,
      LOAD_TIMEOUT_MS,
    )
    const loaded = await snapshot(app)
    const sample = loaded?.engine.samples.sampler
    check(
      'a WAV dropped on the module plays: the page shows its name, 1.50 s, Mono, 32.0 kHz',
      JSON.stringify(shown) === JSON.stringify(['1.50 s', 'Mono', '32.0 kHz']) &&
        !(await app.eval(BUILT_IN_TAG)) &&
        sample?.name === 'smoke tone 220.wav' &&
        sample.path === tone &&
        sample.isDefault === false &&
        sample.frames === 48_000 &&
        sample.bufnum !== before?.bufnum &&
        loaded.engine.storedSamples.sampler.path === tone,
      `facts ${JSON.stringify(shown)}, sample ${JSON.stringify(sample)} (was buffer ${before?.bufnum}), stored ${JSON.stringify(loaded?.engine.storedSamples)}`,
    )

    // The sampler then plays it: a note is a sampler voice (its new voices read the new buffer).
    const source = 'smoke-sample'
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOn', note: 60, velocity: 30, source: '${source}' })`,
    )
    const voice = await waitFor(
      app,
      `window.usyn.invoke('sc:getSnapshot').then((s) => s.voices.find((v) => v.source === '${source}') ?? null)`,
    )
    await app.eval(
      `window.usyn.invoke('sc:engine', { op: 'noteOff', note: 60, source: '${source}' })`,
    )
    const ended = await until(
      async () => !(await snapshot(app))?.voices.some((v) => v.source === source),
      LOAD_TIMEOUT_MS,
    )
    check(
      'a note then plays on the sampler with the dropped sample loaded, and ends',
      voice?.engine === 'sampler' && ended,
      `voice ${JSON.stringify(voice)}, ended ${ended}`,
    )

    // Acceptance: "A bad file shows an inline error and the previous sample name remains."
    await app.dropFiles(ZONE, [bad])
    const error = await waitFor(app, `${MESSAGE}?.role === 'alert' && ${MESSAGE}.text`)
    const kept = await snapshot(app)
    check(
      'a bad file shows an inline error; the previous sample stays shown and playing',
      /not audio\.wav: not a WAV/.test(error ?? '') &&
        (await app.eval(NAME)) === 'smoke tone 220.wav' &&
        (await app.eval(FACTS))[0] === '1.50 s' &&
        kept?.engine.samples.sampler?.bufnum === sample?.bufnum &&
        kept.engine.storedSamples.sampler.path === tone,
      `message ${JSON.stringify(error)}, name ${await app.eval(NAME)}, sample ${JSON.stringify(kept?.engine.samples.sampler)}`,
    )

    // #19's note: an explicit way back to the default sample.
    await click(app, BUTTON('Use built-in'))
    const back = await waitFor(
      app,
      // The button goes once main's next state names nothing remembered (≤ one event window).
      `${NAME} === 'a11wlk01.wav' && ${BUILT_IN_TAG} && ${FACTS}[0] !== '–' && !${MESSAGE} && !${BUTTON('Use built-in')}`,
      LOAD_TIMEOUT_MS,
    )
    const reset = await snapshot(app)
    check(
      'Use built-in goes back to a11wlk01.wav; the dropped file is no longer remembered',
      back &&
        reset?.engine.samples.sampler?.isDefault === true &&
        reset.engine.storedSamples.sampler.path === null,
      `shown ${back}, button ${await app.eval(`Boolean(${BUTTON('Use built-in')})`)}, stored ${JSON.stringify(reset?.engine.storedSamples)}, name ${await app.eval(NAME)}, message ${JSON.stringify(await app.eval(MESSAGE))}, sample ${JSON.stringify(reset?.engine.samples.sampler)}`,
    )

    const errors = await app.errors()
    check('no renderer errors after the drops', errors?.length === 0, JSON.stringify(errors))
  } finally {
    await app
      .eval(`window.usyn.invoke('sc:engine', { op: 'releaseSource', source: 'smoke-sample' })`)
      .catch(() => {})
    await selectEngine(app, 'Subtractive').catch(() => {})
  }
  return results
}
