#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
/**
 * End-to-end smoke test: spawns the MCP server over stdio exactly the way
 * Claude Code does, then drives the headless loop: status → boot → eval →
 * play-and-capture → analyze → the synth_* engine tools → quit. Exits
 * non-zero on any failed expectation.
 *
 * Every engine (#32): synth_select_engine, then synth_play_notes with no
 * engine argument and a capture — heard above measured floors, at its own
 * pitch where it has one — then each of its factory presets loaded through
 * synth_presets (params checked against the catalog) and heard. Then a sample
 * loaded and played at pitch, and bad loads (relative path, non-sample
 * engine, not audio, missing file) refused with the current sample playing on.
 *
 * Hermetic: the server runs with USYN_APP_SUPPORT_DIR set to a fresh temp
 * dir, so it never relays to the user's running app, and its run dir,
 * recordings, sample copies, engine state and presets all stay in that dir —
 * the user's own state.json / presets.json are checked unchanged at the end.
 *
 * Sound: on BlackHole 16ch only (#65, 65.7), never the speakers: the MCP
 * server gets USYN_TEST_AUDIO_DEVICE (headless pins it), the run fails fast
 * without BlackHole (brew install blackhole-16ch), and the device guard
 * (scripts/lib/test-audio-device.mjs) checks, while SC is up, that every
 * scsynth under the hermetic dir was started with `-H BlackHole 16ch`.
 *
 * Run: npm run build && npm run smoke
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { decodeWav, defaultAppSupportDir, envelopeOnsets, sineWav } from '@usyn/sc-core'
import { defaultParams, getEngine, presetParams } from '@usyn/sc-core/engines'
// Not on a package entry: the smoke reads the built defs straight from dist.
import {
  engineSynthDefs,
  insertSynthDefs,
  MAX_SYNTHDEF_BYTES,
  modulationSynthDefs,
  returnSynthDefs,
} from '../packages/sc-core/dist/engines/synthdefs.js'
import { metronomeSynthDefs } from '../packages/sc-core/dist/perform/metronome-def.js'
import {
  checkRunOnTestDevice,
  requireTestAudioDeviceInstalled,
  TEST_AUDIO_DEVICE_ENV,
  TEST_AUDIO_DEVICE_NAME,
} from './lib/test-audio-device.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
let failures = 0

const EXPECTED_TOOLS = [
  'app_get_state',
  'app_set_params',
  'bench_capture',
  'bench_edit',
  'bench_levels',
  'bench_state',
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
  'synth_clock',
  'synth_list_engines',
  'synth_load_sample',
  'synth_mix',
  'synth_mod',
  'synth_note',
  'synth_perform',
  'synth_play_notes',
  'synth_presets',
  'synth_randomize',
  'synth_select_engine',
  'synth_seq',
  'synth_set_params',
  'synth_variations',
]
const ENGINES = [
  'subtractive',
  'fm',
  'wavetable',
  'additive',
  'sampler',
  'granular',
  'physical',
  'vowel',
  'drum',
  'organ',
  'fm4',
]
const VELOCITY = 60
const NOTE_SECONDS = 1
/** f0 (the analysis' autocorrelation estimate) within ±3% of the expected period. */
const F0_TOLERANCE = 0.03
/**
 * Harmonicity against the expected f0 (sc_analyze_wav on the capture). Every
 * pitched default measured ≥ 0.982; white noise reads ≈ 0.2 at 220 Hz and
 * ≈ 0.43 at 110 Hz (spectrum.ts), so 0.9 separates a tone at the right pitch
 * from noise, a wrong note or the previous engine's tail with room to spare.
 */
const MIN_HARMONICITY = 0.9
/**
 * Each engine's default patch: one 1 s note at velocity 60, played on the
 * active engine, and what its capture must show. Each pitched engine has its
 * own note, so a capture can't pass on the last engine's release tail.
 *
 * Measured over three headless runs on SC 3.14.1 (worst value per column):
 *
 * | engine      | note | peak dB | RMS dB | silent frames | f0 Hz | harmonicity |
 * |-------------|------|---------|--------|---------------|-------|-------------|
 * | subtractive | A3   | −22.1   | −36.6  | 0.230         | 110.1 | 0.996       |
 * | fm          | C4   | −23.2   | −34.1  | 0.233         | 262.3 | 0.997       |
 * | wavetable   | E4   | −20.3   | −31.8  | 0.239         | 328.8 | 0.999       |
 * | additive    | G3   | −25.7   | −35.4  | 0.230         | 195.9 | 0.999       |
 * | sampler     | A3   | −22.7   | −36.4  | 0.219         | (speech sample)     |
 * | granular    | A3   | −28.0   | −45.1  | 0.376         | (speech sample)     |
 * | physical    | D4   | −22.4   | −47.8  | 0.670         | 294.5 | 0.982       |
 * | vowel       | F3   | −21.8   | −34.8  | 0.200         | 174.5 | 0.995       |
 *
 * Thresholds: peak and RMS 12 dB under the worst (silence is −∞, and a missing
 * voice reads below −80); silent frames 0.15 over the worst (the plucked
 * string is mostly release tail: 0.6 s active in a 1.75 s clip). Subtractive's
 * default carries a sub-octave pulse (sub 0.3), so its period — the f0 it
 * must show — is an octave under the A3 it plays.
 */
const SIGNATURES = {
  subtractive: { note: 'A3', hz: 110, minPeakDb: -34, minRmsDb: -49, maxSilent: 0.4 },
  fm: { note: 'C4', hz: 261.63, minPeakDb: -35, minRmsDb: -46, maxSilent: 0.4 },
  wavetable: { note: 'E4', hz: 329.63, minPeakDb: -32, minRmsDb: -44, maxSilent: 0.4 },
  additive: { note: 'G3', hz: 196, minPeakDb: -38, minRmsDb: -47, maxSilent: 0.4 },
  sampler: { note: 'A3', hz: null, minPeakDb: -35, minRmsDb: -49, maxSilent: 0.4 },
  granular: { note: 'A3', hz: null, minPeakDb: -40, minRmsDb: -57, maxSilent: 0.53 },
  physical: { note: 'D4', hz: 293.66, minPeakDb: -34, minRmsDb: -60, maxSilent: 0.85 },
  vowel: { note: 'F3', hz: 174.61, minPeakDb: -34, minRmsDb: -47, maxSilent: 0.4 },
  // Kit: C is the kick, a one-shot (no pitch asked of it).
  drum: { note: 'C3', hz: null, minPeakDb: -40, minRmsDb: -62, maxSilent: 0.95 },
  // 88 8000 000: the 16' bar puts the period an octave under the A3 it plays.
  organ: { note: 'A3', hz: 110, minPeakDb: -40, minRmsDb: -50, maxSilent: 0.4 },
  fm4: { note: 'C4', hz: 261.63, minPeakDb: -38, minRmsDb: -48, maxSilent: 0.4 },
}
/**
 * Every factory preset (three per engine), on its engine's note. Worst measured: peak
 * −30.4 dB (granular Stutter), RMS −49.3 dB (physical Nylon Pluck), silent
 * frames 0.826 (wavetable Digital Pluck: 0.27 s of sound in a 1.75 s clip).
 * One floor for all: 12 dB under on level, and not all silent frames (a
 * silent clip reads 1.0).
 */
const PRESET_FLOOR = { minPeakDb: -42, minRmsDb: -62, maxSilent: 0.95 }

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

const fixed = (value, digits = 1) =>
  typeof value === 'number' ? value.toFixed(digits) : String(value)

/** Same keys, same numbers. */
function sameValues(actual, expected) {
  if (!actual || typeof actual !== 'object') return false
  const keys = Object.keys(expected)
  return (
    Object.keys(actual).length === keys.length && keys.every((key) => actual[key] === expected[key])
  )
}

/** A capture that clears a floor: peak, RMS, not silent, not mostly silent frames. */
function audible(analysis, floor) {
  return (
    analysis?.silent === false &&
    analysis.peakDb > floor.minPeakDb &&
    analysis.rmsDb > floor.minRmsDb &&
    analysis.spectrum?.silentFrameFraction <= floor.maxSilent
  )
}

function describe(analysis) {
  const spectrum = analysis?.spectrum
  return `peak ${fixed(analysis?.peakDb)} dB, rms ${fixed(analysis?.rmsDb)} dB, f0 ${fixed(analysis?.f0Hz)} Hz, silent frames ${fixed(spectrum?.silentFrameFraction, 3)}, active ${fixed(spectrum?.activeDurationSec, 2)} s, centroid ${fixed(spectrum?.centroidHz, 0)} Hz`
}

/** One captured note on the ACTIVE engine: no `engine` argument, so the select routes it. */
const playActive = (note) =>
  call('synth_play_notes', {
    notes: [{ note, duration: NOTE_SECONDS, velocity: VELOCITY }],
    capture: true,
  })

/** The user's real engine files: mtime + size, or null when absent. */
function userStoreStat() {
  return ['state.json', 'presets.json'].map((name) => {
    const path = join(defaultAppSupportDir(), name)
    if (!existsSync(path)) return `${name}: absent`
    const { mtimeMs, size } = statSync(path)
    return `${name}: ${mtimeMs} ${size}`
  })
}

// Before anything boots: no BlackHole 16ch, no run (#65, 65.7).
try {
  await requireTestAudioDeviceInstalled()
} catch (err) {
  console.error(`[smoke] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

const userStoreBefore = userStoreStat()
const supportDir = await mkdtemp(join(tmpdir(), 'usyn-mcp-smoke-'))
const fixtureDir = await mkdtemp(join(tmpdir(), 'usyn-mcp-smoke-fixtures-'))
console.log(`[smoke] hermetic support dir ${supportDir}`)

const transport = new StdioClientTransport({
  command: 'node',
  args: [join(repoRoot, 'packages/mcp/dist/index.js')],
  // Test-only: headless SC boots pinned to BlackHole 16ch (packages/mcp/src/headless.ts).
  env: { USYN_APP_SUPPORT_DIR: supportDir, [TEST_AUDIO_DEVICE_ENV]: TEST_AUDIO_DEVICE_NAME },
  stderr: 'inherit',
})
const client = new Client({ name: 'usyn-smoke', version: '0.0.0' })
await client.connect(transport)

const call = async (name, args = {}) => payload(await client.callTool({ name, arguments: args }))

/** The device guard, while SC is up: every scsynth under the hermetic dir on BlackHole 16ch alone. */
async function checkDevice(when) {
  const guard = await checkRunOnTestDevice(supportDir)
  check(
    `device guard (${when}): scsynth runs on -H ${TEST_AUDIO_DEVICE_NAME}`,
    guard.ok,
    guard.detail,
  )
}

try {
  const tools = await client.listTools()
  const names = tools.tools.map((tool) => tool.name).sort()
  check(
    `tool list is the sc_*, app_* and synth_* surface (exactly these ${EXPECTED_TOOLS.length})`,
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
  await mixWithScOff()
  await benchWithScOff()
  await seqWithScOff()

  const boot = await call('sc_boot')
  check(
    'sc_boot reaches ready (headless)',
    boot.mode === 'headless' && boot.sessionState === 'ready',
    JSON.stringify(boot).slice(0, 120),
  )
  await checkDevice('after sc_boot')

  const evalResult = await call('sc_eval', { code: '1 + 1' })
  check(
    'sc_eval 1+1 → 2',
    evalResult.ok === true && evalResult.result === '2',
    JSON.stringify(evalResult),
  )

  const bad = await call('sc_eval', { code: '1 +' })
  check('sc_eval surfaces syntax errors', bad.ok === false, JSON.stringify(bad).slice(0, 120))

  await synthDefSizes()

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
  await headlessArp()
  await mixWithSc()
  await benchWithSc()
  await benchRecordWithSc()
  await benchInputWithSc()
  await seqWithSc()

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

  await checkDevice('before sc_quit')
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

/**
 * Every engine, insert, return and modulation SynthDef's compiled size, printed: at
 * MAX_SYNTHDEF_BYTES or over, the session's installer refuses the def
 * (synthdefs.ts). Additive sits closest to the limit, and the glide preamble
 * (#53) grows every engine def; the inserts (#90) are small.
 */
async function synthDefSizes() {
  for (const def of [
    ...engineSynthDefs(),
    ...insertSynthDefs(),
    ...returnSynthDefs(),
    ...modulationSynthDefs(),
    ...metronomeSynthDefs(),
  ]) {
    const size = await call('sc_eval', { code: `(${def.code}).asBytes.size` })
    const bytes = Number(size.result)
    check(
      `SynthDef ${def.name} is ${bytes} bytes (limit ${MAX_SYNTHDEF_BYTES})`,
      size.ok === true && Number.isInteger(bytes) && bytes < MAX_SYNTHDEF_BYTES,
      size.ok === true
        ? `${MAX_SYNTHDEF_BYTES - bytes} to spare`
        : JSON.stringify(size).slice(0, 120),
    )
  }
}

/** Engine choice, knobs and presets need no SC — and must not boot it. */
async function synthWithScOff() {
  const listed = await call('synth_list_engines')
  check(
    'synth_list_engines lists every engine with SC off',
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

  // A roll (#142): seeded, so it repeats; back restores; nothing boots for it. A mutate moves
  // each knob from where it is, so the same seed giving the same values proves back restored them.
  const mutate = { mode: 'mutate', engine: 'fm', seed: 4242, spread: 0.3 }
  const rollOne = await call('synth_randomize', mutate)
  const rollBack = await call('synth_randomize', { mode: 'back', engine: 'fm' })
  const rollTwo = await call('synth_randomize', mutate)
  const movedIds = Object.keys(rollOne.moved ?? {})
  check(
    'synth_randomize: a seeded roll moves knobs, back puts them back, and the same seed then rolls the same',
    movedIds.length > 2 &&
      rollOne.seed === 4242 &&
      movedIds.every((id) => rollBack.params?.[id] !== rollOne.params?.[id]) &&
      rollBack.canGoBack === false &&
      JSON.stringify(rollTwo.moved) === JSON.stringify(rollOne.moved),
    `moved ${JSON.stringify(rollOne.moved)}; back ${JSON.stringify(rollBack.params)}; again ${JSON.stringify(rollTwo.moved)}`,
  )
  await call('synth_randomize', { mode: 'back', engine: 'fm' })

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

  // Loads that can't happen are refused before SC boots.
  const relative = await call('synth_load_sample', { path: 'sine.wav', engine: 'sampler' })
  check(
    'synth_load_sample with a relative path is an error',
    typeof relative.error === 'string' && relative.error.includes('absolute'),
    relative.error,
  )
  const notSampleEngine = await call('synth_load_sample', {
    path: join(fixtureDir, 'sine.wav'),
    engine: 'fm',
  })
  check(
    'synth_load_sample into a non-sample engine (fm) is an error',
    typeof notSampleEngine.error === 'string' && notSampleEngine.error.includes('samples'),
    notSampleEngine.error,
  )

  // The performance layer (#58) needs no SC either.
  const perform = await call('synth_perform', {
    action: 'set',
    engine: 'fm',
    performance: {
      // The arp pattern (#135) rides the arp's settings: a whole row, accent optional per cell.
      arp: {
        on: true,
        division: '1/8t',
        pattern: [{ kind: 'play', accent: true }, { kind: 'rest' }, { kind: 'tie' }],
      },
      voiceMode: 'mono',
    },
    transpose: 2,
  })
  const performGet = await call('synth_perform', { action: 'get', engine: 'fm' })
  const badRow = await call('synth_perform', {
    action: 'set',
    engine: 'fm',
    performance: { arp: { pattern: [{ kind: 'slide' }] } },
  })
  const badPerform = await call('synth_perform', {
    action: 'set',
    engine: 'fm',
    performance: { arp: { octaves: 9 } },
    transpose: 5,
  })
  const afterBad = await call('synth_perform', { action: 'get', engine: 'fm' })
  check(
    'synth_perform sets part of fm’s block, its arp pattern as a whole row, and the transpose; a bad set changes nothing',
    perform.engine === 'fm' &&
      performGet.performance?.arp?.on === true &&
      performGet.performance?.arp?.division === '1/8t' &&
      JSON.stringify(performGet.performance?.arp?.pattern) ===
        JSON.stringify([
          { kind: 'play', accent: true },
          { kind: 'rest', accent: false },
          { kind: 'tie', accent: false },
        ]) &&
      (typeof badRow.error === 'string' || /error/i.test(badRow.raw ?? '')) &&
      afterBad.performance?.arp?.pattern?.length === 3 &&
      performGet.performance?.voiceMode === 'mono' &&
      performGet.transpose === 2 &&
      // Refused by the tool's own schema (the SDK's plain-text error) or by the rack.
      (typeof badPerform.error === 'string' || /error/i.test(badPerform.raw ?? '')) &&
      afterBad.transpose === 2,
    `${perform.error ?? JSON.stringify(performGet).slice(0, 160)}; bad: ${JSON.stringify(badPerform).slice(0, 120)}`,
  )
  await call('synth_perform', {
    action: 'set',
    engine: 'fm',
    performance: { arp: { on: false, division: '1/16', pattern: [] }, voiceMode: 'poly' },
    transpose: 0,
  })
  const clock = await call('synth_clock', { action: 'set', bpm: 96 })
  const midi = await call('synth_clock', { action: 'set', source: 'midi' })
  check(
    'synth_clock sets the internal tempo; MIDI clock is refused headless (no MIDI input)',
    clock.bpm === 96 && clock.source === 'internal' && /MIDI/.test(midi.error ?? ''),
    `${JSON.stringify(clock)}; ${midi.error}`,
  )

  const still = await call('sc_status')
  check('none of that booted SC', still.sessionState === 'off', JSON.stringify(still))
}

/**
 * The arp headless (#58, 50.8): synth_perform turns it on, synth_note holds a
 * C-E-G chord as live notes (they pass the note pipeline; a phrase would not),
 * and a 2 s sc_record hears the steps on the internal clock — up, 1/16 at
 * 120 BPM, 2 octaves: an onset every 125 ms. A plain saw pluck through a
 * low-pass (arp.integration.test.ts) keeps every onset clean. Sound: short
 * plucks at velocity 40 and −20 dB, about 2 s.
 */
async function headlessArp() {
  const STEP_MS = 125
  const PLUCK = {
    shape: 0,
    detune: 0,
    sub: 0,
    noise: 0,
    cutoff: 1500,
    res: 0.1,
    envAmt: 0,
    keyTrack: 0,
    attack: 0.002,
    decay: 0.02,
    sustain: 1,
    release: 0.01,
    level: -20,
  }
  await call('synth_select_engine', { engine: 'subtractive' })
  await call('synth_presets', { action: 'init' })
  await call('synth_set_params', { engine: 'subtractive', params: PLUCK })
  const clock = await call('synth_clock', { action: 'set', bpm: 120 })
  const perform = await call('synth_perform', {
    action: 'set',
    performance: { arp: { on: true, mode: 'up', octaves: 2, division: '1/16', gate: 0.5 } },
  })
  try {
    const held = await call('synth_note', { action: 'on', notes: ['C4', 'E4', 'G4'], velocity: 40 })
    const recording = await call('sc_record', { seconds: 2, name: 'smoke-headless-arp' })
    const released = await call('synth_note', { action: 'release' })
    const wav = recording.path ? decodeWav(new Uint8Array(await readFile(recording.path))) : null
    // The recording starts with a step already sounding: an onset in its first
    // 20 ms is the clip's start, not a step's.
    const onsets = wav ? envelopeOnsets(wav).filter((t) => t > 0.02) : []
    const spacings = onsets.slice(1).map((t, k) => (t - onsets[k]) * 1000)
    const worst = Math.max(...spacings.map((ms) => Math.abs(ms - STEP_MS)))
    check(
      'headless arp: synth_perform arp on (up, 1/16, 2 octaves) + synth_note C-E-G → onsets every 125 ms (±2 ms) on the internal clock',
      clock.bpm === 120 &&
        perform.performance?.arp?.on === true &&
        held.notes?.join() === '60,64,67' &&
        released.action === 'release' &&
        onsets.length >= 12 &&
        worst < 2,
      recording.error ??
        `${onsets.length} onsets, spacing (ms) ${spacings.map((ms) => ms.toFixed(2)).join(' ')}`,
    )
  } finally {
    await call('synth_note', { action: 'release' })
    await call('synth_perform', { action: 'set', performance: { arp: { on: false } } })
    await call('synth_presets', { action: 'init' })
  }
}

const KICK = { note: 36, velocity: 110, gate: 0.5 }
/** One kick on each beat of a default 16-step 1/16 track: four on the floor. */
const FOUR_ON_THE_FLOOR = [0, 4, 8, 12].map((index) => ({
  op: 'step',
  engine: 'drum',
  index,
  notes: [KICK],
}))

/**
 * synth_seq with SC off (#136): the state reads, the steps and the mutes write
 * the headless rack's pattern, a bad part refuses the whole request (the good
 * part beside it never lands) and a play without SC is refused rather than
 * booting nothing and sounding nothing. None of it boots SC.
 */
async function seqWithScOff() {
  const read = await call('synth_seq')
  check(
    'synth_seq with no arguments answers the stopped state with SC off: 16 empty slots, nothing muted, no position',
    read.mode === 'headless' &&
      read.playing === false &&
      read.current === 0 &&
      read.queued === null &&
      read.position === null &&
      read.slots?.length === 16 &&
      read.slots.every((slot) => slot.empty === true) &&
      ENGINES.every((engine) => read.mutes?.[engine] === false),
    read.error ?? JSON.stringify(read).slice(0, 160),
  )

  const written = await call('synth_seq', { steps: FOUR_ON_THE_FLOOR, mutes: { fm: true } })
  check(
    'synth_seq writes four on the floor on the Drum and mutes the FM track, answering with the state after',
    written.slots?.[0]?.empty === false &&
      written.mutes?.fm === true &&
      [0, 4, 8, 12].every(
        (i) => written.pattern?.tracks?.drum?.steps?.[i]?.notes?.[0]?.note === 36,
      ) &&
      written.pattern.tracks.drum.steps[1]?.notes?.length === 0,
    written.error ?? JSON.stringify(written).slice(0, 160),
  )

  const badNote = await call('synth_seq', {
    mutes: { drum: true },
    steps: [{ op: 'step', engine: 'drum', index: 1, notes: [{ ...KICK, note: 200 }] }],
  })
  const unknownSet = await call('synth_seq', { mutes: { drum: true }, set: { load: 'nothing' } })
  const after = await call('synth_seq', { pattern: 0 })
  check(
    'synth_seq refuses a note past 127 and an unknown set whole: the Drum mute beside each never lands, the pattern stays as written',
    // Refused by the tool's own schema (the SDK's plain-text error) or by the rack.
    (typeof badNote.error === 'string' || /error/i.test(badNote.raw ?? '')) &&
      typeof unknownSet.error === 'string' &&
      after.mutes?.drum === false &&
      after.read?.slot === 0 &&
      after.read.pattern.tracks.drum.steps[12]?.notes?.[0]?.note === 36 &&
      after.read.pattern.tracks.drum.steps[1]?.notes?.length === 0,
    JSON.stringify([badNote.error, unknownSet.error, after.mutes?.drum]).slice(0, 200),
  )
  // Back to an empty bank with nothing muted, for the sound check after the boot.
  await call('synth_seq', { mutes: { fm: false }, steps: [{ op: 'clearPattern' }] })

  const still = await call('sc_status')
  check(
    'none of the sequencer reads and writes booted SC',
    still.sessionState === 'off',
    JSON.stringify(still),
  )
}

/**
 * The sequencer heard (#136): synth_seq plays four on the floor on the Drum at
 * 120 BPM, a 2 s sc_record hears a kick every 500 ms, the state's position
 * moves while it plays, a mute on the Drum track silences the steps and a
 * stop ends it. Sound: kicks for about 5 s.
 */
async function seqWithSc() {
  const BEAT_MS = 500
  await call('synth_clock', { action: 'set', bpm: 120 })
  try {
    const started = await call('synth_seq', {
      steps: FOUR_ON_THE_FLOOR,
      transport: { play: true },
    })
    const recording = await call('sc_record', { seconds: 2, name: 'smoke-seq-floor' })
    const moved = await call('synth_seq')
    const wav = recording.path ? decodeWav(new Uint8Array(await readFile(recording.path))) : null
    const onsets = wav ? envelopeOnsets(wav).filter((t) => t > 0.02) : []
    const spacings = onsets.slice(1).map((t, k) => (t - onsets[k]) * 1000)
    const worst = Math.max(...spacings.map((ms) => Math.abs(ms - BEAT_MS)))
    check(
      'synth_seq play: four on the floor on the Drum at 120 BPM → a kick every 500 ms (±10 ms), the state playing with a position',
      started.playing === true &&
        moved.playing === true &&
        typeof moved.position?.bar === 'number' &&
        moved.position.bar >= 1 &&
        onsets.length >= 3 &&
        worst < 10,
      recording.error ??
        `${onsets.length} onsets, spacing (ms) ${spacings.map((ms) => ms.toFixed(1)).join(' ')}`,
    )

    await call('synth_seq', { mutes: { drum: true } })
    const muted = await call('sc_record', { seconds: 1, name: 'smoke-seq-muted' })
    const mutedWav = muted.path ? decodeWav(new Uint8Array(await readFile(muted.path))) : null
    const mutedOnsets = mutedWav ? envelopeOnsets(mutedWav).filter((t) => t > 0.3) : []
    check(
      'synth_seq mutes the Drum track: its steps stop sounding while the transport runs',
      muted.error === undefined && mutedOnsets.length === 0,
      muted.error ?? `${mutedOnsets.length} onsets after the first 0.3 s`,
    )

    const stopped = await call('synth_seq', { transport: { stop: true } })
    check(
      'synth_seq stop ends the transport; the position is gone',
      stopped.playing === false && stopped.position === null,
      JSON.stringify(stopped).slice(0, 160),
    )
  } finally {
    await call('synth_seq', {
      transport: { stop: true },
      mutes: { drum: false },
      steps: [{ op: 'clearPattern' }],
    }).catch(() => {})
  }
}

/**
 * The mix and the modulation over the MCP with SC off (#95): synth_mix and
 * synth_mod read and patch the headless rack's holders; a bad field refuses
 * the whole set.
 */
/** The Bench (#233) with SC off: a patch is built through the tools and boots nothing. */
async function benchWithScOff() {
  const built = await call('bench_edit', {
    commands: [
      { op: 'add', type: 'gen', params: { freq: 220, level: 0.05 } },
      { op: 'add', type: 'comb', params: { pitch: 57, mix: 0.5 } },
      { op: 'add', type: 'agitate', params: { rate: 4 } },
      { op: 'connect', from: 'm3', to: { module: 'p2', param: 'pitch' }, depth: 0.1 },
      // Silent until its own clause: it would sound under every capture from the boot on.
      { op: 'level', level: 0 },
    ],
  })
  // Patch files (#234): saved by name, cleared, opened again; a name is never a path.
  const filed = await call('bench_edit', {
    commands: [
      { op: 'save', name: 'Smoke patch' },
      { op: 'load', patch: {} },
      { op: 'open', name: 'Smoke patch' },
    ],
  })
  const escaped = await call('bench_edit', { commands: [{ op: 'save', name: '../escape' }] })
  check(
    'bench_edit saves the patch by name, clears it and opens it again; a path for a name is refused',
    filed.name === 'Smoke patch' &&
      JSON.stringify(filed.patches) === JSON.stringify(['Smoke patch']) &&
      JSON.stringify(filed.patch) === JSON.stringify(built.patch) &&
      typeof (escaped.error ?? escaped.raw) === 'string',
    `name ${filed.name}, patches ${JSON.stringify(filed.patches)}, refused ${JSON.stringify(escaped).slice(0, 100)}`,
  )
  const state = await call('bench_state')
  const refused = await call('bench_edit', { commands: [{ op: 'set', id: 'p9', params: {} }] })
  const status = await call('sc_status')
  check(
    'bench_edit builds a gen → comb patch with a modulator connected, SC off; bench_state reads it back; an unknown id is refused; nothing booted',
    built.mode === 'headless' &&
      JSON.stringify(built.ids) === JSON.stringify(['p1', 'p2', 'm3', 'c4', null]) &&
      state.patch?.processors?.length === 2 &&
      state.patch?.connections?.length === 1 &&
      typeof (refused.error ?? refused.raw) === 'string' &&
      status.sessionState === 'off',
    `ids ${JSON.stringify(built.ids)}, refused ${JSON.stringify(refused).slice(0, 120)}, session ${status.sessionState}`,
  )
}

/** An engine sent into the Bench (#237): heard through the empty chain, and nowhere else at 1. */
async function benchInputWithSc() {
  await call('synth_select_engine', { engine: 'subtractive' })
  await call('synth_presets', { action: 'init' })
  try {
    const dry = await playActive('A3')
    const set = await call('synth_mix', { action: 'set', strips: { subtractive: { toBench: 1 } } })
    const through = await playActive('A3')
    await call('bench_edit', { commands: [{ op: 'level', level: 0 }] })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const muted = await playActive('A3')
    const dryRms = dry.recording?.analysis?.rmsDb
    const throughRms = through.recording?.analysis?.rmsDb
    const mutedRms = muted.recording?.analysis?.rmsDb
    check(
      'synth_mix toBench 1 → the engine is heard through the empty Bench at the same level (±3 dB), and the Bench level at 0 takes it 40+ dB down',
      set.strips?.subtractive?.toBench === 1 &&
        Math.abs(throughRms - dryRms) <= 3 &&
        (muted.recording?.analysis?.silent === true || dryRms - mutedRms >= 40),
      `${set.error ?? ''}dry ${fixed(dryRms)} dB, through ${fixed(throughRms)} dB, Bench at 0: ${fixed(mutedRms)} dB`,
    )
  } finally {
    await call('bench_edit', { commands: [{ op: 'level', level: 1 }] }).catch(() => {})
    await call('synth_mix', { action: 'set', strips: { subtractive: { toBench: 0 } } })
  }
}

/** A player fed by a recording (#242): it plays the generator back after the generator is gone. */
async function benchRecordWithSc() {
  try {
    const built = await call('bench_edit', {
      commands: [
        { op: 'load', patch: {} },
        { op: 'add', type: 'gen', params: { freq: 440, count: 1, spread: 0, level: 0.1 } },
        { op: 'add', type: 'play', params: { level: 1 } },
      ],
    })
    const [, gen, play] = built.ids ?? []
    const recorded = await call('bench_edit', {
      commands: [
        { op: 'record', id: play, seconds: 1 },
        { op: 'remove', id: gen },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const heard = await call('bench_capture', { seconds: 1 })
    const f0 = heard.analysis?.f0Hz
    check(
      'bench_edit record → the player plays the generator back after the generator is removed (≈440 Hz)',
      recorded.patch?.processors?.length === 1 &&
        heard.analysis?.silent === false &&
        typeof f0 === 'number' &&
        Math.abs(f0 - 440) < 10,
      `${recorded.error ?? heard.error ?? ''}f0 ${f0}, ${describe(heard.analysis)}`,
    )
  } finally {
    await call('bench_edit', { commands: [{ op: 'load', patch: {} }] }).catch(() => {})
  }
}

/** The Bench with SC up: the patch built with SC off sounds, and its level silences it. */
async function benchWithSc() {
  try {
    await call('bench_edit', { commands: [{ op: 'level', level: 1 }] })
    const heard = await call('bench_capture', { seconds: 1 })
    await call('bench_edit', { commands: [{ op: 'level', level: 0 }] })
    // The level glides: let it land before the capture that must be silent.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const muted = await call('bench_capture', { seconds: 1 })
    const drop = heard.analysis?.rmsDb - muted.analysis?.rmsDb
    check(
      'bench_capture hears the patch built with SC off; the Bench level at 0 takes it 40+ dB down',
      heard.analysis?.silent === false &&
        heard.analysis?.rmsDb > -60 &&
        (muted.analysis?.silent === true || drop >= 40),
      `${heard.error ?? ''}playing ${describe(heard.analysis)}; level 0: rms ${fixed(muted.analysis?.rmsDb)} dB`,
    )
  } finally {
    const cleared = await call('bench_edit', { commands: [{ op: 'load', patch: {} }] })
    check(
      'bench_edit load {} clears the Bench',
      cleared.patch?.processors?.length === 0 && cleared.patch?.connections?.length === 0,
      JSON.stringify(cleared).slice(0, 120),
    )
  }
}

async function mixWithScOff() {
  const mix = await call('synth_mix', { action: 'get' })
  check(
    'synth_mix get answers the default mix with SC off: every strip at unity, every slot empty, a flat master',
    mix.mode === 'headless' &&
      ENGINES.every(
        (engine) =>
          mix.strips?.[engine]?.levelDb === 0 &&
          mix.inserts?.[engine]?.length === 4 &&
          mix.inserts[engine].every((slot) => slot === null),
      ) &&
      mix.master?.compRatio === 1,
    mix.error ?? JSON.stringify(mix).slice(0, 160),
  )

  const set = await call('synth_mix', {
    action: 'set',
    strips: { fm: { levelDb: -6, sendReverb: 0.4 } },
    inserts: {
      fm: [
        { slot: 0, type: 'chorus', params: { rateHz: 0.3 } },
        { slot: 1, type: 'drive' },
        { slot: 2, type: 'eq', params: { mix: 0.25 } },
      ],
    },
    returns: { delay: { division: '1/4' } },
    master: { highDb: -3 },
  })
  check(
    'synth_mix set moves a strip, two insert slots, the delay return and the master section in one call',
    set.strips?.fm?.levelDb === -6 &&
      set.strips.fm.sendReverb === 0.4 &&
      set.inserts?.fm?.[0]?.type === 'chorus' &&
      set.inserts.fm[0].params?.rateHz === 0.3 &&
      set.inserts.fm[1]?.type === 'drive' &&
      set.returns?.delay?.division === '1/4' &&
      set.master?.highDb === -3,
    set.error ?? JSON.stringify(set).slice(0, 160),
  )

  // Every insert has the wrapper's dry/wet (#174): a drive at 1 (as it always sounded), the chorus at its 0.5.
  check(
    'synth_mix: every insert has a dry/wet mix — the drive at 1, the chorus at 0.5, the eq at the 0.25 set',
    set.inserts?.fm?.[1]?.params?.mix === 1 &&
      set.inserts.fm[0]?.params?.mix === 0.5 &&
      set.inserts.fm[2]?.params?.mix === 0.25,
    JSON.stringify(set.inserts?.fm?.map((slot) => slot?.params?.mix)),
  )

  // The resonator (#175): a fixed root, and its ratio sets a pick, stored as a whole index.
  const resonator = await call('synth_mix', {
    action: 'set',
    inserts: { fm: [{ slot: 3, type: 'resonator', params: { rootHz: 110, ratios: 2.6 } }] },
  })
  check(
    'synth_mix puts a resonator in a slot: its root as set, its ratio set rounded to a whole index, its mix at 1',
    resonator.inserts?.fm?.[3]?.type === 'resonator' &&
      resonator.inserts.fm[3].params?.rootHz === 110 &&
      resonator.inserts.fm[3].params.ratios === 3 &&
      resonator.inserts.fm[3].params.mix === 1,
    resonator.error ?? JSON.stringify(resonator.inserts?.fm?.[3]),
  )

  // Delta listen needs SC: refused whole with SC off, the strip beside it unmoved (#174).
  const delta = await call('synth_mix', {
    action: 'set',
    strips: { fm: { levelDb: 0 } },
    delta: { engine: 'fm', slot: 1 },
  })
  const afterDelta = await call('synth_mix', { action: 'get' })
  check(
    'synth_mix delta with SC off is refused whole: no delta, the strip beside it never moves',
    typeof delta.error === 'string' &&
      /SuperCollider/.test(delta.error) &&
      afterDelta.delta === null &&
      afterDelta.strips?.fm?.levelDb === -6,
    `${delta.error}; delta ${JSON.stringify(afterDelta.delta)}, fm level ${afterDelta.strips?.fm?.levelDb}`,
  )

  const bad = await call('synth_mix', {
    action: 'set',
    strips: { fm: { levelDb: 0 } },
    inserts: { fm: [{ slot: 1, params: { rateHz: 1 } }] },
  })
  const after = await call('synth_mix', { action: 'get' })
  check(
    'synth_mix with a param the insert lacks fails whole: the strip beside it never moves',
    typeof bad.error === 'string' && after.strips?.fm?.levelDb === -6,
    `${bad.error}; fm level after ${after.strips?.fm?.levelDb}`,
  )

  const cleared = await call('synth_mix', {
    action: 'set',
    strips: { fm: { levelDb: 0, sendReverb: 0 } },
    inserts: {
      fm: [
        { slot: 0, clear: true },
        { slot: 1, clear: true },
        { slot: 2, clear: true },
        { slot: 3, clear: true },
      ],
    },
    returns: { delay: { division: '1/8' } },
    master: { highDb: 0 },
  })
  check(
    'synth_mix clears the slots and puts the rest back',
    cleared.inserts?.fm?.every((slot) => slot === null) &&
      cleared.strips?.fm?.levelDb === 0 &&
      cleared.returns?.delay?.division === '1/8' &&
      cleared.master?.highDb === 0,
    cleared.error ?? JSON.stringify(cleared.inserts?.fm),
  )

  const mod = await call('synth_mod', { action: 'get' })
  check(
    'synth_mod get answers the default modulation with SC off: 4 LFOs, 8 macro knobs, no assignment',
    mod.mode === 'headless' &&
      mod.lfos?.length === 4 &&
      mod.macros?.length === 8 &&
      mod.assignments?.length === 0,
    mod.error ?? JSON.stringify(mod).slice(0, 160),
  )

  const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' }
  const modSet = await call('synth_mod', {
    action: 'set',
    lfos: [{ index: 0, shape: 'square', sync: '1/2' }],
    macros: [{ index: 0, value: 0.5 }],
    assign: [{ source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 }],
  })
  check(
    'synth_mod set moves an LFO and a macro knob, and assigns the LFO to the cutoff',
    modSet.lfos?.[0]?.shape === 'square' &&
      modSet.lfos[0].sync === '1/2' &&
      modSet.macros?.[0] === 0.5 &&
      modSet.assignments?.length === 1 &&
      typeof modSet.assignments[0].id === 'string',
    modSet.error ?? JSON.stringify(modSet.assignments),
  )

  const badMod = await call('synth_mod', {
    action: 'set',
    macros: [{ index: 1, value: 1 }],
    assign: [
      {
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'subtractive', param: 'waveform' },
        depth: 1,
      },
    ],
  })
  const afterMod = await call('synth_mod', { action: 'get' })
  check(
    'synth_mod with a target that can’t be modulated fails whole: the macro beside it never moves',
    typeof badMod.error === 'string' && afterMod.macros?.[1] === 0,
    `${badMod.error}; macro 2 after ${afterMod.macros?.[1]}`,
  )

  const unassigned = await call('synth_mod', {
    action: 'set',
    unassign: [CUTOFF],
    lfos: [{ index: 0, shape: 'sine', sync: null }],
    macros: [{ index: 0, value: 0 }],
  })
  check(
    'synth_mod unassigns by target and puts the LFO and the macro back',
    unassigned.assignments?.length === 0 &&
      unassigned.lfos?.[0]?.sync === null &&
      unassigned.macros?.[0] === 0,
    unassigned.error ?? JSON.stringify(unassigned).slice(0, 160),
  )
}

/**
 * The mix heard (#95): a strip level set through synth_mix takes 20 dB off
 * the capture, and a macro knob assigned to that level with depth −1 takes
 * it to silence and brings it back. Sound: three A3 notes on subtractive's
 * default patch, the third one silent.
 */
async function mixWithSc() {
  const LEVEL_DROP_DB = 20
  await call('synth_select_engine', { engine: 'subtractive' })
  await call('synth_presets', { action: 'init' })
  const LEVEL = { kind: 'strip', engine: 'subtractive', control: 'levelDb' }
  try {
    const unity = await playActive('A3')
    const unityRms = unity.recording?.analysis?.rmsDb
    await call('synth_mix', { action: 'set', strips: { subtractive: { levelDb: -LEVEL_DROP_DB } } })
    const quieter = await playActive('A3')
    const drop = unityRms - quieter.recording?.analysis?.rmsDb
    check(
      `synth_mix subtractive level −${LEVEL_DROP_DB} dB → the capture is ${LEVEL_DROP_DB} dB quieter (±3)`,
      audible(unity.recording?.analysis, SIGNATURES.subtractive) &&
        Math.abs(drop - LEVEL_DROP_DB) <= 3,
      `unity ${fixed(unityRms)} dB, at −${LEVEL_DROP_DB}: ${fixed(quieter.recording?.analysis?.rmsDb)} dB (drop ${fixed(drop)} dB)`,
    )

    await call('synth_mix', { action: 'set', strips: { subtractive: { levelDb: 0 } } })
    const assigned = await call('synth_mod', {
      action: 'set',
      macros: [{ index: 0, value: 1 }],
      assign: [{ source: { kind: 'macro', index: 0 }, target: LEVEL, depth: -1 }],
    })
    const silenced = await playActive('A3')
    const silencedRms = silenced.recording?.analysis?.rmsDb
    await call('synth_mod', { action: 'set', macros: [{ index: 0, value: 0 }] })
    const back = await playActive('A3')
    const backRms = back.recording?.analysis?.rmsDb
    check(
      'synth_mod macro 1 at 1 assigned to that level with depth −1 → the capture is 40+ dB down; macro at 0 → heard again at unity (±3 dB)',
      assigned.assignments?.length === 1 &&
        unityRms - silencedRms >= 40 &&
        Math.abs(backRms - unityRms) <= 3,
      `${assigned.error ?? ''}unity ${fixed(unityRms)} dB, macro at 1: ${fixed(silencedRms)} dB, back: ${fixed(backRms)} dB`,
    )
  } finally {
    await call('synth_mod', {
      action: 'set',
      macros: [{ index: 0, value: 0 }],
      unassign: [LEVEL],
    }).catch(() => {})
    await call('synth_mix', { action: 'set', strips: { subtractive: { levelDb: 0 } } })
    await call('synth_presets', { action: 'init' })
  }
}

/**
 * Every engine, the way #32 asks: select it, play its default patch with no
 * `engine` argument (so the select is what routes the note) and hear it at
 * its own pitch, then load each factory preset, check the params it stored
 * against the catalog and hear that too.
 */
async function synthWithSc() {
  const listed = await call('synth_list_engines')
  const unplayable = (listed.engines ?? []).filter(
    (engine) => engine.playable !== true || engine.unavailable !== null,
  )
  check(
    'after the boot every engine is playable (wavetables built, samples loaded)',
    listed.engines?.length === ENGINES.length && unplayable.length === 0,
    unplayable.map((engine) => `${engine.id}: ${engine.unavailable}`).join('; ') ||
      `all ${ENGINES.length}`,
  )

  for (const engine of ENGINES) {
    const def = getEngine(engine)
    const signature = SIGNATURES[engine]

    const selected = await call('synth_select_engine', { engine })
    check(
      `synth_select_engine ${engine} makes it active (headless)`,
      selected.activeEngine === engine && selected.mode === 'headless',
      selected.error ?? `active ${selected.activeEngine}`,
    )

    const init = await call('synth_presets', { action: 'init' })
    check(
      `synth_presets init ${engine}: every param at its catalog default`,
      init.engine === engine && sameValues(init.params, defaultParams(def)),
      init.error ?? JSON.stringify(init.params),
    )

    const played = await playActive(signature.note)
    const analysis = played.recording?.analysis
    const pitch = signature.hz
      ? await call('sc_analyze_wav', { path: played.recording?.path, f0Hz: signature.hz })
      : null
    const heard = audible(analysis, signature)
    const atPitch = signature.hz
      ? near(analysis?.f0Hz, signature.hz, F0_TOLERANCE) &&
        pitch?.spectrum?.harmonicity >= MIN_HARMONICITY
      : true
    check(
      `synth_play_notes ${engine} (active, no engine arg): ${signature.note} heard${signature.hz ? ` at ${signature.hz} Hz` : ''}`,
      played.engine === engine && played.mode === 'headless' && heard && atPitch,
      played.error ??
        `${describe(analysis)}${pitch ? `, harmonicity ${fixed(pitch.spectrum?.harmonicity, 3)}` : ''}`,
    )
    if (engine === 'subtractive') {
      check(
        'synth_play_notes capture carries the spectral summary',
        typeof analysis?.spectrum?.centroidHz === 'number',
      )
    }

    for (const preset of def.presets) {
      const loaded = await call('synth_presets', { action: 'load', name: preset.name })
      const presetPlayed = await playActive(signature.note)
      const presetAnalysis = presetPlayed.recording?.analysis
      check(
        `synth_presets load ${engine} '${preset.name}': catalog params stored, and heard`,
        loaded.engine === engine &&
          loaded.current?.name === preset.name &&
          sameValues(loaded.params, presetParams(def, preset)) &&
          presetPlayed.engine === engine &&
          audible(presetAnalysis, PRESET_FLOOR),
        loaded.error ?? presetPlayed.error ?? describe(presetAnalysis),
      )
    }
    await call('synth_presets', { action: 'init' })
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

  // A path that doesn't exist: an error, and each sample engine keeps its sample.
  const missing = join(fixtureDir, 'no-such-dir', 'missing.wav')
  const missingSampler = await call('synth_load_sample', { path: missing, engine: 'sampler' })
  const samplerAfter = await call('synth_play_notes', {
    engine: 'sampler',
    notes: [{ note: 'A3', duration: 0.6, velocity: VELOCITY }],
    capture: true,
  })
  check(
    'synth_load_sample with a missing path is an error; the sampler still plays its 220 Hz sample',
    typeof missingSampler.error === 'string' &&
      near(samplerAfter.recording?.analysis?.f0Hz, 220, F0_TOLERANCE),
    `${missingSampler.error}; f0 after ${samplerAfter.recording?.analysis?.f0Hz}`,
  )
  const missingGranular = await call('synth_load_sample', { path: missing, engine: 'granular' })
  const granularAfter = await call('synth_play_notes', {
    engine: 'granular',
    notes: [{ note: SIGNATURES.granular.note, duration: NOTE_SECONDS, velocity: VELOCITY }],
    capture: true,
  })
  check(
    'synth_load_sample granular with a missing path is an error; granular still plays its sample',
    typeof missingGranular.error === 'string' &&
      audible(granularAfter.recording?.analysis, SIGNATURES.granular),
    `${missingGranular.error}; ${describe(granularAfter.recording?.analysis)}`,
  )

  const settled = await call('synth_randomize', { mode: 'back', engine: 'fm' })

  // A round of variations (#143): each seed heard and analyzed, the params put back after it,
  // and no step back left behind (a back with nothing kept answers moved {} and canGoBack false).
  const round = await call('synth_variations', {
    mode: 'mutate',
    engine: 'fm',
    seeds: [4242, 4243],
    spread: 0.3,
    notes: [{ note: 'A3', duration: 0.4 }],
  })
  const afterRound = await call('synth_randomize', { mode: 'back', engine: 'fm' })
  check(
    'synth_variations: two seeds heard with a capture each, the params put back, no step back left',
    round.variations?.length === 2 &&
      round.variations.every(
        (v) => typeof v.path === 'string' && v.silent === false && Number.isFinite(v.peakDb),
      ) &&
      JSON.stringify(round.params) === JSON.stringify(settled.params) &&
      JSON.stringify(afterRound.params) === JSON.stringify(settled.params) &&
      afterRound.canGoBack === false &&
      Object.keys(afterRound.moved ?? {}).length === 0,
    round.error ?? JSON.stringify(round.variations),
  )
}
