/**
 * The mix and the modulation as the MCP and the window read and patch them
 * (#95): one state shape and one request shape each, shared by the WS
 * protocol's `mix` and `mod` methods, the app state, the IPC channels and
 * the `synth_mix` / `synth_mod` tools. A set names the parts it changes and
 * is checked whole before anything moves. Browser-safe: zod, the mix modules
 * and the layout's slot count.
 */
import { z } from 'zod'
import { INSERT_SLOTS } from '../../server/layout.js'
import { engineIdSchema } from '../commands.js'
import { type Division, isDivision } from '../perform/divisions.js'
import {
  type DeltaTarget,
  INSERT_OWNERS,
  INSERT_TYPES,
  type Insert,
  type InsertOwner,
  insertOwnerSchema,
  insertPatchSchema,
} from './inserts.js'
import {
  DEFAULT_MASTER_SECTION,
  MASTER_RANGES,
  type MasterSection,
  masterPatchSchema,
} from './master.js'
import {
  assignmentRequestSchema,
  followerPatchSchema,
  LFO_COUNT,
  LFO_SHAPES,
  lfoPatchSchema,
  MACRO_COUNT,
  type ModulationState,
  macroValueSchema,
  modSourceSchema,
  modTargetSchema,
} from './modulation.js'
import {
  DEFAULT_RETURNS,
  delayPatchSchema,
  drivePatchSchema,
  REVERB_TYPES,
  type Returns,
  reverbPatchSchema,
} from './returns.js'
import { defaultStrips, type Strips, stripPatchSchema } from './strip.js'

/** Everything the mix holds: what `mix` answers, and the app state carries. */
export interface MixState {
  /** Each engine's channel strip: level, pan, mute, solo and its two sends. */
  readonly strips: Strips
  /** Each engine's four insert slots, in order (null: empty). */
  /** Every chain's four slots: the engines', then the returns' and the master's (#190). */
  readonly inserts: Readonly<Record<InsertOwner, readonly (Insert | null)[]>>
  readonly returns: Returns
  readonly master: MasterSection
  /** The insert delta listen plays (#174), or null. Never stored: it is gone after a restart. */
  readonly delta: DeltaTarget | null
}

/** The mix with nothing set: every strip at unity, every slot empty, the default returns, a flat master. */
export function defaultMixState(): MixState {
  return {
    strips: defaultStrips(),
    inserts: Object.fromEntries(
      INSERT_OWNERS.map((owner) => [owner, Array.from({ length: INSERT_SLOTS }, () => null)]),
    ) as Record<InsertOwner, (Insert | null)[]>,
    returns: DEFAULT_RETURNS,
    master: DEFAULT_MASTER_SECTION,
    delta: null,
  }
}

const division = z.custom<Division>(isDivision, 'not a division')

const slotIndex = z
  .int()
  .min(0)
  .max(INSERT_SLOTS - 1)

/** One insert by its strip and slot: delta listen's (#174). */
const deltaTargetSchema = z.strictObject({ engine: insertOwnerSchema, slot: slotIndex })

const stripStateSchema = z.object({
  levelDb: z.number(),
  pan: z.number(),
  mute: z.boolean(),
  solo: z.boolean(),
  sendReverb: z.number(),
  sendDelay: z.number(),
  sendDrive: z.number(),
  // An app from before #237 reports no Bench amount.
  toBench: z.number().default(0),
})

const insertSchema = z.object({
  type: z.enum(INSERT_TYPES),
  bypass: z.boolean(),
  params: z.record(z.string(), z.number()),
})

const masterStateSchema = z.object(
  Object.fromEntries(Object.keys(MASTER_RANGES).map((key) => [key, z.number()])) as Record<
    keyof MasterSection,
    z.ZodNumber
  >,
)

/** The mix state as the wire carries it (the app's `mix` answer, the app state's `mix`). */
export const mixStateSchema: z.ZodType<MixState> = z.object({
  strips: z.record(engineIdSchema, stripStateSchema),
  inserts: z.record(insertOwnerSchema, z.array(insertSchema.nullable()).length(INSERT_SLOTS)),
  returns: z.object({
    reverb: z.object({
      type: z.enum(REVERB_TYPES),
      size: z.number(),
      damp: z.number(),
      levelDb: z.number(),
      duck: z.number(),
    }),
    delay: z.object({
      division,
      feedback: z.number(),
      pingPong: z.boolean(),
      dampHz: z.number(),
      levelDb: z.number(),
      freeze: z.boolean(),
      brake: z.boolean(),
    }),
    drive: z.object({ driveDb: z.number(), levelDb: z.number() }),
  }),
  master: masterStateSchema,
  delta: deltaTargetSchema.nullable(),
})

/** The modulation state as the wire carries it (the app's `mod` answer, the app state's `mod`). */
export const modStateSchema: z.ZodType<ModulationState> = z.object({
  lfos: z
    .array(z.object({ shape: z.enum(LFO_SHAPES), rateHz: z.number(), sync: division.nullable() }))
    .length(LFO_COUNT),
  follower: z.object({ engine: engineIdSchema, attackMs: z.number(), releaseMs: z.number() }),
  macros: z.array(z.number()).length(MACRO_COUNT),
  assignments: z.array(
    z.object({
      id: z.string().min(1),
      source: modSourceSchema,
      target: modTargetSchema,
      depth: z.number(),
    }),
  ),
})

// ---- the mix request

const hasKeys = (value: object | undefined): boolean =>
  value !== undefined && Object.keys(value).length > 0

/**
 * One insert slot's change: `clear: true` empties it, else a new type (at its
 * defaults), bypass or params for the insert there (a type is needed for an
 * empty slot).
 */
export const insertSlotChangeSchema = z
  .strictObject({
    slot: slotIndex,
    clear: z.literal(true).exactOptional(),
    ...insertPatchSchema.shape,
  })
  .refine(
    ({ slot: _slot, clear, ...patch }) => (clear === true ? !hasKeys(patch) : hasKeys(patch)),
    'an insert slot change is clear: true, or a type, bypass or params',
  )
export type InsertSlotChange = z.infer<typeof insertSlotChangeSchema>

const stripPatches = z.partialRecord(engineIdSchema, stripPatchSchema)
const insertChanges = z.partialRecord(
  insertOwnerSchema,
  z.array(insertSlotChangeSchema).min(1).max(INSERT_SLOTS),
)

/** An insert's move from one slot to another; the ones between shift over (#90's reorder). */
export const insertMoveSchema = z.strictObject({ from: slotIndex, to: slotIndex })
export type InsertMove = z.infer<typeof insertMoveSchema>

/** A request's lists are bounded like its indexed parts: far above any real set, far below a flood. */
const MAX_INSERT_MOVES = 16
const MAX_ASSIGNMENT_CHANGES = 256

const insertMoves = z.partialRecord(
  insertOwnerSchema,
  z.array(insertMoveSchema).min(1).max(MAX_INSERT_MOVES),
)

/** A mix `set`: the parts it names, each a partial patch; it must change something. */
export const mixSetSchema = z
  .strictObject({
    action: z.literal('set'),
    strips: stripPatches.exactOptional(),
    inserts: insertChanges.exactOptional(),
    /** Applied after the slot changes, in order: a set can add an insert and place it. */
    moves: insertMoves.exactOptional(),
    returns: z
      .strictObject({
        reverb: reverbPatchSchema.exactOptional(),
        delay: delayPatchSchema.exactOptional(),
        drive: drivePatchSchema.exactOptional(),
      })
      .exactOptional(),
    master: masterPatchSchema.exactOptional(),
    /** Delta listen on one insert, or off (#174): applied last, after the moves. */
    delta: deltaTargetSchema.nullable().exactOptional(),
  })
  .refine(
    (set) =>
      Object.values(set.strips ?? {}).some(hasKeys) ||
      Object.values(set.inserts ?? {}).some((changes) => changes.length > 0) ||
      Object.values(set.moves ?? {}).some((moves) => moves.length > 0) ||
      hasKeys(set.returns?.reverb) ||
      hasKeys(set.returns?.delay) ||
      hasKeys(set.returns?.drive) ||
      hasKeys(set.master) ||
      set.delta !== undefined,
    'a mix set must change something: a strip, an insert slot, a move, a return, the master section or delta listen',
  )
export type MixSet = z.infer<typeof mixSetSchema>

/**
 * The `mix` method (#95): `get` the mix, or `set` part of it — the strips
 * (level, pan, mute, solo, sends), the insert slots and their order, the
 * returns, the master section and delta listen (#174). A set is checked
 * whole before anything changes.
 */
export const mixParamsSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get') }),
  mixSetSchema,
])
export type MixParams = z.infer<typeof mixParamsSchema>

// ---- the mod request

const lfoChange = z
  .strictObject({
    index: z
      .int()
      .min(0)
      .max(LFO_COUNT - 1),
    ...lfoPatchSchema.shape,
  })
  .refine(({ index: _index, ...patch }) => hasKeys(patch), 'an LFO change needs a field')

const macroChange = z.strictObject({
  index: z
    .int()
    .min(0)
    .max(MACRO_COUNT - 1),
  value: macroValueSchema,
})

/** A mod `set`: LFOs and macro knobs by index, the follower, assignments to add (one per target) and to remove (by id or target). */
export const modSetSchema = z
  .strictObject({
    action: z.literal('set'),
    lfos: z.array(lfoChange).min(1).max(LFO_COUNT).exactOptional(),
    follower: followerPatchSchema.exactOptional(),
    macros: z.array(macroChange).min(1).max(MACRO_COUNT).exactOptional(),
    assign: z.array(assignmentRequestSchema).min(1).max(MAX_ASSIGNMENT_CHANGES).exactOptional(),
    unassign: z
      .array(z.union([z.string().min(1).max(64), modTargetSchema]))
      .min(1)
      .max(MAX_ASSIGNMENT_CHANGES)
      .exactOptional(),
  })
  .refine(
    (set) =>
      set.lfos !== undefined ||
      hasKeys(set.follower) ||
      set.macros !== undefined ||
      set.assign !== undefined ||
      set.unassign !== undefined,
    'a mod set must change something: an LFO, the follower, a macro knob, or an assignment',
  )
export type ModSet = z.infer<typeof modSetSchema>

/**
 * The `mod` method (#95): `get` the modulation (LFOs, follower, macro knobs,
 * assignments), or `set` part of it. A set is checked whole before anything
 * changes; removals run before additions, so one set can move an assignment.
 */
export const modParamsSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get') }),
  modSetSchema,
])
export type ModParams = z.infer<typeof modParamsSchema>

export type { ModulationState as ModState }
/** The slot count, for the window (the layout's; browser-safe through here). */
export { INSERT_SLOTS }
