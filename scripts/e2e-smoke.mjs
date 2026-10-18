#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
/**
 * End-to-end smoke test: spawns the MCP server over stdio exactly the way
 * Claude Code does, then drives the headless loop: status → boot → eval →
 * play-and-capture → analyze → the synth_* engine tools (every engine played
 * and heard, a sample loaded and played at pitch, presets) → quit. Exits
 * non-zero on any failed expectation.
 *
 * Hermetic: the server runs with USYN_APP_SUPPORT_DIR set to a fresh temp
 * dir, so it never relays to the user's running app, and its run dir,
 * recordings, sample copies, engine state and presets all stay in that dir —
 * the user's own state.json / presets.json are checked unchanged at the end.
 *
 * Sound: plays briefly through the speakers at moderate level (velocity 60).
 *
 * Run: npm run build && npm run smoke
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { defaultAppSupportDir, sineWav } from '@usyn/sc-core'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
let failures = 0

const EXPECTED_TOOLS = [
  'app_get_state',
  'app_set_params',
  'sc_analyze_wav',
  'sc_boot',
  'sc_eval',
  'sc_play_and_capture',
  'sc_post_log',
  'sc_quit',
  'sc_record',
  'sc_set_volume',
  'sc_status',
  'sc_stop_all',
  'synth_list_engines',
  'synth_load_sample',
  'synth_play_notes',
  'synth_presets',
  'synth_select_engine',
  'synth_set_params',
]
const ENGINES = ['subtractive', 'fm', 'wavetable', 'additive', 'sampler', 'granular', 'physical']
/**
 * A played note must be audible in its capture. Measured at velocity 60 (A3,
 * 1 s): peaks −20…−35 dB, RMS −33…−55 dB; the sampler and granular play SC's
 * speech sample, quiet at its start, hence the low RMS floor.
 */
const AUDIBLE_PEAK_DB = -42
const AUDIBLE_RMS_DB = -65
const VELOCITY = 60

function check(label, condition, detail) {
  const mark = condition ? 'ok ' : 'FAIL'
  console.log(`[smoke] ${mark} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures += 1
}

function payload(result) {
  const text = result.content?.[0]?.text
  try {
    return JSON.parse(text ?? '{}')
  } catch {
    return { raw: text }
  }
}

const near = (value, target, tolerance) =>
  typeof value === 'number' && Math.abs(value - target) <= target * tolerance

/** The user's real engine files: mtime + size, or null when absent. */
function userStoreStat() {
  return ['state.json', 'presets.json'].map((name) => {
    const path = join(defaultAppSupportDir(), name)
    if (!existsSync(path)) return `${name}: absent`
    const { mtimeMs, size } = statSync(path)
    return `${name}: ${mtimeMs} ${size}`
  })
}

const userStoreBefore = userStoreStat()
const supportDir = await mkdtemp(join(tmpdir(), 'usyn-mcp-smoke-'))
const fixtureDir = await mkdtemp(join(tmpdir(), 'usyn-mcp-smoke-fixtures-'))
console.log(`[smoke] hermetic support dir ${supportDir}`)

const transport = new StdioClientTransport({
  command: 'node',
  args: [join(repoRoot, 'packages/mcp/dist/index.js')],
  env: { USYN_APP_SUPPORT_DIR: supportDir },
  stderr: 'inherit',
})
const client = new Client({ name: 'usyn-smoke', version: '0.0.0' })
await client.connect(transport)

const call = async (name, args = {}) => payload(await client.callTool({ name, arguments: args }))

try {
  const tools = await client.listTools()
  const names = tools.tools.map((tool) => tool.name).sort()
  check(
    'tool list is the sc_*, app_* and synth_* surface',
    JSON.stringify(names) === JSON.stringify(EXPECTED_TOOLS),
    `${names.length} tools: ${names.join(', ')}`,
  )

  const status = await call('sc_status')
  check(
    'sc_status without SC reports off and does not boot',
    status.sessionState === 'off',
    JSON.stringify(status),
  )

  await synthWithScOff()

  const boot = await call('sc_boot')
  check(
    'sc_boot reaches ready (headless)',
    boot.mode === 'headless' && boot.sessionState === 'ready',
    JSON.stringify(boot).slice(0, 120),
  )

  const evalResult = await call('sc_eval', { code: '1 + 1' })
  check(
    'sc_eval 1+1 → 2',
    evalResult.ok === true && evalResult.result === '2',
    JSON.stringify(evalResult),
  )

  const bad = await call('sc_eval', { code: '1 +' })
  check('sc_eval surfaces syntax errors', bad.ok === false, JSON.stringify(bad).slice(0, 120))

  const capture = await call('sc_play_and_capture', {
    code: '{ SinOsc.ar(440, 0, 0.3) ! 2 }.play',
    seconds: 2,
  })
  const rmsDb = capture.recording?.analysis?.rmsDb
  const f0 = capture.recording?.analysis?.f0Hz
  check(
    'sc_play_and_capture hears the tone',
    typeof rmsDb === 'number' && rmsDb > -40,
    `rms ${rmsDb} dB`,
  )
  check('analysis pitch ≈ 440 Hz', typeof f0 === 'number' && Math.abs(f0 - 440) < 5, `f0 ${f0}`)

  await synthWithSc()

  const log = await call('sc_post_log', { lines: 50 })
  check(
    'sc_post_log returns lines',
    Array.isArray(log.lines) && log.lines.length > 0,
    `${log.lines?.length} lines`,
  )

  const appState = await call('app_get_state')
  check(
    'app_get_state fails cleanly without the app',
    typeof appState.error === 'string' && appState.error.includes('APP_NOT_RUNNING'),
  )

  const quit = await call('sc_quit')
  check('sc_quit shuts headless down', quit.sessionState === 'off', JSON.stringify(quit))
} catch (err) {
  check('smoke ran to the end', false, err instanceof Error ? err.message : String(err))
} finally {
  await client.close()
  const userStoreAfter = userStoreStat()
  check(
    "the user's real state.json / presets.json are untouched",
    JSON.stringify(userStoreAfter) === JSON.stringify(userStoreBefore),
    userStoreAfter.join('; '),
  )
  await rm(supportDir, { recursive: true, force: true })
  await rm(fixtureDir, { recursive: true, force: true })
}

console.log(failures === 0 ? '[smoke] ALL GREEN' : `[smoke] ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)

/** Engine choice, knobs and presets need no SC — and must not boot it. */
async function synthWithScOff() {
  const listed = await call('synth_list_engines')
  check(
    'synth_list_engines lists the 7 engines with SC off',
    JSON.stringify(listed.engines?.map((engine) => engine.id)) === JSON.stringify(ENGINES),
    `active ${listed.activeEngine}`,
  )

  const selected = await call('synth_select_engine', { engine: 'fm' })
  check(
    'synth_select_engine fm',
    selected.activeEngine === 'fm',
    JSON.stringify(selected).slice(0, 100),
  )

  const set = await call('synth_set_params', { params: { 'fm.index': 25, 'fm.ratio': 2 } })
  check(
    'synth_set_params clamps fm.index to its range and reports what it stored',
    set.applied?.['fm.index'] === 20 && set.applied?.['fm.ratio'] === 2,
    JSON.stringify(set.applied),
  )

  const badSet = await call('synth_set_params', { params: { 'fm.index': 3, 'fm.nope': 1 } })
  check(
    'synth_set_params with one unknown key fails and changes nothing',
    typeof badSet.error === 'string',
    badSet.error,
  )

  const saved = await call('synth_presets', { action: 'save', engine: 'fm', name: 'Smoke Keep' })
  check(
    'synth_presets save makes a user preset',
    saved.user?.includes('Smoke Keep') && saved.current?.name === 'Smoke Keep',
    JSON.stringify(saved.current),
  )
  const init = await call('synth_presets', { action: 'init', engine: 'fm' })
  const loaded = await call('synth_presets', { action: 'load', engine: 'fm', name: 'Smoke Keep' })
  check(
    'synth_presets init resets fm, load brings the preset back',
    init.params?.index === 2 && loaded.params?.index === 20,
    `init index ${init.params?.index}, loaded index ${loaded.params?.index}`,
  )

  // The store is the app's (shared dir, merged writes): the preset reached presets.json there.
  let onDisk = null
  for (let attempt = 0; attempt < 40 && !onDisk?.includes('Smoke Keep'); attempt++) {
    onDisk = await readFile(join(supportDir, 'presets.json'), 'utf8').catch(() => null)
    if (!onDisk?.includes('Smoke Keep')) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  check(
    'the user preset is in presets.json in the (hermetic) support dir',
    onDisk?.includes('Smoke Keep') === true,
  )
  const deleted = await call('synth_presets', {
    action: 'delete',
    engine: 'fm',
    name: 'Smoke Keep',
  })
  check('synth_presets delete removes it', deleted.user?.length === 0, JSON.stringify(deleted.user))

  const still = await call('sc_status')
  check('none of that booted SC', still.sessionState === 'off', JSON.stringify(still))
}

/** Every engine played through the tools, and heard. */
async function synthWithSc() {
  await call('synth_presets', { action: 'init', engine: 'fm' })
  for (const engine of ENGINES) {
    const played = await call('synth_play_notes', {
      engine,
      notes: [{ note: 'A3', duration: 1, velocity: VELOCITY }],
      capture: true,
    })
    const analysis = played.recording?.analysis
    check(
      `synth_play_notes ${engine}: A3 heard`,
      played.engine === engine &&
        analysis?.peakDb > AUDIBLE_PEAK_DB &&
        analysis?.rmsDb > AUDIBLE_RMS_DB &&
        analysis?.silent === false,
      played.error ??
        `rms ${analysis?.rmsDb?.toFixed(1)} dB, peak ${analysis?.peakDb?.toFixed(1)} dB, f0 ${analysis?.f0Hz?.toFixed?.(1)} Hz, centroid ${analysis?.spectrum?.centroidHz?.toFixed?.(0)} Hz`,
    )
    if (engine === 'subtractive') {
      check(
        'synth_play_notes capture carries the spectral summary',
        typeof analysis?.spectrum?.centroidHz === 'number',
      )
    }
  }

  // A sample loaded through the tool plays at pitch: a 220 Hz sine, root A3.
  const fixture = join(fixtureDir, 'sine-220.wav')
  await writeFile(fixture, sineWav({ freq: 220, seconds: 2, amp: 0.4 }))
  const loaded = await call('synth_load_sample', { path: fixture, engine: 'sampler' })
  check(
    'synth_load_sample loads a WAV into the sampler (a copy in the audio dir)',
    loaded.sample?.name === 'sine-220.wav' && loaded.sample?.isDefault === false,
    loaded.error ?? `${loaded.sample?.frames} frames`,
  )
  await call('synth_set_params', { params: { 'sampler.root': 57 } })
  for (const [note, hz] of [
    ['A3', 220],
    ['A4', 440],
  ]) {
    const played = await call('synth_play_notes', {
      engine: 'sampler',
      notes: [{ note, duration: 0.8, velocity: VELOCITY }],
      capture: true,
    })
    const f0 = played.recording?.analysis?.f0Hz
    check(`the loaded sample at ${note} plays ${hz} Hz (±3%)`, near(f0, hz, 0.03), `f0 ${f0}`)
  }

  const text = join(fixtureDir, 'not-audio.wav')
  await writeFile(text, 'this is not a sound file\n')
  const refused = await call('synth_load_sample', { path: text, engine: 'sampler' })
  const after = await call('synth_play_notes', {
    engine: 'sampler',
    notes: [{ note: 'A3', duration: 0.6, velocity: VELOCITY }],
    capture: true,
  })
  check(
    'a bad file is refused and the loaded sample still plays',
    typeof refused.error === 'string' && near(after.recording?.analysis?.f0Hz, 220, 0.03),
    `${refused.error}; f0 after ${after.recording?.analysis?.f0Hz}`,
  )
}
