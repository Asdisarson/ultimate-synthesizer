/**
 * The Bench as the MCP and the window drive it (#233): one command union and
 * one answer shape, shared by the WS protocol's `bench` method, the IPC
 * channel and the `bench_*` tools. The schema checks a command's shape; the
 * Bench itself checks ids, params and ranges before anything moves.
 * Browser-safe: zod, the catalog and the patch's types.
 */
import { z } from 'zod'
import type { Bench, BenchLevels } from './bench.js'
import { MODULATOR_TYPES, PROCESSOR_TYPES } from './modules.js'
import type { BenchPatch } from './patch.js'

const id = z.string().min(1).max(32)
const params = z.record(z.string().min(1).max(32), z.number().finite())
const morph = z.number().min(0).max(600)

export const benchCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('get') }),
  z.strictObject({
    op: z.literal('add'),
    type: z.enum([...PROCESSOR_TYPES, ...MODULATOR_TYPES]),
    /** A processor's place in the chain; default: the end. */
    at: z.number().int().min(0).optional(),
    params: params.optional(),
  }),
  z.strictObject({ op: z.literal('remove'), id }),
  z.strictObject({ op: z.literal('move'), id, index: z.number().int().min(0) }),
  z.strictObject({ op: z.literal('set'), id, params }),
  z.strictObject({ op: z.literal('bypass'), id, on: z.boolean() }),
  z.strictObject({ op: z.literal('level'), level: z.number().finite() }),
  z.strictObject({
    op: z.literal('connect'),
    from: id,
    to: z.strictObject({ module: id, param: z.string().min(1).max(32) }),
    depth: z.number().finite().optional(),
  }),
  z.strictObject({ op: z.literal('disconnect'), id }),
  z.strictObject({ op: z.literal('depth'), id, depth: z.number().finite() }),
  z.strictObject({ op: z.literal('trigger'), id }),
  z.strictObject({ op: z.literal('store'), id, slot: z.number().int() }),
  z.strictObject({ op: z.literal('recall'), id, slot: z.number().int(), morph: morph.optional() }),
  z.strictObject({
    op: z.literal('randomize'),
    id,
    amount: z.number().min(0).max(1).optional(),
    morph: morph.optional(),
  }),
  z.strictObject({ op: z.literal('lock'), id, param: z.string().min(1).max(32), on: z.boolean() }),
  /** The player's sound file: an absolute path, or null for SuperCollider's bundled sample. */
  z.strictObject({ op: z.literal('sample'), id, path: z.string().min(1).max(4096).nullable() }),
  z.strictObject({ op: z.literal('levels'), id }),
  /** Replace the whole patch; read tolerantly (what cannot be placed is dropped). */
  z.strictObject({ op: z.literal('load'), patch: z.unknown() }),
])
export type BenchCommand = z.infer<typeof benchCommandSchema>
export type BenchCommandInput = z.input<typeof benchCommandSchema>

/** What every command answers: the patch as it stands, and what the command made or read. */
export interface BenchResult {
  readonly patch: BenchPatch
  /** The module or connection an `add` or `connect` made. */
  readonly id?: string
  /** What a visualizer hears (`levels`). */
  readonly levels?: BenchLevels
}

type Runner = Pick<
  Bench,
  | 'patch'
  | 'load'
  | 'add'
  | 'remove'
  | 'move'
  | 'set'
  | 'bypass'
  | 'setLevel'
  | 'connect'
  | 'disconnect'
  | 'setDepth'
  | 'trigger'
  | 'store'
  | 'recall'
  | 'randomize'
  | 'lock'
  | 'setSample'
  | 'levels'
>

/** Run one checked command on a Bench. */
export async function runBenchCommand(bench: Runner, cmd: BenchCommand): Promise<BenchResult> {
  switch (cmd.op) {
    case 'get':
      break
    case 'add': {
      const made = bench.add(cmd.type, {
        ...(cmd.at !== undefined ? { at: cmd.at } : {}),
        ...(cmd.params !== undefined ? { params: cmd.params } : {}),
      })
      return { patch: bench.patch(), id: made }
    }
    case 'remove':
      bench.remove(cmd.id)
      break
    case 'move':
      bench.move(cmd.id, cmd.index)
      break
    case 'set':
      bench.set(cmd.id, cmd.params)
      break
    case 'bypass':
      bench.bypass(cmd.id, cmd.on)
      break
    case 'level':
      bench.setLevel(cmd.level)
      break
    case 'connect': {
      const made = bench.connect(cmd.from, cmd.to, cmd.depth)
      return { patch: bench.patch(), id: made }
    }
    case 'disconnect':
      bench.disconnect(cmd.id)
      break
    case 'depth':
      bench.setDepth(cmd.id, cmd.depth)
      break
    case 'trigger':
      bench.trigger(cmd.id)
      break
    case 'store':
      bench.store(cmd.id, cmd.slot)
      break
    case 'recall':
      bench.recall(cmd.id, cmd.slot, cmd.morph)
      break
    case 'randomize':
      bench.randomize(cmd.id, {
        ...(cmd.amount !== undefined ? { amount: cmd.amount } : {}),
        ...(cmd.morph !== undefined ? { morphSeconds: cmd.morph } : {}),
      })
      break
    case 'lock':
      bench.lock(cmd.id, cmd.param, cmd.on)
      break
    case 'sample':
      await bench.setSample(cmd.id, cmd.path)
      break
    case 'levels':
      return { patch: bench.patch(), levels: await bench.levels(cmd.id) }
    case 'load':
      bench.load(cmd.patch)
      break
  }
  return { patch: bench.patch() }
}
