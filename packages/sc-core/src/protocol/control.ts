import { z } from 'zod'
import type { EngineId } from '../engines/catalog.js'
import { engineIdSchema } from '../engines/commands.js'
import { mixStateSchema, modStateSchema } from '../engines/mix/mix-state.js'
import {
  CLOCK_SOURCES,
  type ClockSource,
  type ClockState,
  clockSettingsPatchSchema,
} from '../engines/perform/clock-schema.js'
import { transposeSchema } from '../engines/perform/pipeline.js'
import {
  type PerformanceBlock,
  performancePatchSchema,
  performanceSchema,
} from '../engines/perform/schema.js'

/**
 * The WS control protocol between the running Electron app and the MCP server
 * — one schema module consumed by both sides, so the "shared live instrument"
 * speaks one validated language.
 *
 * v3 (#58): the `perform` and `clock` methods and events, and both in the app state (50.9).
 * v4 (#95): the `mix` and `mod` methods and events, and both in the app state.
 * v5 (#233): the `bench` method and event.
 * v6 (#136): the `seq` method and event.
 */
export const PROTOCOL_VERSION = 6

export {
  type BenchCommand,
  type BenchCommandInput,
  type BenchResult,
  benchCommandSchema,
} from '../bench/commands.js'
export type { BenchPatch } from '../bench/patch.js'
export {
  type MixParams,
  type MixSet,
  type MixState,
  type ModParams,
  type ModSet,
  type ModState,
  mixParamsSchema,
  modParamsSchema,
} from '../engines/mix/mix-state.js'
export {
  type SeqParams,
  type SeqPosition,
  type SeqSnapshot,
  type SeqState,
  type SeqSurfaceState,
  seqParamsSchema,
} from '../engines/perform/seq-request.js'

/** Well-known control port the app tries first; the lockfile is the source of truth. */
export const DEFAULT_CONTROL_PORT = 47110

export const helloSchema = z.object({
  type: z.literal('hello'),
  token: z.string().min(1),
  version: z.number(),
})
export type HelloMessage = z.infer<typeof helloSchema>

export const controlMethodSchema = z.enum([
  'status',
  'boot',
  'eval',
  'stopAll',
  'setVolume',
  'record',
  'postLog',
  'getState',
  'setParams',
  /** One engine command (`engineCommandSchema`) — the same union IPC `sc:engine` carries. */
  'engine',
  /** Get, or set part of, an engine's performance block and the global transpose (`performParamsSchema`). */
  'perform',
  /** Get the clock's status, set its tempo and source, or tap the tempo (`clockParamsSchema`). */
  'clock',
  /** Get the mix, or set part of it: strips, insert slots, returns, master section, delta listen (`mixParamsSchema`, #95, #174). */
  'mix',
  /** Get the modulation, or set part of it: LFOs, follower, macro knobs, assignments (`modParamsSchema`, #95). */
  'mod',
  /** One Bench command (`benchCommandSchema`, #233): the chain, the modulators, connections, snapshots, the patch. */
  'bench',
  /** The sequencer: steps, chain, transport, mutes, record, Keep, metronome, pattern sets; none reads its state (`seqParamsSchema`, #136). */
  'seq',
])
export type ControlMethod = z.infer<typeof controlMethodSchema>

export const requestSchema = z.object({
  id: z.number(),
  method: controlMethodSchema,
  params: z.unknown().optional(),
})
export type ControlRequest = z.infer<typeof requestSchema>

export const errorSchema = z.object({
  code: z.string(),
  message: z.string(),
})

export const responseSchema = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: errorSchema.optional(),
})
export type ControlResponse = z.infer<typeof responseSchema>

export const eventSchema = z.object({
  /**
   * `engine` = the rack's state (active engine, params, wheels, pedal); `voices` = its full voice set;
   * `perform` = the active engine's performance block and the transpose, on change; `clock` = the
   * clock (46.7) — which the app keeps off its broadcast to the MCP (the MCP reads it through status);
   * `mix` = the mix and `mod` = the modulation, each on change (#95); `bench` = the Bench's patch, on change (#233); `seq` = the sequencer's state without its position, on change (#136).
   */
  event: z.enum([
    'post',
    'meter',
    'status',
    'state',
    'stateChanged',
    'engine',
    'voices',
    'perform',
    'clock',
    'mix',
    'mod',
    'bench',
    'seq',
  ]),
  data: z.unknown(),
})
export type ControlEvent = z.infer<typeof eventSchema>

/** Anything the app may send over an established connection. */
export const serverFrameSchema = z.union([responseSchema, eventSchema])

/** One engine's performance block and the global transpose: what `perform` answers and sends (50.7, 50.9). */
export interface PerformState {
  readonly engine: EngineId
  readonly performance: PerformanceBlock
  /** Global (48.6): the same for every engine. */
  readonly transpose: number
}

export const performStateSchema = z.object({
  engine: engineIdSchema,
  performance: performanceSchema,
  transpose: transposeSchema,
})

/**
 * The clock as the MCP reads it (50.7): the `clock` event without its beat
 * and time base, which mean nothing a request later. `sync` tells waiting
 * from lost (46.2), which `locked` alone can't.
 */
export interface ClockStatus {
  readonly bpm: number
  readonly source: ClockSource
  readonly locked: boolean
  readonly running: boolean
  readonly sync: ClockState['sync']
}

export const clockStatusSchema = z.object({
  bpm: z.number(),
  source: z.enum(CLOCK_SOURCES),
  locked: z.boolean(),
  running: z.boolean(),
  sync: z.enum(['internal', 'waiting', 'locked', 'lost']),
})

/** The status part of a `clock` event. */
export function clockStatus(clock: ClockState): ClockStatus {
  const { bpm, source, locked, running, sync } = clock
  return { bpm, source, locked, running, sync }
}

export const appStateSchema = z.object({
  sessionState: z.string(),
  booted: z.boolean(),
  masterVolumeDb: z.number(),
  /** The mono check (#188): a listening aid, never stored, off after a restart. */
  masterMono: z.boolean(),
  /** Why the mono check last went off by itself (a recording started), until it is switched again; else null. */
  masterMonoNote: z.string().nullable(),
  lastEval: z.string().nullable(),
  activeEngine: engineIdSchema,
  /** The active engine's performance block and the transpose (50.9). */
  perform: performStateSchema,
  /** The clock's status when the state was read (50.9); the window follows the `clock` event. */
  clock: clockStatusSchema,
  /** The mix: strips, insert slots, returns, the master section and delta listen (#95, #174); the `mix` event follows it. */
  mix: mixStateSchema,
  /** The modulation: LFOs, follower, macro knobs and assignments (#95); the `mod` event follows it. */
  mod: modStateSchema,
})
export type AppState = z.infer<typeof appStateSchema>

export const evalParamsSchema = z.object({
  code: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
})

export const setVolumeParamsSchema = z.object({
  db: z.number().min(-90).max(6),
})

export const recordParamsSchema = z.object({
  seconds: z.number().min(0.1).max(60),
  name: z.string().max(120).optional(),
})

export const setParamsParamsSchema = z.object({
  params: z.record(z.string(), z.number()),
})

export const postLogParamsSchema = z.object({
  lines: z.number().int().min(1).max(2000).optional(),
})

/** A perform `set` (see performParamsSchema). */
export const performSetSchema = z
  .strictObject({
    action: z.literal('set'),
    engine: engineIdSchema.exactOptional(),
    performance: performancePatchSchema.exactOptional(),
    transpose: transposeSchema.exactOptional(),
  })
  .refine(
    (set) =>
      (set.performance !== undefined && Object.keys(set.performance).length > 0) ||
      set.transpose !== undefined,
    'a perform set must change something: a non-empty performance or a transpose',
  )
export type PerformSet = z.infer<typeof performSetSchema>

/**
 * The `perform` method (50.7): `get` an engine's block (default: the active
 * engine's) with the transpose, or `set` part of it — the same partial patch
 * a preset's block takes, plus the global transpose. A set is checked whole
 * before anything changes, and must change something.
 */
export const performParamsSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), engine: engineIdSchema.exactOptional() }),
  performSetSchema,
])
export type PerformParams = z.infer<typeof performParamsSchema>

/**
 * The `clock` method (50.7): `get` its status, `set` the internal tempo
 * (20-300) and the source, or `tap` the tempo (46.3). A set must change something.
 */
export const clockParamsSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get') }),
  z
    .strictObject({ action: z.literal('set'), ...clockSettingsPatchSchema.shape })
    .refine(
      (set) => set.bpm !== undefined || set.source !== undefined,
      'a clock set needs bpm or source',
    ),
  z.strictObject({ action: z.literal('tap') }),
])
export type ClockParams = z.infer<typeof clockParamsSchema>
