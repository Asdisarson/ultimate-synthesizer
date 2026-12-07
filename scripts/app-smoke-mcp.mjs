/**
 * The app smoke's MCP clauses (#25): the real, built MCP server, spawned over
 * stdio the way Claude Code runs it, pointed at the hermetic instance by
 * USYN_APP_SUPPORT_DIR, so it finds that app's lockfile and relays (app mode)
 * — the UI must mirror what its synth_* tools do.
 *
 *   SC off (drive)        synth_select_engine fm → the rail and the panel
 *                         follow; synth_set_params fm.index → the Index knob
 *                         shows the stored value; synth_presets list answers
 *                         from the app's store; synth_mix and synth_mod move a
 *                         strip, an insert, the master section, a macro and an
 *                         assignment, and app_get_state carries them (#95)
 *   SC up (auto-boot)     synth_play_notes holds C4 → its key lights while it
 *                         plays and goes dark after; with capture it is heard
 *                         (the master lifted to −20 dB for it; the recording
 *                         is in the instance's audio dir); synth_perform turns
 *                         the arp on and the app's state says so, synth_note
 *                         holds C-E-G and the strip lights the arp's upper-octave
 *                         steps in turn, release and nothing stays lit (#58);
 *                         synth_mix takes 20 dB off a strip and the capture
 *                         through the app's SC is 20 dB quieter (#95)
 *
 * Safety: every clause first asks sc_status, which never boots, and goes on
 * only if it says `mode: 'app'`. Were the lockfile missed, a tool that boots
 * would start a second, headless SuperCollider; the clause stops instead.
 * The MCP must never have made a headless run dir in the instance's dir.
 *
 * Each driver returns one { label, ok, detail } per check.
 */
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { KNOB, waitFor } from './app-smoke-panel.mjs'
import { TEST_AUDIO_DEVICE_ENV, TEST_AUDIO_DEVICE_NAME } from './lib/test-audio-device.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const ACTIVE = `document.querySelector('.rail-item[aria-current="true"] .rail-label')?.textContent`
const TITLE = `document.querySelector('#engine-title')?.textContent`
const STRIP_KEY = (note) => `document.querySelectorAll('.keyboard-strip .key')[${note - 36}]`
/** Master level for the one captured note (on the app's BlackHole 16ch, quietly). */
const CAPTURE_MASTER_DB = -20
/** At CAPTURE_MASTER_DB, velocity 60: measured RMS about −59 dB (−39 dB at 0 dB master). */
const AUDIBLE_RMS_DB = -75

/**
 * The built MCP server for `supportDir`'s app, connected; `close()` ends it
 * (the transport stops the child it spawned, through its own handle).
 */
export async function mcpFor(supportDir) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [join(repoRoot, 'packages/mcp/dist/index.js')],
    // Test-only (#65, 65.7): were it ever to boot headless SC, on BlackHole 16ch.
    env: { USYN_APP_SUPPORT_DIR: supportDir, [TEST_AUDIO_DEVICE_ENV]: TEST_AUDIO_DEVICE_NAME },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'usyn-app-smoke', version: '0.0.0' })
  await client.connect(transport)
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const text = result.content?.[0]?.text ?? '{}'
    try {
      return JSON.parse(text)
    } catch {
      return { error: text }
    }
  }
  return { call, close: () => client.close() }
}

/** sc_status (never boots): the MCP relays to this app, or the clause must stop. */
export async function relaysToApp(call, results, prefix) {
  const status = await call('sc_status')
  const ok = status.mode === 'app'
  results.push({
    label: `${prefix}: the MCP server finds the hermetic app and relays to it (app mode)`,
    ok,
    detail: JSON.stringify(status).slice(0, 160),
  })
  return ok
}

function noHeadless(supportDir, results, prefix) {
  // Each MCP's headless run dir is run-mcp-<its pid> (#40); run-mcp before that.
  const dirs = existsSync(supportDir)
    ? readdirSync(supportDir).filter((name) => /^run-mcp(-\d+)?$/.test(name))
    : []
  results.push({
    label: `${prefix}: the MCP never started a headless session of its own`,
    ok: dirs.length === 0,
    detail: dirs.length === 0 ? `no run-mcp* dir in ${supportDir}` : dirs.join(', '),
  })
}

export async function driveMcpOff(app, supportDir) {
  const prefix = 'drive: MCP'
  const results = []
  const mcp = await mcpFor(supportDir)
  try {
    if (!(await relaysToApp(mcp.call, results, prefix))) return results

    const selected = await mcp.call('synth_select_engine', { engine: 'fm' })
    const followed = await waitFor(app, `${ACTIVE} === 'FM' && ${TITLE} === 'FM'`)
    results.push({
      label: `${prefix}: synth_select_engine fm → the rail and the panel follow`,
      ok: selected.mode === 'app' && selected.activeEngine === 'fm' && followed === true,
      detail: `tool ${JSON.stringify(selected).slice(0, 80)}, page ${await app.eval(ACTIVE)}`,
    })

    const set = await mcp.call('synth_set_params', { params: { 'fm.index': 25, 'fm.ratio': 3 } })
    const knob = await waitFor(
      app,
      `${KNOB('index')}?.getAttribute('aria-valuenow') === '20' && ${KNOB('ratio')}?.getAttribute('aria-valuenow') === '3'`,
    )
    results.push({
      label: `${prefix}: synth_set_params fm.index 25 → stored clamped (20) and the Index knob shows it`,
      ok: set.mode === 'app' && set.applied?.['fm.index'] === 20 && knob === true,
      detail: `applied ${JSON.stringify(set.applied)}, knob ${await app.eval(`${KNOB('index')}?.getAttribute('aria-valuenow')`)}`,
    })

    const listed = await mcp.call('synth_presets', { action: 'list', engine: 'fm' })
    results.push({
      label: `${prefix}: synth_presets lists the app's FM factory presets and its current-preset status`,
      ok:
        listed.mode === 'app' &&
        listed.factory?.join() === 'E-Piano,Bell,Growl Bass' &&
        (listed.current?.name === null || listed.current?.dirty === true),
      detail: JSON.stringify(listed.current),
    })

    // The mix and the modulation (#95): the app's state (what the window mirrors) carries them.
    const PAN = { kind: 'strip', engine: 'fm', control: 'pan' }
    const mixed = await mcp.call('synth_mix', {
      action: 'set',
      strips: { fm: { levelDb: -12 } },
      inserts: { fm: [{ slot: 0, type: 'chorus' }] },
      master: { highDb: -3 },
    })
    const modded = await mcp.call('synth_mod', {
      action: 'set',
      macros: [{ index: 0, value: 0.5 }],
      assign: [{ source: { kind: 'macro', index: 0 }, target: PAN, depth: 1 }],
    })
    const mixState = await mcp.call('app_get_state')
    results.push({
      label: `${prefix}: synth_mix and synth_mod → the app's state carries the strip, the insert, the master section, the macro and the assignment`,
      ok:
        mixed.mode === 'app' &&
        mixed.strips?.fm?.levelDb === -12 &&
        modded.mode === 'app' &&
        modded.assignments?.length === 1 &&
        mixState.mix?.strips?.fm?.levelDb === -12 &&
        mixState.mix?.inserts?.fm?.[0]?.type === 'chorus' &&
        mixState.mix?.master?.highDb === -3 &&
        mixState.mod?.macros?.[0] === 0.5 &&
        mixState.mod?.assignments?.[0]?.target?.control === 'pan',
      detail: `mix ${JSON.stringify(mixed.error ?? mixState.mix?.strips?.fm)}, mod ${JSON.stringify(modded.error ?? mixState.mod?.assignments)}`,
    })
    const unmixed = await mcp.call('synth_mod', {
      action: 'set',
      macros: [{ index: 0, value: 0 }],
      unassign: [PAN],
    })
    const reset = await mcp.call('synth_mix', {
      action: 'set',
      strips: { fm: { levelDb: 0 } },
      inserts: { fm: [{ slot: 0, clear: true }] },
      master: { highDb: 0 },
    })
    results.push({
      label: `${prefix}: synth_mod unassigns by target and synth_mix clears the slot: the mix is back at its defaults`,
      ok:
        unmixed.assignments?.length === 0 &&
        reset.strips?.fm?.levelDb === 0 &&
        reset.inserts?.fm?.[0] === null &&
        reset.master?.highDb === 0,
      detail: JSON.stringify(reset.error ?? unmixed.error ?? reset.inserts?.fm),
    })

    // Leave the instrument as the other clauses expect it.
    await mcp.call('synth_presets', { action: 'init', engine: 'fm' })
    await mcp.call('synth_select_engine', { engine: 'subtractive' })
    const back = await waitFor(app, `${ACTIVE} === 'Subtractive'`)
    results.push({
      label: `${prefix}: synth_presets init + synth_select_engine subtractive → the rail follows back`,
      ok: back === true,
    })
    noHeadless(supportDir, results, prefix)
  } catch (err) {
    results.push({
      label: `${prefix}: drive the MCP`,
      ok: false,
      detail: String(err?.message ?? err),
    })
  } finally {
    await mcp.close()
  }
  return results
}

/** The Bench through the app (#233): a patch built by the tools is heard in the app's own recording. */
async function mcpBench(call, prefix, before) {
  const built = await call('bench_edit', {
    commands: [{ op: 'add', type: 'gen', params: { freq: 220, level: 0.1 } }],
  })
  await call('sc_set_volume', { db: CAPTURE_MASTER_DB })
  let heard
  let cleared
  try {
    heard = await call('bench_capture', { seconds: 1 })
  } finally {
    cleared = await call('bench_edit', { commands: [{ op: 'load', patch: {} }] })
    await call('sc_set_volume', { db: typeof before === 'number' ? before : -90 })
  }
  return {
    label: `${prefix}: bench_edit adds a generator to the app's Bench and bench_capture hears it; load {} clears it`,
    ok:
      built.mode === 'app' &&
      built.ids?.[0] === 'p1' &&
      heard.mode === 'app' &&
      heard.analysis?.silent === false &&
      heard.analysis?.rmsDb > AUDIBLE_RMS_DB &&
      cleared.patch?.processors?.length === 0,
    detail:
      built.error ??
      heard.error ??
      `rms ${heard.analysis?.rmsDb} dB, ids ${JSON.stringify(built.ids)}`,
  }
}

export async function driveMcpLive(app, supportDir) {
  const prefix = 'auto-boot: MCP'
  const results = []
  const mcp = await mcpFor(supportDir)
  try {
    if (!(await relaysToApp(mcp.call, results, prefix))) return results

    const NOTE = 60
    const playing = mcp.call('synth_play_notes', {
      engine: 'subtractive',
      notes: [{ note: 'C4', duration: 1.5, velocity: 60 }],
    })
    const lit = await waitFor(app, `${STRIP_KEY(NOTE)}?.dataset.state === 'held'`)
    const played = await playing
    const dark = await waitFor(app, `${STRIP_KEY(NOTE)}?.dataset.state === undefined`)
    results.push({
      label: `${prefix}: synth_play_notes C4 → its key lights while it plays and goes dark after`,
      ok: played.mode === 'app' && played.notes === 1 && lit === true && dark === true,
      detail: `tool ${JSON.stringify(played).slice(0, 100)}, lit ${lit}, dark ${dark}`,
    })

    // The smoke's earlier clauses leave the master at −90 dB (silent), and the
    // recording is taken after the master. Lift it for this one note — quietly,
    // CAPTURE_MASTER_DB — and put it back.
    const before = (await mcp.call('app_get_state')).masterVolumeDb
    await mcp.call('sc_set_volume', { db: CAPTURE_MASTER_DB })
    const heard = await mcp
      .call('synth_play_notes', {
        notes: [{ note: 'A3', duration: 0.6, velocity: 60 }],
        capture: true,
      })
      .finally(() => mcp.call('sc_set_volume', { db: typeof before === 'number' ? before : -90 }))
    const analysis = heard.recording?.analysis
    results.push({
      label: `${prefix}: synth_play_notes capture → heard, recorded in the instance's audio dir`,
      ok:
        heard.mode === 'app' &&
        typeof analysis?.rmsDb === 'number' &&
        analysis.rmsDb > AUDIBLE_RMS_DB &&
        analysis.silent === false &&
        heard.recording.path.startsWith(join(supportDir, 'audio')),
      detail: heard.error ?? `rms ${analysis?.rmsDb} dB, ${heard.recording?.path}`,
    })
    results.push(await mcpLevel(mcp.call, prefix, analysis?.rmsDb, before))
    results.push(await mcpArp(app, mcp.call, prefix))
    results.push(await mcpBench(mcp.call, prefix, before))
    noHeadless(supportDir, results, prefix)
  } catch (err) {
    results.push({
      label: `${prefix}: drive the MCP`,
      ok: false,
      detail: String(err?.message ?? err),
    })
  } finally {
    await mcp.close()
  }
  return results
}

/**
 * The mix heard through the app's SC (#95): synth_mix takes 20 dB off the
 * subtractive strip, and the same A3 captured at the same master level reads
 * 20 dB (±3) under `unityRms`, the capture just before. The master is lifted
 * to CAPTURE_MASTER_DB for it and put back to `masterBefore` after.
 */
async function mcpLevel(call, prefix, unityRms, masterBefore) {
  const DROP_DB = 20
  let quieter = null
  try {
    await call('sc_set_volume', { db: CAPTURE_MASTER_DB })
    await call('synth_mix', { action: 'set', strips: { subtractive: { levelDb: -DROP_DB } } })
    quieter = await call('synth_play_notes', {
      engine: 'subtractive',
      notes: [{ note: 'A3', duration: 0.6, velocity: 60 }],
      capture: true,
    })
  } finally {
    await call('synth_mix', { action: 'set', strips: { subtractive: { levelDb: 0 } } })
    await call('sc_set_volume', { db: typeof masterBefore === 'number' ? masterBefore : -90 })
  }
  const rms = quieter?.recording?.analysis?.rmsDb
  const drop = typeof unityRms === 'number' && typeof rms === 'number' ? unityRms - rms : null
  return {
    label: `${prefix}: synth_mix subtractive level −${DROP_DB} dB → the capture through the app's SC is ${DROP_DB} dB quieter (±3)`,
    ok: quieter?.mode === 'app' && drop !== null && Math.abs(drop - DROP_DB) <= 3,
    detail:
      quieter?.error ??
      `unity ${unityRms} dB, at −${DROP_DB}: ${rms} dB (drop ${drop?.toFixed(1)} dB)`,
  }
}

/** MIDI notes the keyboard strip lights as held, as a page expression. */
const LIT = `[...document.querySelectorAll('.keyboard-strip .key')].flatMap((key) => key.dataset.state === 'held' ? [Number(key.dataset.midi)] : [])`

/**
 * The MCP sets the arp and the app mirrors it (#58): synth_perform turns it on
 * (up, 1/8, 2 octaves) and the app's state carries the block; synth_note
 * holds C-E-G as live notes of the source mcp, and the strip lights the arp's
 * steps — read in the octave above the held keys, C, E and G must light in
 * turn; synth_note release ends it and nothing stays lit.
 */
async function mcpArp(app, call, prefix) {
  const LOW = [60, 64, 67]
  const UPPER = LOW.map((note) => note + 12)
  const steps = []
  let set = null
  let state = null
  let held = null
  let released = null
  try {
    set = await call('synth_perform', {
      action: 'set',
      engine: 'subtractive',
      // A row of two plays, the first accented: every step still sounds, and the
      // app's own state must pass the protocol's schema with the row in it (#135).
      performance: {
        arp: {
          on: true,
          mode: 'up',
          octaves: 2,
          division: '1/8',
          gate: 0.9,
          pattern: [{ kind: 'play', accent: true }, { kind: 'play' }],
        },
      },
    })
    state = await call('app_get_state')
    held = await call('synth_note', { action: 'on', notes: ['C4', 'E4', 'G4'], velocity: 60 })
    const deadline = Date.now() + 3_500
    while (Date.now() < deadline) {
      const lit = (await app.eval(LIT)) ?? []
      const step = UPPER.find((note) => lit.includes(note))
      if (step !== undefined && steps.at(-1) !== step) steps.push(step)
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  } finally {
    released = await call('synth_note', { action: 'release' })
  }
  const cleared = await waitFor(app, `(${LIT}).length === 0`)
  await call('synth_perform', {
    action: 'set',
    engine: 'subtractive',
    performance: { arp: { on: false, pattern: [] } },
  })
  const inTurn = steps.some(
    (note, i) => note === UPPER[0] && steps[i + 1] === UPPER[1] && steps[i + 2] === UPPER[2],
  )
  return {
    label: `${prefix}: synth_perform arp on with an arp pattern → the app's state carries both; synth_note C-E-G → the strip lights the arp's upper C, E and G in turn, and nothing after release`,
    ok:
      set?.mode === 'app' &&
      set.performance?.arp?.on === true &&
      set.performance.arp.pattern?.length === 2 &&
      state?.perform?.performance?.arp?.on === true &&
      state.perform.performance.arp.pattern?.[0]?.accent === true &&
      state.perform.performance.arp.pattern[1]?.accent === false &&
      held?.notes?.join() === LOW.join() &&
      released?.action === 'release' &&
      inTurn &&
      cleared === true,
    detail: `perform ${JSON.stringify(set?.performance?.arp ?? set?.error)}, app ${JSON.stringify(state?.perform?.performance?.arp)}, upper steps lit ${JSON.stringify(steps)}, cleared ${cleared}`,
  }
}
