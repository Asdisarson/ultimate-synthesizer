import { z } from 'zod'
import { engineIdSchema } from '../engines/commands.js'

/**
 * The WS control protocol between the running Electron app and the MCP server
 * — one schema module consumed by both sides, so the "shared live instrument"
 * speaks one validated language.
 */
export const PROTOCOL_VERSION = 2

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
  /** `engine` = the rack's state (active engine, params, wheels, pedal); `voices` = its full voice set. */
  event: z.enum(['post', 'meter', 'status', 'state', 'stateChanged', 'engine', 'voices']),
  data: z.unknown(),
})
export type ControlEvent = z.infer<typeof eventSchema>

/** Anything the app may send over an established connection. */
export const serverFrameSchema = z.union([responseSchema, eventSchema])

export const appStateSchema = z.object({
  sessionState: z.string(),
  booted: z.boolean(),
  masterVolumeDb: z.number(),
  lastEval: z.string().nullable(),
  activeEngine: engineIdSchema,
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
