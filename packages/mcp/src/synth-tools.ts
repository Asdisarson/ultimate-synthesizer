import { isAbsolute } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { type EngineResult, INSERT_SLOTS, type RackSnapshot } from '@usyn/sc-core'
import {
  ARP_ACCENT_LIFT,
  ARP_CELL_KINDS,
  ARP_GATE_MAX,
  ARP_GATE_MIN,
  ARP_MODES,
  ARP_OCTAVES_MAX,
  ARP_PATTERN_MAX,
  BPM_MAX,
  BPM_MIN,
  CHORD_SHAPES,
  CHROMATIC_MASK,
  CLOCK_SOURCES,
  DEFAULT_ROLL_LOCKS,
  DEFAULT_ROLL_SPREAD,
  DELAY_RANGES,
  DIVISIONS,
  type Division,
  DRIVE_RANGES,
  ENGINE_IDS,
  type EngineCommandInput,
  type EngineDef,
  type EngineId,
  engineCommandSchema,
  FOLLOWER_RANGES,
  GLIDE_MAX_SECONDS,
  getEngine,
  INSERT_OWNERS,
  INSERT_TYPES,
  type InsertOwner,
  insertParamSpecs,
  LFO_COUNT,
  LFO_RATE_MAX_HZ,
  LFO_RATE_MIN_HZ,
  LFO_SHAPES,
  MACRO_COUNT,
  MASTER_RANGES,
  MAX_PLAY_NOTES,
  MAX_PLAY_SECONDS,
  MAX_PRESET_NAME,
  modSourceSchema,
  modTargetSchema,
  PARAM_GROUP_IDS,
  PATTERN_BARS_MAX,
  RETURN_LEVEL_MAX_DB,
  RETURN_LEVEL_MIN_DB,
  REVERB_RANGES,
  REVERB_TYPES,
  ROLL_MODES,
  ROLL_SEED_MAX,
  SCALE_NAMES,
  SPREAD_MAX,
  STRIP_LEVEL_MAX_DB,
  STRIP_LEVEL_MIN_DB,
  SWING_MAX,
  SWING_MIN,
  splitEngineParams,
  TRACK_LENGTH_MAX,
  TRANSPOSE_MAX,
  USER_OFFSET_MAX,
  USER_SHAPE_MAX,
  VOICE_MODES,
} from '@usyn/sc-core/engines'
import {
  clockParamsSchema,
  mixParamsSchema,
  modParamsSchema,
  performParamsSchema,
  seqParamsSchema,
} from '@usyn/sc-core/protocol'
import { z } from 'zod'
import type { EngineBackend } from './backend.js'
import type { BackendManager } from './backend-manager.js'
import { noteNumber } from './note-names.js'
import { fail, ok } from './tool-result.js'
import {
  DEFAULT_VARIATIONS,
  MAX_VARIATION_SECONDS,
  MAX_VARIATIONS,
  runVariations,
  variationSeeds,
} from './variations.js'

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

/** The engine's state after a command: compact — one engine, not every one. */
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
  // One return per action: TypeScript stops matching a union-typed `action`
  // against the command's variants once actions × engines passes 25 (#193).
  if (action === 'load') return { op: 'presets', action, engine, name }
  if (action === 'save') return { op: 'presets', action, engine, name }
  return { op: 'presets', action, engine, name }
}

const noteInput = z
  .union([z.string().min(1).max(8), z.number().int().min(0).max(127)])
  .describe('a note name (C4 = middle C = MIDI 60; C#3, Db3, Bb2) or a MIDI note number 0–127')

/** The most notes one `synth_note` call presses or lets go. */
export const MAX_LIVE_NOTES = 16

/** The source the MCP's live notes come from: a WS `sustain` without one is this pedal too (#29). */
const LIVE_SOURCE = 'mcp'

/**
 * `synth_perform`'s `performance`: the preset's performance block (50.2) as a
 * partial patch, field by field, so the tool's schema names every field and
 * range. The rack checks it again (strictly) before anything changes.
 */
const performanceInput = z
  .strictObject({
    voiceMode: z
      .enum(VOICE_MODES)
      .optional()
      .describe('poly: a voice per note; mono: one voice, retriggered; legato: one voice, retuned'),
    glide: z
      .number()
      .min(0)
      .max(GLIDE_MAX_SECONDS)
      .optional()
      .describe(`seconds, 0–${GLIDE_MAX_SECONDS} (0 = off)`),
    scale: z
      .strictObject({
        root: z.int().min(0).max(11).describe('the key: 0 = C … 11 = B'),
        name: z.enum(SCALE_NAMES).optional().describe('a named scale; chromatic = scale lock off'),
        mask: z
          .int()
          .min(1)
          .max(CHROMATIC_MASK)
          .optional()
          .describe('a user scale instead of a name: bit i set = i semitones above the root'),
      })
      .optional()
      .describe('scale lock, replaced whole: root and either name or mask'),
    stepWheel: z
      .boolean()
      .optional()
      .describe(
        'the scale-stepped wheel, only under scale lock: the bend wheel moves each sounding note to its own next scale degrees, up to two either way',
      ),
    chord: z
      .strictObject({
        shape: z.enum([...CHORD_SHAPES, 'user']).optional(),
        spread: z
          .int()
          .min(0)
          .max(SPREAD_MAX)
          .optional()
          .describe('octaves alternate notes move up'),
        user: z
          .array(z.int().min(-USER_OFFSET_MAX).max(USER_OFFSET_MAX))
          .min(1)
          .max(USER_SHAPE_MAX)
          .optional()
          .describe('the user shape: offsets from the pressed note (scale degrees under a scale)'),
      })
      .optional()
      .describe('chord mode, field by field (poly only)'),
    arp: z
      .strictObject({
        on: z.boolean().optional(),
        mode: z.enum(ARP_MODES).optional(),
        octaves: z.int().min(1).max(ARP_OCTAVES_MAX).optional(),
        division: z
          .enum(DIVISIONS as [Division, ...Division[]])
          .optional()
          .describe('the step: 1/1 to 1/32, t = triplet, d = dotted'),
        gate: z
          .number()
          .min(ARP_GATE_MIN)
          .max(ARP_GATE_MAX)
          .optional()
          .describe('fraction of the step a note sounds'),
        swing: z.number().min(SWING_MIN).max(SWING_MAX).optional(),
        latch: z.boolean().optional().describe('keep running after the keys are released'),
        pattern: z
          .array(
            z.strictObject({
              kind: z
                .enum(ARP_CELL_KINDS)
                .describe(
                  'play; rest (a silent step); tie (no new note: the one the step before started sounds on through this step)',
                ),
              accent: z
                .boolean()
                .optional()
                .describe(
                  `lift the velocity of what this step starts by ${ARP_ACCENT_LIFT} (to 127 at most); default false`,
                ),
            }),
          )
          .max(ARP_PATTERN_MAX)
          .optional()
          .describe(
            `the arp pattern: the whole row, 1-${ARP_PATTERN_MAX} cells cycling under the arp's steps (step n plays cell n mod the row's length, from the first step after silence). Sending it replaces the row; [] clears it; with no row every step plays. A rest or a tie uses up the note it replaces. A tie with no note before it (the first step, after a rest) is a rest.`,
          ),
      })
      .optional()
      .describe('the arpeggiator, field by field; it steps on the clock (synth_clock)'),
  })
  .describe('a partial performance block, as the preset stores it; omit a field to keep it')

const divisionInput = z.enum(DIVISIONS as [Division, ...Division[]])

/** An optional number within one of sc-core's `[min, max]` ranges. */
const ranged = ([min, max]: readonly [number, number]) => z.number().min(min).max(max).optional()

/** The insert types and their params, for `synth_mix`'s description. */
const INSERT_CATALOG = INSERT_TYPES.map(
  (type) =>
    `${type} (${insertParamSpecs(type)
      .map((spec) =>
        spec.choices
          ? `${spec.id} ${spec.choices.map((word, index) => `${index} ${word}`).join(' / ')}`
          : `${spec.id} ${spec.min}–${spec.max}`,
      )
      .join(', ')})`,
).join('; ')

/** One channel strip in `synth_mix`'s `set`, field by field (#95). */
const stripInput = z
  .strictObject({
    levelDb: z
      .number()
      .min(STRIP_LEVEL_MIN_DB)
      .max(STRIP_LEVEL_MAX_DB)
      .optional()
      .describe(`dB, ${STRIP_LEVEL_MIN_DB} (silent) to +${STRIP_LEVEL_MAX_DB}`),
    pan: z.number().min(-1).max(1).optional().describe('−1 (left) to 1 (right)'),
    mute: z.boolean().optional(),
    solo: z.boolean().optional().describe('any strip soloed silences every strip that isn’t'),
    sendReverb: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('post-fader send to the reverb return, 0–1 (the preset’s)'),
    sendDelay: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('post-fader send to the delay return, 0–1 (the preset’s)'),
    sendDrive: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('post-fader send to the drive return, 0–1 (the preset’s)'),
    toBench: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        'how much of the engine goes through the Bench’s chain instead of straight into the mix, 0–1 (the mix’s; at 1 it is heard only through the Bench: see bench_state)',
      ),
  })
  .describe('a channel strip, field by field; omit a field to keep it')

const insertSlotInput = z
  .strictObject({
    slot: z
      .int()
      .min(0)
      .max(INSERT_SLOTS - 1)
      .describe(`0–${INSERT_SLOTS - 1}, in signal order`),
    clear: z.literal(true).optional().describe('empty the slot (on its own)'),
    type: z
      .enum(INSERT_TYPES)
      .optional()
      .describe('put this effect in the slot, at its defaults (needed for an empty slot)'),
    bypass: z.boolean().optional(),
    params: z
      .record(z.string(), z.number())
      .optional()
      .describe('the insert’s params by id, each within its range'),
  })
  .describe('one slot: clear it, or set its effect, bypass and params')

/** Delta listen's insert in `synth_mix`'s `set` (#174). */
/** Whose insert chain: an engine's, or a return's or the master's (#190). */
const insertOwner = z
  .enum(INSERT_OWNERS as unknown as [InsertOwner, ...InsertOwner[]])
  .describe('an engine, or reverb, delay, drive (that return) or master')

const deltaInput = z
  .strictObject({
    engine: insertOwner,
    slot: z
      .int()
      .min(0)
      .max(INSERT_SLOTS - 1),
  })
  .describe('the insert to hear only the difference of: its engine and slot; null ends it')

const insertMoveInput = z
  .strictObject({
    from: z
      .int()
      .min(0)
      .max(INSERT_SLOTS - 1),
    to: z
      .int()
      .min(0)
      .max(INSERT_SLOTS - 1),
  })
  .describe(
    'move the insert in slot `from` to slot `to`; the ones between shift over, no node rebuilt',
  )

const returnLevelInput = z
  .number()
  .min(RETURN_LEVEL_MIN_DB)
  .max(RETURN_LEVEL_MAX_DB)
  .optional()
  .describe('the return’s level into the mix, dB')

const reverbInput = z
  .strictObject({
    type: z.enum(REVERB_TYPES).optional().describe('freeverb (light) or gverb (richer)'),
    size: ranged(REVERB_RANGES.size).describe('room size 0–1'),
    damp: ranged(REVERB_RANGES.damp).describe('high-frequency damping 0–1'),
    duck: ranged(REVERB_RANGES.duck).describe(
      'how far the reverb gets out of the way of the dry sound, 0–1: 0 leaves it as it is, 1 takes it down 24 dB under a loud note; it swells back in the gap after',
    ),
    levelDb: returnLevelInput,
  })
  .describe('the reverb return, field by field')

const delayInput = z
  .strictObject({
    division: divisionInput
      .optional()
      .describe(
        'the repeat time as a division of the beat (synth_clock): 1/1 to 1/32, t = triplet, d = dotted',
      ),
    feedback: ranged(DELAY_RANGES.feedback),
    pingPong: z.boolean().optional().describe('repeats alternate sides'),
    dampHz: ranged(DELAY_RANGES.dampHz).describe('a low-pass on the repeats, Hz'),
    levelDb: returnLevelInput,
    freeze: z
      .boolean()
      .optional()
      .describe(
        'hold the loop as it is: nothing new goes in, it does not decay, and it keeps its time while the tempo or the division moves (they land on unfreeze); stored with the mix',
      ),
    brake: z
      .boolean()
      .optional()
      .describe(
        'true slows the echo to a stop (its pitch falls to silence) until it is set false again, when it comes back; a held control, never stored: always set it false after',
      ),
  })
  .describe('the delay return, field by field')

const driveInput = z
  .strictObject({
    driveDb: ranged(DRIVE_RANGES.driveDb).describe('the gain into the saturation, dB'),
    levelDb: returnLevelInput,
  })
  .describe(
    'the drive return: a saturated, compressed copy of what the strips send it (sendDrive), in parallel with the mix',
  )

const masterInput = z
  .strictObject(
    Object.fromEntries(
      Object.entries(MASTER_RANGES).map(([key, [min, max]]) => [
        key,
        z.number().min(min).max(max).optional(),
      ]),
    ) as Record<keyof typeof MASTER_RANGES, z.ZodOptional<z.ZodNumber>>,
  )
  .describe(
    'the master section: low shelf (lowDb, lowHz), mid peak (midDb, midHz), high shelf (highDb, highHz) the glue compressor (compThresholdDb, compRatio, compAttackMs, compReleaseMs, compMakeupDb) and width (the side of the mix scaled, 0 mono to 2, before the limiter); omit a field to keep it',
  )

/** `synth_mod`'s `set` (#95). */
const lfoInput = z
  .strictObject({
    index: z
      .int()
      .min(0)
      .max(LFO_COUNT - 1)
      .describe(`LFO 1–${LFO_COUNT} as 0–${LFO_COUNT - 1}`),
    shape: z
      .enum(LFO_SHAPES)
      .optional()
      .describe(
        'random steps to a new value each cycle; smooth glides to one; drift is a random walk; lorenz is chaos, with no phase to restart. Those four never repeat',
      ),
    rateHz: z
      .number()
      .min(LFO_RATE_MIN_HZ)
      .max(LFO_RATE_MAX_HZ)
      .optional()
      .describe(`free rate, ${LFO_RATE_MIN_HZ}–${LFO_RATE_MAX_HZ} Hz (used while sync is null)`),
    sync: divisionInput
      .nullable()
      .optional()
      .describe('one cycle per this division of the beat (synth_clock), or null for the free rate'),
  })
  .describe('one LFO by index; omit a field to keep it')

const followerInput = z
  .strictObject({
    engine: engineId.optional().describe('the engine whose strip it listens to'),
    attackMs: ranged(FOLLOWER_RANGES.attackMs),
    releaseMs: ranged(FOLLOWER_RANGES.releaseMs),
  })
  .describe('the envelope follower, field by field')

const macroInput = z.strictObject({
  index: z
    .int()
    .min(0)
    .max(MACRO_COUNT - 1)
    .describe(`macro knob 1–${MACRO_COUNT} as 0–${MACRO_COUNT - 1}`),
  value: z.number().min(0).max(1),
})

const assignInput = z
  .strictObject({
    source: modSourceSchema.describe(
      `{ kind: lfo, index 0–${LFO_COUNT - 1} } (swings −1..1), { kind: follower } or { kind: macro, index 0–${MACRO_COUNT - 1} } (0..1)`,
    ),
    target: modTargetSchema.describe(
      '{ kind: param, engine, param } (a continuous engine param), { kind: insert, engine, slot, param } (a knob of the insert, never a pick such as the shaper’s curve or the resonator’s ratios) or { kind: strip, engine, control: levelDb | pan | sendReverb | sendDelay | sendDrive }',
    ),
    depth: z
      .number()
      .min(-1)
      .max(1)
      .describe('−1..1 of the target’s range, swung around the knob’s value'),
  })
  .describe('an assignment: one per target, a new one replaces it')

/** The `synth_*` tools (D7): the instrument's engines, in app mode (the UI mirrors them) and headless. */
export function registerSynthTools(server: McpServer, manager: BackendManager): void {
  server.registerTool(
    'synth_list_engines',
    {
      title: 'List synth engines',
      description:
        "The instrument's synthesis engines (subtractive, fm, wavetable, additive, sampler, granular, physical, vowel, drum, organ, fm4): each one's params with ranges, units and current values, its factory and user presets, whether it is active and playable now. One engine is active at a time. Never boots SC.",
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
    'synth_randomize',
    {
      title: 'Roll the engine knobs',
      description: `Find a sound without turning every knob. mutate nudges the engine's knobs around where they are, by up to \`spread\` of each knob's travel (default ${DEFAULT_ROLL_SPREAD}); randomize throws them anywhere in a safe range (and the picks and switches with them: the physical model, the unison count, the sampler's loop, the drum's piece, fm4's algorithm, sync, lock; never the drum's map); back puts the engine's params back to how they were before the last roll (one step: knobs turned since go back too; forgotten on a preset load or Init; with nothing kept it changes nothing and answers moved {} and canGoBack false). Knobs in a locked group stay put: groups are ${PARAM_GROUP_IDS.join(', ')}; with no \`locked\`, the app's own locks apply (headless: ${DEFAULT_ROLL_LOCKS.join(' and ')}), and \`locked: []\` rolls everything. Root and tune never roll. The reply gives the seed, what moved and the engine's params: the same seed on the same params is the same roll, so keep the seed of a roll you like. In app mode the knobs move. Works with SC off; never boots it. Play it with synth_play_notes.`,
      inputSchema: z.strictObject({
        mode: z.enum([...ROLL_MODES, 'back']),
        engine: engineId.optional().describe('default: the active engine'),
        spread: z.number().min(0).max(1).optional().describe('mutate only: 0–1 of the knob travel'),
        seed: z.int().min(0).max(ROLL_SEED_MAX).optional().describe('repeat a roll'),
        locked: z
          .array(z.enum(PARAM_GROUP_IDS as [string, ...string[]]))
          .max(PARAM_GROUP_IDS.length)
          .optional(),
      }),
    },
    async ({ mode, engine, spread, seed, locked }) => {
      try {
        const backend = await engineSide(manager, false)
        const { state, rolled } = await backend.engine({
          op: 'randomize',
          mode,
          ...(engine === undefined ? {} : { engine }),
          ...(spread === undefined ? {} : { spread }),
          ...(seed === undefined ? {} : { seed }),
          ...(locked === undefined ? {} : { locked }),
        })
        const target = rolled?.engine ?? engine ?? state.activeEngine
        return ok({
          mode: backend.mode,
          rolled: rolled?.mode ?? mode,
          seed: rolled?.seed ?? null,
          moved: rolled?.params ?? {},
          canGoBack: state.rollBack?.includes(target) ?? false,
          ...engineState(state, target),
        })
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
    'synth_variations',
    {
      title: 'Hear several rolls',
      description: `Audition rolls before keeping one: makes up to ${MAX_VARIATIONS} seeded rolls of the active engine (or of \`engine\`, which is selected first and stays active), plays the same phrase on each in turn with capture, and answers each seed with what was heard: peak and RMS dB, spectral centroid (Hz), silent, the capture's WAV path (for sc_analyze_wav) and overlap (the engine was still sounding when that candidate began, so its capture may hold some of it). mode, spread and locked are given once for the round and mean what they mean for synth_randomize (no locked: the app's own locks, headless ${DEFAULT_ROLL_LOCKS.join(' and ')}). Seeds: give \`seeds\`, or \`count\` (default ${DEFAULT_VARIATIONS}) drawn from one base \`seed\` (drawn if absent and answered as baseSeed; the same base is the same round). After each candidate the engine's params go back to where they were, even if its play fails, and the round leaves the step back as it found it. Each roll is the one synth_randomize makes with that seed, mode, spread and locked from the same params, so keep a candidate by passing them there. The phrase ends within ${MAX_VARIATION_SECONDS} s. Boots SC if needed. In app mode the knobs move while it plays.`,
      inputSchema: z.strictObject({
        mode: z.enum(ROLL_MODES),
        notes: z
          .array(phraseNote)
          .min(1)
          .max(MAX_PLAY_NOTES)
          .describe('the phrase each candidate plays'),
        engine: engineId.optional().describe('default: the active engine'),
        seeds: z
          .array(z.int().min(0).max(ROLL_SEED_MAX))
          .min(1)
          .max(MAX_VARIATIONS)
          .optional()
          .describe('the rolls to hear, one candidate each (not with count or seed)'),
        count: z
          .int()
          .min(1)
          .max(MAX_VARIATIONS)
          .optional()
          .describe(`candidates drawn from the base seed (default ${DEFAULT_VARIATIONS})`),
        seed: z
          .int()
          .min(0)
          .max(ROLL_SEED_MAX)
          .optional()
          .describe('the base seed count draws the round from'),
        spread: z.number().min(0).max(1).optional().describe('mutate only: 0–1 of the knob travel'),
        locked: z
          .array(z.enum(PARAM_GROUP_IDS as [string, ...string[]]))
          .max(PARAM_GROUP_IDS.length)
          .optional(),
      }),
    },
    async ({ mode, notes, engine, seeds, count, seed, spread, locked }) => {
      try {
        // Checked whole before anything boots or switches: a bad round changes nothing.
        if (seeds !== undefined && (count !== undefined || seed !== undefined)) {
          throw new Error('give seeds, or count and a base seed, not both')
        }
        const phrase = engineCommandSchema.parse({ op: 'playNotes', notes: phraseFrom(notes) })
        // Narrows the parsed union; a playNotes command always parses as one.
        if (phrase.op !== 'playNotes') throw new Error('not a phrase')
        const end = Math.max(...phrase.notes.map((note) => note.start + note.duration))
        if (end > MAX_VARIATION_SECONDS) {
          throw new Error(
            `the phrase must end within ${MAX_VARIATION_SECONDS} s (it ends at ${end} s)`,
          )
        }
        let round: readonly number[]
        let baseSeed: number | undefined
        if (seeds !== undefined) {
          round = seeds
        } else {
          baseSeed = seed ?? Math.floor(Math.random() * (ROLL_SEED_MAX + 1))
          round = variationSeeds(baseSeed, count ?? DEFAULT_VARIATIONS)
        }
        // One backend for the whole round, so every put-back reaches the rack that rolled.
        const backend = await engineSide(manager, true)
        if (engine) await backend.engine({ op: 'select', engine })
        const target = engine ?? (await activeEngine(backend))
        const { variations, params } = await runVariations(backend, {
          engine: target,
          mode,
          seeds: round,
          notes: phrase.notes,
          spread,
          locked,
        })
        return ok({
          mode: backend.mode,
          engine: target,
          rolled: mode,
          ...(baseSeed === undefined ? {} : { baseSeed }),
          variations,
          params,
        })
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
        // The sample's facts; its overview's 256 peaks (#132) are the window's to draw.
        const facts = sample && { ...sample, peaks: undefined }
        return ok({ mode: backend.mode, engine: target, sample: facts })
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
        "An engine's presets (default: the active engine). list: the factory and user presets and which one is current (dirty = knobs moved off it). load: a factory or user preset. save: the engine's current settings as a user preset (overwrites one of that name; factory names are read-only). delete: a user preset. init: every param back to its default and no current preset; the engine's inserts, sends and playing settings (arp, scale, chord, voice mode) go back to their defaults too. Shared with the app's preset bar. Works with SC off.",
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

  server.registerTool(
    'synth_perform',
    {
      title: 'Performance settings',
      description:
        "An engine's performance block (default: the active engine) and the global transpose: voice mode and glide, scale lock, chord mode and the arpeggiator with its arp pattern (a row of cells that play, rest or tie, each optionally accented). get: the block. set: change part of it — the fields of the preset's `performance` block, omit one to keep it — and/or the transpose (whole semitones, ±24, every engine). It is part of the preset (a change marks it dirty; synth_presets save keeps it). Live notes (the keyboard, MIDI, synth_note) pass transpose → scale lock → chord → arp → voice mode; synth_play_notes phrases play as written. Every field is checked first, so a bad one changes nothing. In app mode the window follows. Works with SC off; never boots it.",
      inputSchema: z.strictObject({
        action: z.enum(['get', 'set']),
        engine: engineId.optional(),
        performance: performanceInput.optional(),
        transpose: z
          .int()
          .min(-TRANSPOSE_MAX)
          .max(TRANSPOSE_MAX)
          .optional()
          .describe('global, semitones; live notes only'),
      }),
    },
    async (args) => {
      try {
        // Checked whole, strictly, before anything changes (the backend checks it again).
        const request = performParamsSchema.parse(withoutUndefined(args))
        const backend = await engineSide(manager, false)
        const state = await backend.perform(request)
        const active =
          request.engine === undefined || state.engine === (await activeEngine(backend))
        return ok({ mode: backend.mode, ...state, active })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_clock',
    {
      title: 'The clock',
      description: `The clock the arp steps on (global, not per preset). get: tempo, source (internal or midi), locked (following ticks), running, sync (internal, waiting, locked, lost). set: the internal tempo (${BPM_MIN}–${BPM_MAX} BPM, 0.1 steps) and/or the source — midi follows MIDI clock in on the app's MIDI input (app mode only: headless has no MIDI input). tap: one tap of tap tempo (four taps set it). Works with SC off; never boots it.`,
      inputSchema: z.strictObject({
        action: z.enum(['get', 'set', 'tap']),
        bpm: z.number().min(BPM_MIN).max(BPM_MAX).optional(),
        source: z.enum(CLOCK_SOURCES).optional(),
      }),
    },
    async (args) => {
      try {
        const request = clockParamsSchema.parse(withoutUndefined(args))
        const backend = await engineSide(manager, false)
        return ok({ mode: backend.mode, ...(await backend.clock(request)) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_mix',
    {
      title: 'The mix',
      description: `The mix every engine plays into (global, not per preset, except each strip's three sends and its inserts, which travel with the engine's preset). get: every engine's channel strip (level, pan, mute, solo, sendReverb, sendDelay, sendDrive, and toBench: the share of it that plays through the Bench instead of the mix), its four insert slots (null = empty; else type, bypass, params; inserts also lists the chains of reverb, delay and drive, each on what the strips send that return, before it, and of master, on the whole mix before the master section: those four are global, never a preset's), the reverb, delay and drive returns, the master section, and delta (the insert delta listen plays, or null). set: change part of it — name only what moves; every field is checked first (an insert param the effect lacks included), so one bad field changes nothing. Insert slot changes apply in order, so a slot can get its type then its params in one call; moves (reorders) apply after them. Every insert has a dry/wet mix, 0 (dry) to 1 (wet). Inserts: ${INSERT_CATALOG}. delta: { engine, slot } plays only what that insert adds or takes away (its wet minus its dry, whatever its mix; silence when bypassed), for one insert at a time; null ends it. It applies last, needs SC running, is never stored and never marks a preset dirty, and ends by itself when that insert is cleared, replaced, moved or bypassed, when its engine loads a preset, or with a Stop all. In app mode the window follows. Works with SC off (but turning delta on needs it running); never boots it. Hear it with synth_play_notes capture: true.`,
      inputSchema: z.strictObject({
        action: z.enum(['get', 'set']),
        strips: z.partialRecord(engineId, stripInput).optional().describe('by engine'),
        inserts: z
          .partialRecord(insertOwner, z.array(insertSlotInput).min(1).max(INSERT_SLOTS))
          .optional()
          .describe('by engine, or reverb, delay, drive or master: the slot changes, in order'),
        moves: z
          .partialRecord(insertOwner, z.array(insertMoveInput).min(1))
          .optional()
          .describe(
            'by engine, or reverb, delay, drive or master: reorders, applied after the slot changes, in order',
          ),
        returns: z
          .strictObject({
            reverb: reverbInput.optional(),
            delay: delayInput.optional(),
            drive: driveInput.optional(),
          })
          .optional(),
        master: masterInput.optional(),
        delta: deltaInput.nullable().optional(),
      }),
    },
    async (args) => {
      try {
        // Checked whole, strictly, before anything changes (the backend checks it again).
        const request = mixParamsSchema.parse(withoutUndefined(args))
        const backend = await engineSide(manager, false)
        return ok({ mode: backend.mode, ...(await backend.mix(request)) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_mod',
    {
      title: 'Modulation',
      description: `The modulators and their assignments (global, except assignments onto an engine's params, inserts or sends, which travel with its preset). get: the four LFOs (shape, rateHz, sync), the envelope follower (engine, attackMs, releaseMs), the eight macro knobs (0..1) and every assignment with its id. set: LFOs and macros by index, the follower, assignments to add (assign: one per target, a new one replaces it; the target's knob keeps its place and the modulation swings around it by depth × the target's range) and to remove (unassign: by id or by target). Removals run before additions. Every field is checked first (a target that can't be modulated included), so one bad field changes nothing (one limit: if scsynth runs out of control buses part-way through the assignments, the parts before it stand). A knob on a modulated target moves the assignment's centre. Works with SC off; never boots it.`,
      inputSchema: z.strictObject({
        action: z.enum(['get', 'set']),
        lfos: z.array(lfoInput).min(1).max(LFO_COUNT).optional(),
        follower: followerInput.optional(),
        macros: z.array(macroInput).min(1).max(MACRO_COUNT).optional(),
        assign: z.array(assignInput).min(1).optional(),
        unassign: z
          .array(
            z.union([z.string().min(1).describe('an assignment id, from get'), modTargetSchema]),
          )
          .min(1)
          .optional()
          .describe('assignments to remove, by id or by target'),
      }),
    },
    async (args) => {
      try {
        const request = modParamsSchema.parse(withoutUndefined(args))
        const backend = await engineSide(manager, false)
        return ok({ mode: backend.mode, ...(await backend.mod(request)) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  // One kick on each beat of a default 16-step 1/16 track, then play: the description's one example.
  const FOUR_ON_THE_FLOOR = JSON.stringify({
    steps: [0, 4, 8, 12].map((index) => ({
      op: 'step',
      engine: 'drum',
      index,
      notes: [{ note: 36, velocity: 110, gate: 0.5 }],
    })),
    transport: { play: true },
  })

  server.registerTool(
    'synth_seq',
    {
      title: 'The sequencer',
      description: `The step sequencer: sixteen patterns in a bank (the live slot is current), each with a track per engine (length 1-${TRACK_LENGTH_MAX} steps, a division such as 1/16, up to ${PATTERN_BARS_MAX} bars), a step holding notes (note, velocity 1-127, gate in steps), a probability and a nudge. No arguments: the state — playing, countingIn, current, queued, following, chainPosition, mutes, the chain, the live pattern in full, a summary of each slot, recordArmed, the metronome, the saved set names, kept (notes in Keep's buffer) — and position (bar, beat and each track's step now). pattern: n adds slot n's whole pattern as read. Otherwise name the parts that change, all checked first so one bad part changes nothing, applied in this order: set.load, steps, chain, mutes, metronome, record, keep, set.save/set.delete, transport (stop, then queue, then play). steps: edits in order, each on a slot (default the live one): step (engine, index, then notes/probability/nudge/locks to set), clearStep, track (length, division), bars, pattern (a whole one), clearPattern. chain: links and loop. transport: play, stop, queue n (the slot takes over at the live pattern's bar line; null cancels). mutes: engine → true silences that track's steps only (live keys, the arp and phrases still sound; not stored). record: arm or disarm (play from stopped then counts in one bar). keep: true turns Keep's last notes into steps. metronome: on, level. set: save, load or delete a named bank. Four on the floor on the Drum (a kick is C, note 36; a track is 16 steps of 1/16 by default), then play: ${FOUR_ON_THE_FLOOR}. Everything but play works with SC off; play boots SC. In app mode the window follows.`,
      inputSchema: seqParamsSchema,
    },
    async (args) => {
      try {
        // Checked whole, strictly, before anything changes (the backend checks it again).
        const request = seqParamsSchema.parse(withoutUndefined(args))
        const backend = await engineSide(manager, request.transport?.play === true)
        return ok({ mode: backend.mode, ...(await backend.seq(request)) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'synth_note',
    {
      title: 'Hold or release live notes',
      description: `Live notes on the active engine, as a key on a keyboard (source mcp): on presses notes and holds them, off lets them go, release lets go of every note held this way. Unlike synth_play_notes (a timed phrase that plays as written), a live note passes the note pipeline — transpose, scale lock, chord mode, the arp and the voice mode (synth_perform) — so holding a chord with the arp on plays an arpeggio on the clock until it is released (or, latched, until the arp is turned off). Up to ${MAX_LIVE_NOTES} notes a call. on boots SC if needed; off and release never do. In app mode the keyboard strip lights up.`,
      inputSchema: z.strictObject({
        action: z.enum(['on', 'off', 'release']),
        notes: z.array(noteInput).min(1).max(MAX_LIVE_NOTES).optional(),
        velocity: z
          .number()
          .int()
          .min(1)
          .max(127)
          .optional()
          .describe(`1–127, for on (default ${DEFAULT_VELOCITY})`),
      }),
    },
    async ({ action, notes, velocity }) => {
      try {
        if (action === 'release') {
          const backend = await engineSide(manager, false)
          await backend.engine({ op: 'releaseSource', source: LIVE_SOURCE })
          return ok({ mode: backend.mode, action })
        }
        if (!notes) throw new Error(`synth_note ${action} needs notes`)
        // Every name read before anything boots: a bad one changes nothing.
        const numbers = notes.map(noteNumber)
        const backend = await engineSide(manager, action === 'on')
        if (action === 'on') {
          const pressed: number[] = []
          for (const note of numbers) {
            try {
              await backend.engine({
                op: 'noteOn',
                note,
                velocity: velocity ?? DEFAULT_VELOCITY,
                source: LIVE_SOURCE,
              })
            } catch (err) {
              // Let go of what this call pressed, note by note: other sessions play as mcp too.
              for (const held of pressed) {
                await backend
                  .engine({ op: 'noteOff', note: held, source: LIVE_SOURCE })
                  .catch(() => {})
              }
              const released = pressed.length > 0 ? `; released ${pressed.join(', ')}` : ''
              throw new Error(`synth_note on: note ${note} failed: ${errorText(err)}${released}`)
            }
            pressed.push(note)
          }
        } else {
          // Every note gets its release, whichever of them fails.
          const failed: string[] = []
          for (const note of numbers) {
            await backend
              .engine({ op: 'noteOff', note, source: LIVE_SOURCE })
              .catch((err: unknown) => failed.push(`${note} (${errorText(err)})`))
          }
          if (failed.length > 0) {
            throw new Error(`synth_note off: could not release ${failed.join(', ')}`)
          }
        }
        return ok({ mode: backend.mode, action, notes: numbers })
      } catch (err) {
        return fail(err)
      }
    },
  )
}

/**
 * `args` without the keys the SDK left undefined, at every depth (arrays
 * included): the protocol's schemas refuse an undefined field.
 */
function withoutUndefined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, definedOnly(value)]],
    ),
  )
}

function definedOnly(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(definedOnly)
  if (typeof value === 'object' && value !== null) {
    return withoutUndefined(value as Record<string, unknown>)
  }
  return value
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
