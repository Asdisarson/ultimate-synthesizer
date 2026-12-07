import { isAbsolute } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { analyzeWavFile } from '@usyn/sc-core'
import { z } from 'zod'
import { AppOnlyError } from './backend.js'
import type { BackendManager } from './backend-manager.js'
import { registerBenchTools } from './bench-tools.js'
import { registerSynthTools } from './synth-tools.js'
import { fail, ok } from './tool-result.js'

/** Register every tool — `sc_*`, `app_*` and `synth_*` — against the backend manager. */
export function registerTools(server: McpServer, manager: BackendManager): void {
  server.registerTool(
    'sc_status',
    {
      title: 'SuperCollider status',
      description:
        'Report the instrument state: mode (app = relaying to the running ultimate-synthesizer app, headless = private SC session), server CPU/node counts, sample rate. Never boots anything.',
      inputSchema: {},
    },
    async () => {
      try {
        const backend = await manager.resolve({ ensure: false })
        if (!backend)
          return ok({
            mode: 'headless',
            sessionState: 'off',
            booted: false,
            hint: 'sc_boot or sc_eval will boot SC',
          })
        return ok({ mode: backend.mode, ...(await backend.status()) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_boot',
    {
      title: 'Boot SuperCollider',
      description:
        'Ensure a live SuperCollider session (sclang + scsynth). With the app running it boots SuperCollider in the app if that is off; otherwise a headless session. No-op when one is already up.',
      inputSchema: {},
    },
    async () => {
      try {
        const backend = await manager.resolve({ ensure: true })
        if (!backend) return fail(new Error('could not resolve a backend'))
        await backend.boot()
        return ok({ mode: backend.mode, ...(await backend.status()) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_quit',
    {
      title: 'Quit SuperCollider',
      description:
        'Shut down the headless SC session. Refused in app mode — the app owns SC; quit the app itself instead.',
      inputSchema: {},
    },
    async () => {
      try {
        const backend = await manager.resolve({ ensure: false })
        if (backend?.mode === 'app') {
          return fail(new Error('the app owns SC (APP_OWNS_SC) — quit the app to stop it'))
        }
        await manager.headless.dispose()
        return ok({ mode: 'headless', sessionState: 'off', booted: false })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_eval',
    {
      title: 'Evaluate sclang code',
      description:
        'Run arbitrary sclang code in the live interpreter — the universal escape hatch to 100% of SuperCollider (synths, patterns, buffers, NRT, JITLib). Returns the result or a structured error; async posts land in sc_post_log.',
      inputSchema: {
        code: z.string().min(1).describe('sclang code to interpret'),
        timeoutMs: z.number().int().min(100).max(600_000).optional(),
      },
    },
    async ({ code, timeoutMs }) => {
      try {
        const backend = await manager.resolve({ ensure: true })
        if (!backend) return fail(new Error('could not resolve a backend'))
        const result = await backend.eval(code, timeoutMs)
        return ok({ mode: backend.mode, ...result })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_stop_all',
    {
      title: 'Stop all sound',
      description:
        'CmdPeriod panic: free every node and stop every pattern. The master chain respawns automatically.',
      inputSchema: {},
    },
    async () => {
      try {
        const backend = await manager.resolve({ ensure: false })
        if (!backend)
          return ok({
            mode: 'headless',
            sessionState: 'off',
            booted: false,
            note: 'nothing to stop',
          })
        await backend.stopAll()
        return ok({ mode: backend.mode, stopped: true })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_set_volume',
    {
      title: 'Set master volume',
      description:
        'Set the master volume in dB (-90..6) over the direct OSC fast path. In app mode the on-screen slider moves.',
      inputSchema: { db: z.number().min(-90).max(6) },
    },
    async ({ db }) => {
      try {
        const backend = await manager.resolve({ ensure: true })
        if (!backend) return fail(new Error('could not resolve a backend'))
        await backend.setVolume(db)
        return ok({ mode: backend.mode, masterVolumeDb: db })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_record',
    {
      title: 'Record output to WAV',
      description:
        "Record the master output for N seconds (0.1–60) and return the file path plus analysis (peak/RMS dB, duration, clipping, silence, rough pitch, spectral summary) — how you 'hear' what you made. The metronome click is never in a recording, and neither is a synth your code adds at the root's tail after the master; ordinary synths in the default group are.",
      inputSchema: {
        seconds: z.number().min(0.1).max(60),
        name: z.string().max(120).optional().describe('file name (default rec-<timestamp>.wav)'),
      },
    },
    async ({ seconds, name }) => {
      try {
        const backend = await manager.resolve({ ensure: true })
        if (!backend) return fail(new Error('could not resolve a backend'))
        const result = await backend.record(seconds, name)
        return ok({ mode: backend.mode, ...result })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_play_and_capture',
    {
      title: 'Play, record, and hear',
      description:
        'The whole loop in one round trip: eval sclang code, record the result for N seconds, optionally stop all sound after, and return the analysis. Ideal for iterating on sound design.',
      inputSchema: {
        code: z.string().min(1).describe('sclang code that makes sound'),
        seconds: z.number().min(0.1).max(60),
        stopAfter: z.boolean().optional().describe('CmdPeriod when done (default true)'),
      },
    },
    async ({ code, seconds, stopAfter }) => {
      try {
        const backend = await manager.resolve({ ensure: true })
        if (!backend) return fail(new Error('could not resolve a backend'))
        const evalResult = await backend.eval(code)
        if (!evalResult.ok) return ok({ mode: backend.mode, eval: evalResult })
        let recording: Awaited<ReturnType<typeof backend.record>>
        try {
          recording = await backend.record(seconds)
        } finally {
          // Also when the recording fails: what the eval started must not sound on.
          if (stopAfter !== false) await backend.stopAll()
        }
        return ok({ mode: backend.mode, eval: evalResult, recording })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_analyze_wav',
    {
      title: 'Analyze a WAV file',
      description:
        'Peak/RMS dB, duration, channels, clipping/silence flags, a rough pitch estimate, and a spectral summary (centroid, spread, rolloff, flatness, onset, decay dB/s, envelope modulation, silent share) for any WAV on disk. Pass the known note f0Hz to also get harmonicity and even/odd harmonic balance. Pure analysis — SC not required.',
      inputSchema: {
        path: z.string().min(1).describe('absolute path of the WAV file'),
        f0Hz: z
          .number()
          .positive()
          .max(24_000)
          .optional()
          .describe('known note fundamental in Hz — enables harmonicity + evenOddRatio'),
      },
    },
    async ({ path, f0Hz }) => {
      try {
        // As synth_load_sample: never a path that depends on where this server was started.
        if (!isAbsolute(path)) throw new Error(`the path must be absolute: ${path}`)
        return ok(await analyzeWavFile(path, { f0Hz }))
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'sc_post_log',
    {
      title: 'Read the post window',
      description:
        "Tail of sclang's post window — compile errors, warnings, .postln output. The same log the app shows.",
      inputSchema: { lines: z.number().int().min(1).max(2000).optional() },
    },
    async ({ lines }) => {
      try {
        const backend = await manager.resolve({ ensure: false })
        if (!backend) return ok({ mode: 'headless', sessionState: 'off', booted: false, lines: [] })
        return ok({ mode: backend.mode, lines: await backend.postLog(lines ?? 100) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'app_get_state',
    {
      title: 'Read app UI state',
      description:
        'Snapshot of the running app’s instrument state (the same state the user sees). App mode only.',
      inputSchema: {},
    },
    async () => {
      try {
        const backend = await manager.resolve({ ensure: false })
        if (backend?.mode !== 'app' || !backend.getState) {
          throw new AppOnlyError('app_get_state')
        }
        return ok({ mode: 'app', ...(await backend.getState()) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'app_set_params',
    {
      title: 'Set app params',
      description:
        "Set named instrument params on the running app — the same knobs the user sees move live: 'masterVolumeDb' and '<engine>.<param>' keys (e.g. 'fm.index', 'subtractive.cutoff'). Every key is checked before any applies; the reply gives the stored, clamped values. App mode only — synth_set_params also works headless.",
      inputSchema: { params: z.record(z.string(), z.number()) },
    },
    async ({ params }) => {
      try {
        const backend = await manager.resolve({ ensure: false })
        if (backend?.mode !== 'app' || !backend.setParams) {
          throw new AppOnlyError('app_set_params')
        }
        return ok({ mode: 'app', applied: await backend.setParams(params) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  registerSynthTools(server, manager)
  registerBenchTools(server, manager)
}
