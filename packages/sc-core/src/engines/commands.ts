import { z } from 'zod'
import { ENGINE_IDS, type EngineId, getEngine } from './catalog.js'
import {
  learnTargetSchema,
  MIDI_CC_MAX,
  MIDI_CHANNEL_MAX,
  MIDI_CHANNEL_MIN,
} from './mix/midi-learn.js'
import { velocityCurvePatchSchema } from './mix/velocity-curve.js'
import { PAD_DEGREE_MAX, PAD_DEGREE_MIN } from './perform/scale.js'
import { PARAM_GROUP_IDS, ROLL_MODES, ROLL_SEED_MAX } from './randomize.js'
import { SLICE_MAX } from './slices.js'
import { isTrackSource, TRACK_SOURCE_PREFIX } from './track-source.js'

/**
 * The engine command schema — every engine op the renderer (IPC `sc:engine`),
 * the MCP client (WS `engine`) and headless MCP (`Backend.engine()`) can send,
 * as one zod discriminated union on `op`. Validation is structural: whether a
 * param id exists on the engine, and clamping its value, is the rack's job
 * against the catalog. Objects are strict so a misspelt optional field
 * (`captrue`) fails loudly instead of being silently dropped.
 */

export const MAX_PLAY_NOTES = 128
export const MAX_PLAY_SECONDS = 30
export const MAX_PRESET_NAME = 64

export const engineIdSchema = z.enum(ENGINE_IDS)

const midiNote = z.number().int().min(0).max(127)
/** 1–127: a MIDI note-on at velocity 0 is a note-off and must arrive as one. */
const velocity = z.number().int().min(1).max(127)
/**
 * The synthetic source that owns the arp's step voices (47.5): a key-up never
 * cuts a sounding step. Only the rack's own arp plays as it — never a command.
 */
export const ARP_SOURCE = 'arp'

/**
 * Who holds the note (`typing`, `midi:<port>`, `mcp`…), so one input can be
 * released alone. Never ARP_SOURCE: no input may play, hold a pedal or release
 * notes as the arp (the rack's arp reaches its voices past this schema). Never
 * a track's source either (#126, track-source.ts): the sequencer's scheduled
 * notes reach the rack past this schema too.
 */
const source = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => value !== ARP_SOURCE, {
    message: `source '${ARP_SOURCE}' is reserved for the arp's own step voices`,
  })
  .refine((value) => !isTrackSource(value), {
    message: `sources under '${TRACK_SOURCE_PREFIX}' are reserved for the sequencer's tracks`,
  })
/**
 * The pedal ops (#169: sostenuto and soft beside sustain), each `{ op, on, source? }`. This
 * is the order the pedals go up when an input is let go (a gone WS client, a crashed window,
 * a MIDI input): sustain first.
 */
export const PEDAL_OPS = ['sustain', 'sostenuto', 'soft'] as const
export type PedalOp = (typeof PEDAL_OPS)[number]

export function isPedalOp(op: unknown): op is PedalOp {
  return (PEDAL_OPS as readonly unknown[]).includes(op)
}

/** A chord pad's octave: MIDI's, C-1 (0) to C9 (120). */
export const PAD_OCTAVE_MIN = -1
export const PAD_OCTAVE_MAX = 9
/** A bare param id — the `engine.param` namespacing is resolved before a command is built. */
const paramId = z.string().regex(/^[a-z][A-Za-z0-9]*$/)
const presetName = z.string().trim().min(1).max(MAX_PRESET_NAME)

/** Only engines that read a loaded sample accept one. */
const sampleEngine = engineIdSchema.refine((id) => getEngine(id).needs.includes('sample'), {
  message: 'engine does not play samples',
})

const playedNote = z
  .strictObject({
    note: midiNote,
    velocity: velocity.default(100),
    /** Seconds from the start of the phrase. */
    start: z.number().min(0),
    duration: z.number().positive(),
  })
  .refine((n) => n.start + n.duration <= MAX_PLAY_SECONDS, {
    message: `notes must end within ${MAX_PLAY_SECONDS} s`,
  })

/** User presets; the engine defaults to the active one. Factory names are read-only (store). */
const presetsCommand = z.discriminatedUnion('action', [
  z.strictObject({
    op: z.literal('presets'),
    action: z.literal('list'),
    engine: engineIdSchema.optional(),
  }),
  z.strictObject({
    op: z.literal('presets'),
    action: z.literal('load'),
    engine: engineIdSchema.optional(),
    name: presetName,
  }),
  /** Init: every param back to its default, and no current preset. */
  z.strictObject({
    op: z.literal('presets'),
    action: z.literal('init'),
    engine: engineIdSchema.optional(),
  }),
  z.strictObject({
    op: z.literal('presets'),
    action: z.literal('save'),
    engine: engineIdSchema.optional(),
    name: presetName,
  }),
  z.strictObject({
    op: z.literal('presets'),
    action: z.literal('delete'),
    engine: engineIdSchema.optional(),
    name: presetName,
  }),
])

/**
 * A roll of `engine`'s knobs (default: the active engine) (#142): `mutate`
 * nudges them by `spread` of their travel, `randomize` throws them anywhere
 * safe, `back` puts back what the last roll replaced. `locked` groups stay
 * put (absent: the owner's default); the same `seed` on the same params is
 * the same roll (absent: one is drawn, and the result names it). An
 * `audition` (#143, `synth_variations`) is the same roll, heard and then put
 * back by its caller: it keeps no step back, so `back` still takes the last
 * roll the player kept. A `back` is never an audition.
 */
const randomizeCommand = z
  .strictObject({
    op: z.literal('randomize'),
    engine: engineIdSchema.optional(),
    mode: z.enum([...ROLL_MODES, 'back']),
    spread: z.number().min(0).max(1).optional(),
    seed: z.int().min(0).max(ROLL_SEED_MAX).optional(),
    locked: z
      .array(z.enum(PARAM_GROUP_IDS as [string, ...string[]]))
      .max(PARAM_GROUP_IDS.length)
      .optional(),
    audition: z.boolean().optional(),
  })
  .refine((cmd) => cmd.mode !== 'back' || cmd.audition === undefined, {
    message: 'a back is never an audition',
    path: ['audition'],
  })

/**
 * The Sampler's slices (#132, slices.ts): cut its sample into a kit of up to
 * sixteen, or clear them. Always the sampler's: no other engine has slices.
 */
const slicesCommand = z.discriminatedUnion('action', [
  /** That many slices of one length. Works with SC off. */
  z.strictObject({
    op: z.literal('slices'),
    action: z.literal('equal'),
    count: z.number().int().min(1).max(SLICE_MAX),
  }),
  /** Cut at the loaded sample's onsets (a WAV file only; needs SC running). */
  z.strictObject({ op: z.literal('slices'), action: z.literal('detect') }),
  /** Each slice's start, 0..1 of the sample: where a drag left them. The rack puts them in order. */
  z.strictObject({
    op: z.literal('slices'),
    action: z.literal('set'),
    points: z.array(z.number().min(0).max(1)).min(1).max(SLICE_MAX),
  }),
  /** No slices: the Sampler plays its sample whole again. */
  z.strictObject({ op: z.literal('slices'), action: z.literal('clear') }),
])

export const engineCommandSchema = z.discriminatedUnion('op', [
  randomizeCommand,
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('select'), engine: engineIdSchema }),
  /** Params of `engine` (default: the active engine); stored even while SC is off. */
  z.strictObject({
    op: z.literal('setParams'),
    engine: engineIdSchema.optional(),
    params: z.record(paramId, z.number()),
  }),
  z.strictObject({ op: z.literal('noteOn'), note: midiNote, velocity, source }),
  /** Routed to whichever engine owns the note, so held notes ring out across a switch. */
  z.strictObject({ op: z.literal('noteOff'), note: midiNote, source }),
  z.strictObject({ op: z.literal('releaseSource'), source }),
  /**
   * A chord pad (#164): `source` pressed or let go of pad `degree`, which the
   * rack voices from the active engine's scale and chord settings, its root in
   * MIDI `octave` (C4 = 60 is octave 4). A press needs the octave and a
   * velocity; a release needs neither: it lets go of what the press started.
   */
  z
    .strictObject({
      op: z.literal('pad'),
      degree: z.int().min(PAD_DEGREE_MIN).max(PAD_DEGREE_MAX),
      on: z.boolean(),
      octave: z.int().min(PAD_OCTAVE_MIN).max(PAD_OCTAVE_MAX).optional(),
      velocity: velocity.optional(),
      source,
    })
    .refine((cmd) => !cmd.on || (cmd.octave !== undefined && cmd.velocity !== undefined), {
      message: 'a pad press needs an octave and a velocity',
    }),
  /**
   * `source`'s pedal (#29): a note-off sustains while any source's pedal is
   * down. Without a source it is the one default pedal.
   */
  z.strictObject({ op: z.literal('sustain'), on: z.boolean(), source: source.optional() }),
  /**
   * `source`'s sostenuto (#169, CC66): holds the notes of its source sounding
   * as it goes down. Without a source it is the default pedal.
   */
  z.strictObject({ op: z.literal('sostenuto'), on: z.boolean(), source: source.optional() }),
  /** `source`'s soft pedal (#169, CC67): its live notes started while down play softer. */
  z.strictObject({ op: z.literal('soft'), on: z.boolean(), source: source.optional() }),
  /** Normalized wheel position; the engine's `bendRange` turns it into semitones. */
  z.strictObject({ op: z.literal('bend'), value: z.number().min(-1).max(1) }),
  z.strictObject({ op: z.literal('mod'), value: z.number().min(0).max(1) }),
  z.strictObject({ op: z.literal('allNotesOff') }),
  /**
   * A control change from a MIDI input (#93): it binds the knob waiting to
   * learn, or moves the knob mapped to it (pickup permitting). The wheel
   * (CC1) and the pedals (CC64, CC66, CC67) arrive as `mod`, `sustain`,
   * `sostenuto` and `soft`, never as this.
   */
  z.strictObject({
    op: z.literal('cc'),
    channel: z.number().int().min(MIDI_CHANNEL_MIN).max(MIDI_CHANNEL_MAX),
    controller: z.number().int().min(0).max(MIDI_CC_MAX),
    value: z.number().int().min(0).max(MIDI_CC_MAX),
  }),
  /** Arm a knob: the next learnable controller binds it (#93). Null: stop waiting. */
  z.strictObject({ op: z.literal('learn'), target: learnTargetSchema.nullable() }),
  /** Drop the knob's mapping (#93). */
  z.strictObject({ op: z.literal('unlearn'), target: learnTargetSchema }),
  /**
   * The curve a MIDI input's notes play through (#168) and the soft pedal's
   * depth (#169); each field left out is kept, but one with none is a sender's bug.
   */
  z
    .strictObject({ op: z.literal('velocityCurve'), ...velocityCurvePatchSchema.shape })
    .refine(({ op: _op, ...patch }) => Object.keys(patch).length > 0, {
      message: 'a velocity curve patch needs a curve, a fixed velocity or a soft depth',
    }),
  /** A timed phrase on the active engine; `capture` records it and returns the analysis. */
  z.strictObject({
    op: z.literal('playNotes'),
    notes: z.array(playedNote).min(1).max(MAX_PLAY_NOTES),
    capture: z.boolean().optional(),
  }),
  /** An absolute path, or null: back to SuperCollider's bundled default sample (works with SC off). */
  z.strictObject({
    op: z.literal('loadSample'),
    engine: sampleEngine.optional(),
    path: z.string().min(1).max(4096).nullable(),
  }),
  slicesCommand,
  presetsCommand,
])

/** `<engine>.<param>`: an engine id, then one param id. */
const NAMESPACED_PARAM = /^([a-z]+)\.([a-z][A-Za-z0-9]*)$/

/**
 * Resolve namespaced param keys (`fm.index`, D7) into per-engine `setParams`
 * batches of bare param ids. Every key is checked against the catalog first,
 * and one bad key rejects the whole set — so a caller that validates before it
 * applies never applies half of a change.
 */
export function splitEngineParams(
  values: Readonly<Record<string, number>>,
): Partial<Record<EngineId, Record<string, number>>> {
  const byEngine: Partial<Record<EngineId, Record<string, number>>> = {}
  for (const [key, value] of Object.entries(values)) {
    if (!NAMESPACED_PARAM.test(key)) {
      throw new Error(`unknown param '${key}' (engine params are <engine>.<param>, e.g. fm.index)`)
    }
    const [engineId = '', paramId = ''] = key.split('.')
    const engine = engineIdSchema.safeParse(engineId)
    if (!engine.success) throw new Error(`unknown param '${key}': no engine '${engineId}'`)
    if (!getEngine(engine.data).params.some((param) => param.id === paramId)) {
      throw new Error(`unknown param '${key}': engine '${engine.data}' has no param '${paramId}'`)
    }
    if (!Number.isFinite(value)) throw new Error(`param '${key}' must be a finite number`)
    byEngine[engine.data] = { ...byEngine[engine.data], [paramId]: value }
  }
  return byEngine
}

export type EngineCommand = z.infer<typeof engineCommandSchema>
/** What a sender may write (defaults such as a played note's velocity still optional). */
export type EngineCommandInput = z.input<typeof engineCommandSchema>
export type EngineOp = EngineCommand['op']
