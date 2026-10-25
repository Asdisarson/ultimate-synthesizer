import { isAbsolute } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { EngineResult, RackSnapshot } from '@usyn/sc-core'
import {
  ENGINE_IDS,
  type EngineCommandInput,
  type EngineDef,
  type EngineId,
  engineCommandSchema,
  getEngine,
  MAX_PLAY_NOTES,
  MAX_PLAY_SECONDS,
  MAX_PRESET_NAME,
  splitEngineParams,
} from '@usyn/sc-core/engines'
import { z } from 'zod'
import type { EngineBackend } from './backend.js'
import type { BackendManager } from './backend-manager.js'
import { noteNumber } from './note-names.js'
import { fail, ok } from './tool-result.js'

/** A phrase note with no `duration` lasts this long. */
export const DEFAULT_NOTE_SECONDS = 0.5
export const DEFAULT_VELOCITY = 100

const engineId = z.enum(ENGINE_IDS)

const phraseNote = z.strictObject({
  note: z
    .union([z.string().min(1).max(8), z.number().int().min(0).max(127)])
    .describe('a note name (C4 = middle C = MIDI 60; C#3, Db3, Bb2) or a MIDI note number 0–127'),
  start: z
    .number()
    .min(0)
    .max(MAX_PLAY_SECONDS)
    .optional()
    .describe(
      'seconds from the phrase start (default: when the previous note ends, so a list is a melody; give notes the same start for a chord)',
    ),
  duration: z
    .number()
    .positive()
    .max(MAX_PLAY_SECONDS)
    .optional()
    .describe(`seconds the key is held, before the release (default ${DEFAULT_NOTE_SECONDS})`),
  velocity: z
    .number()
    .int()
    .min(1)
    .max(127)
    .optional()
    .describe(`1–127 (default ${DEFAULT_VELOCITY})`),
})

export type PhraseNoteInput = z.infer<typeof phraseNote>

/**
 * Tool notes → the rack's phrase notes: names to MIDI numbers, and a missing
 * `start` placed where the previous note ends.
 */
export function phraseFrom(notes: readonly PhraseNoteInput[]) {
  let cursor = 0
  return notes.map((input) => {
    const start = input.start ?? cursor
    const duration = input.duration ?? DEFAULT_NOTE_SECONDS
    cursor = start + duration
    return {
      note: noteNumber(input.note),
      velocity: input.velocity ?? DEFAULT_VELOCITY,
      start,
      duration,
    }
  })
}

/** One engine as the tools describe it: the catalog entry and where the instrument has it now. */
export function describeEngine(def: EngineDef, state: RackSnapshot) {
  const values = state.params[def.id] ?? {}
  const sample = state.samples?.[def.id]
  return {
    id: def.id,
    label: def.label,
    active: state.activeEngine === def.id,
    playable: state.unavailable[def.id] === undefined,
    unavailable: state.unavailable[def.id] ?? null,
    voiceCap: def.voiceCap,
    modWheel: def.macro.label,
    needs: def.needs,
    preset: state.presets?.[def.id] ?? null,
    factoryPresets: def.presets.map((preset) => preset.name),
    userPresets: state.userPresets?.[def.id] ?? [],
    ...(sample
      ? { sample: { name: sample.name, path: sample.path, isDefault: sample.isDefault } }
      : {}),
    params: def.params.map((param) => ({
      id: param.id,
      label: param.label,
      group: param.group,
      kind: param.kind,
      min: param.min,
      max: param.max,
      default: param.default,
      unit: param.unit,
      curve: param.curve,
      scope: param.scope,
      ...(param.choices ? { choices: param.choices } : {}),
      value: values[param.id] ?? param.default,
    })),
  }
}

/** The engine's state after a command: compact — one engine, not all seven. */
function engineState(state: RackSnapshot, engine: EngineId) {
  return {
    activeEngine: state.activeEngine,
    engine,
    params: state.params[engine],
    preset: state.presets?.[engine] ?? null,
    unavailable: state.unavailable[engine] ?? null,
  }
}

/**
 * `synth_set_params` keys → per-engine batches, every key checked before any
 * is sent: `<engine>.<param>` names its engine; a bare param id belongs to
 * `bareEngine`.
 */
export function paramBatches(
  params: Readonly<Record<string, number>>,
  bareEngine: EngineId | null,
): Partial<Record<EngineId, Record<string, number>>> {
  const namespaced: Record<string, number> = {}
  const bare: Record<string, number> = {}
  for (const [key, value] of Object.entries(params)) {
    if (key.includes('.')) namespaced[key] = value
    else bare[key] = value
  }
  const batches = splitEngineParams(namespaced)
  const bareIds = Object.keys(bare)
  if (bareIds.length === 0) return batches
  if (!bareEngine) throw new Error('bare param ids need an engine')
  const def = getEngine(bareEngine)
  for (const id of bareIds) {
    if (!def.params.some((param) => param.id === id)) {
      throw new Error(`unknown param '${id}': engine '${bareEngine}' has no param '${id}'`)
    }
  }
  batches[bareEngine] = { ...batches[bareEngine], ...bare }
  return batches
}

async function activeEngine(backend: EngineBackend): Promise<EngineId> {
  return (await backend.engine({ op: 'list' })).state.activeEngine
}

/** The engine side; `ensure` (a play, a sample load) boots SC first, in either mode. */
async function engineSide(manager: BackendManager, ensure: boolean): Promise<EngineBackend> {
  const backend = await manager.engineBackend({ ensure })
  if (ensure) await backend.boot()
  return backend
}

function presetsCommand(
  action: 'list' | 'load' | 'save' | 'delete' | 'init',
  engine: EngineId | undefined,
  name: string | undefined,
): EngineCommandInput {
  if (action === 'list' || action === 'init') return { op: 'presets', action, engine }
  if (name === undefined) throw new Error(`presets ${action} needs a name`)
  return { op: 'presets', action, engine, name }
}

/** The `synth_*` tools (D7): the instrument's engines, in app mode (the UI mirrors them) and headless. */
export function registerSynthTools(server: McpServer, manager: BackendManager): void {
  server.registerTool(
    'synth_list_engines',
    {
      title: 'List synth engines',
      description:
        "The instrument's seven synthesis engines (subtractive, fm, wavetable, additive, sampler, granular, physical): each one's params with ranges, units and current values, its factory and user presets, whether it is active and playable now. One engine is active at a time. Never boots SC.",
      inputSchema: z.strictObject({}),
    },
    async () => {
      try {
        const backend = await engineSide(manager, false)
        const result = await backend.engine({ op: 'list' })
        const engines = (result.engines ?? []).map((def) => describeEngine(def, result.state))
        return ok({ mode: backend.mode, activeEngine: result.state.activeEngine, engines })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_select_engine',
    {
      title: 'Select the active engine',
      description:
        'Make an engine the active one: new notes (the keyboard, MIDI, synth_play_notes) play on it; held notes ring out on the old one. In app mode the rail follows. Works with SC off; never boots it.',
      inputSchema: z.strictObject({ engine: engineId }),
    },
    async ({ engine }) => {
      try {
        const backend = await engineSide(manager, false)
        const { state } = await backend.engine({ op: 'select', engine })
        return ok({ mode: backend.mode, ...engineState(state, engine) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_set_params',
    {
      title: 'Set engine params',
      description:
        "Turn engine knobs. Keys are '<engine>.<param>' (e.g. 'fm.index', 'subtractive.cutoff'), or bare param ids for `engine` (default: the active engine). Values are clamped to each param's range; the reply gives what was stored. Every key is checked first, so one bad key changes nothing. In app mode the knobs move. Works with SC off. See synth_list_engines for the params.",
      inputSchema: z.strictObject({
        params: z
          .record(z.string(), z.number())
          .describe("e.g. { 'fm.index': 4 } or, with engine 'fm', { index: 4, ratio: 2 }"),
        engine: engineId.optional().describe('the engine bare param ids belong to'),
      }),
    },
    async ({ params, engine }) => {
      try {
        if (Object.keys(params).length === 0) throw new Error('no params given')
        const backend = await engineSide(manager, false)
        const hasBare = Object.keys(params).some((key) => !key.includes('.'))
        const bareEngine = engine ?? (hasBare ? await activeEngine(backend) : null)
        const batches = paramBatches(params, bareEngine)
        const applied: Record<string, number> = {}
        for (const [target, values] of Object.entries(batches) as [
          EngineId,
          Record<string, number>,
        ][]) {
          const { state } = await backend.engine({
            op: 'setParams',
            engine: target,
            params: values,
          })
          for (const id of Object.keys(values)) {
            applied[`${target}.${id}`] = state.params[target]?.[id] as number
          }
        }
        return ok({ mode: backend.mode, applied })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_play_notes',
    {
      title: 'Play notes (and hear them)',
      description: `Play a timed phrase on the active engine (or on \`engine\`, which is selected first and stays active), booting SC if needed. Notes without \`start\` follow one another; give several notes one start for a chord. Up to ${MAX_PLAY_NOTES} notes, ending within ${MAX_PLAY_SECONDS} s. With capture: true the phrase and its release tail are recorded and analyzed (peak/RMS dB, f0, spectral centroid, rolloff, flatness, onset, decay…) — how you hear an engine; pass the WAV to sc_analyze_wav with f0Hz for harmonicity. In app mode the keyboard strip lights up.`,
      inputSchema: z.strictObject({
        notes: z.array(phraseNote).min(1).max(MAX_PLAY_NOTES),
        engine: engineId.optional(),
        capture: z.boolean().optional().describe('record and analyze the phrase (default false)'),
      }),
    },
    async ({ notes, engine, capture }) => {
      try {
        // Checked whole before anything boots or switches: a bad phrase changes nothing.
        const cmd = engineCommandSchema.parse({
          op: 'playNotes',
          notes: phraseFrom(notes),
          capture: capture === true,
        })
        const backend = await engineSide(manager, true)
        if (engine) await backend.engine({ op: 'select', engine })
        const result: EngineResult = await backend.engine(cmd)
        return ok({ mode: backend.mode, ...result.played })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_load_sample',
    {
      title: 'Load a sample',
      description:
        'Load a sound file into a sample engine (sampler or granular; default the active engine), booting SC if needed. WAV, RF64, AIFF, AIFC or FLAC, at most 10 minutes, given by its absolute path. The file is checked by its header and copied into the instrument’s audio dir, and that copy is what SC plays; anything else (a directory, a FIFO, another format) is refused and the current sample keeps playing. New notes play the new sample. Remembered per engine. path null: back to SuperCollider’s bundled default sample (a11wlk01.wav), which the engine then remembers instead.',
      inputSchema: z.strictObject({
        path: z
          .string()
          .min(1)
          .max(4096)
          .nullable()
          .describe('absolute path of the sound file; null for the bundled default sample'),
        engine: engineId.optional().describe('sampler or granular (default: the active engine)'),
      }),
    },
    async ({ path, engine }) => {
      try {
        // Checked before SC boots, so a load that can't happen never boots it.
        if (path !== null && !isAbsolute(path)) {
          throw new Error(`the sample path must be absolute: '${path}'`)
        }
        // No engine named: the active one, read now and named in the command,
        // so a select landing during the boot can't change where it loads.
        const target = engine ?? (await activeEngine(await engineSide(manager, false)))
        if (!getEngine(target).needs.includes('sample')) {
          throw new Error(`engine '${target}' does not play samples (sampler or granular do)`)
        }
        const cmd = engineCommandSchema.parse({ op: 'loadSample', path, engine: target })
        const backend = await engineSide(manager, true)
        const { sample } = await backend.engine(cmd)
        return ok({ mode: backend.mode, engine: target, sample })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_presets',
    {
      title: 'Engine presets',
      description:
        "An engine's presets (default: the active engine). list: the factory and user presets and which one is current (dirty = knobs moved off it). load: a factory or user preset. save: the engine's current settings as a user preset (overwrites one of that name; factory names are read-only). delete: a user preset. init: every param back to its default, no current preset. Shared with the app's preset bar. Works with SC off.",
      inputSchema: z.strictObject({
        action: z.enum(['list', 'load', 'save', 'delete', 'init']),
        engine: engineId.optional(),
        name: z
          .string()
          .min(1)
          .max(MAX_PRESET_NAME)
          .optional()
          .describe('the preset (load, save, delete)'),
      }),
    },
    async ({ action, engine, name }) => {
      try {
        const cmd = presetsCommand(action, engine, name)
        const backend = await engineSide(manager, false)
        const { state, presets } = await backend.engine(cmd)
        const target = presets?.engine ?? engine ?? state.activeEngine
        return ok({
          mode: backend.mode,
          engine: target,
          current: presets?.current ?? state.presets?.[target] ?? null,
          factory: presets?.factory.map((preset) => preset.name) ?? [],
          user: presets?.user.map((preset) => preset.name) ?? [],
          ...(action === 'load' || action === 'init' ? { params: state.params[target] } : {}),
        })
      } catch (err) {
        return fail(err)
      }
    },
  )
}
