/**
 * The Bench as the MCP and the window drive it (#233): one command union and
 * one answer shape, shared by the WS protocol's `bench` method, the IPC
 * channel and the `bench_*` tools. The schema checks a command's shape; the
 * Bench itself checks ids, params and ranges before anything moves.
 * Browser-safe: zod, the catalog and the patch's types.
 */
import { z } from 'zod'
import { ENGINE_IDS } from '../engines/catalog.js'
import type { Bench, BenchLevels } from './bench.js'
import {
  BENCH_RECORD_MAX_SECONDS,
  BENCH_RECORD_MIN_SECONDS,
  MODULATOR_TYPES,
  PROCESSOR_TYPES,
} from './modules.js'
import type { BenchPatch } from './patch.js'

/**
 * A patch file's name (#234): letters, digits, spaces, `-` and `_`, starting
 * with a letter or digit. Never a path: no separator and no dot can be in one.
 */
export const BENCH_PATCH_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,63}$/u

const id = z.string().min(1).max(32)
const patchName = z.string().regex(BENCH_PATCH_NAME)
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
  // Record into a player (#242): what reaches it on the Bench's bus, or one engine.
  z.strictObject({
    op: z.literal('record'),
    id,
    seconds: z.number().min(BENCH_RECORD_MIN_SECONDS).max(BENCH_RECORD_MAX_SECONDS),
    source: z.enum(['bench', ...ENGINE_IDS]).default('bench'),
  }),
  /** Replace the whole patch; read tolerantly (what cannot be placed is dropped). */
  z.strictObject({ op: z.literal('load'), patch: z.unknown() }),
  /** Write the patch as the file `name` (#234), replacing one of that name. */
  z.strictObject({ op: z.literal('save'), name: patchName }),
  /** Replace the patch with the file `name`, read tolerantly. */
  z.strictObject({ op: z.literal('open'), name: patchName }),
  /** Delete the file `name`; the patch itself stays as it is. */
  z.strictObject({ op: z.literal('deletePatch'), name: patchName }),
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
  /** The name the patch was last opened or saved under (null: never named); with patch files only. */
  readonly name?: string | null
  /** The saved patches' names (`get`, `save`, `open`, `deletePatch`); with patch files only. */
  readonly patches?: readonly string[]
}

/** Where named patches are kept (#234; Node: `BenchPatchFiles`). */
export interface BenchPatchStore {
  readonly name: string | null
  setName(name: string | null): void
  list(): Promise<string[]>
  save(name: string, patch: BenchPatch): Promise<void>
  /** The saved patch `name` stands for, in its own spelling; throws when there is none. */
  resolve(name: string): Promise<string>
  read(name: string): Promise<unknown>
  remove(name: string): Promise<void>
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
  | 'record'
>

/**
 * Run one checked command on a Bench. `files` is where `save`, `open` and
 * `deletePatch` keep patches; without it they are refused.
 */
export async function runBenchCommand(
  bench: Runner,
  cmd: BenchCommand,
  files?: BenchPatchStore,
): Promise<BenchResult> {
  const result = await run(bench, cmd, files)
  return files ? { ...result, name: files.name } : result
}

function need(files: BenchPatchStore | undefined): BenchPatchStore {
  if (!files) throw new Error('this Bench keeps no patch files')
  return files
}

async function listed(bench: Runner, files: BenchPatchStore): Promise<BenchResult> {
  return { patch: bench.patch(), patches: await files.list() }
}

async function run(
  bench: Runner,
  cmd: BenchCommand,
  files: BenchPatchStore | undefined,
): Promise<BenchResult> {
  switch (cmd.op) {
    case 'get':
      if (files) return listed(bench, files)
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
    case 'record':
      await bench.record(cmd.id, cmd.seconds, cmd.source)
      break
    case 'levels':
      return { patch: bench.patch(), levels: await bench.levels(cmd.id) }
    case 'load':
      // A patch handed over whole is no file's: the name goes first, so the
      // change the load reports already carries it.
      files?.setName(null)
      bench.load(cmd.patch)
      break
    case 'save': {
      const store = need(files)
      await store.save(cmd.name, bench.patch())
      return listed(bench, store)
    }
    case 'open': {
      const store = need(files)
      const raw = await store.read(cmd.name)
      store.setName(await store.resolve(cmd.name))
      bench.load(raw)
      return listed(bench, store)
    }
    case 'deletePatch': {
      const store = need(files)
      await store.remove(cmd.name)
      return listed(bench, store)
    }
  }
  return { patch: bench.patch() }
}
