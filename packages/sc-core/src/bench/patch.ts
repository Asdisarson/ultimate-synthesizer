import { bool, clamped, list, record } from '../engines/tolerant.js'
import {
  BENCH_MODULES,
  isModuleType,
  type ModulatorType,
  moduleSpec,
  type ProcessorType,
} from './modules.js'
import { closesLoop, connectionNodeCount, MAX_CONNECTION_NODES } from './routing.js'
import { SNAPSHOT_SLOTS } from './snapshots.js'

/**
 * A Bench patch (map #231): the chain in order, the modulators, the
 * connections, each processor's snapshots and locks. `normalizePatch` reads
 * one tolerantly, like the mix block: every field falls back on its own, and
 * what cannot be placed (an unknown module, a connection to nothing) is
 * dropped. Pure and browser-safe.
 */

export const PATCH_VERSION = 1
export const MAX_PROCESSORS = 16
export const MAX_MODULATORS = 16
export const MAX_CONNECTIONS = 64
/** A connection's depth: −200 % to 200 % of the target's range. */
export const DEPTH_MIN = -2
export const DEPTH_MAX = 2
export const LEVEL_MAX = 2
const ID = /^[a-z][a-z0-9-]{0,31}$/

export interface BenchProcessor {
  readonly id: string
  readonly type: ProcessorType
  readonly params: Readonly<Record<string, number>>
  readonly bypass: boolean
  /** Eight slots; null is an empty one. */
  readonly snapshots: readonly (Readonly<Record<string, number>> | null)[]
  readonly locks: readonly string[]
  /** The player's sound file (null: SuperCollider's bundled sample). */
  readonly sample?: string | null
}

export interface BenchModulator {
  readonly id: string
  readonly type: ModulatorType
  readonly params: Readonly<Record<string, number>>
}

export interface BenchConnection {
  readonly id: string
  /** A modulator's id. */
  readonly from: string
  /** A param of a processor, or of another modulator (#238). */
  readonly to: { readonly module: string; readonly param: string }
  readonly depth: number
}

export interface BenchPatch {
  readonly version: typeof PATCH_VERSION
  /** The Bench's output level into the mix. */
  readonly level: number
  /** The chain, first to last. */
  readonly processors: readonly BenchProcessor[]
  readonly modulators: readonly BenchModulator[]
  readonly connections: readonly BenchConnection[]
}

export const EMPTY_PATCH: BenchPatch = {
  version: PATCH_VERSION,
  level: 1,
  processors: [],
  modulators: [],
  connections: [],
}

export function emptySnapshots(): (Record<string, number> | null)[] {
  return Array.from({ length: SNAPSHOT_SLOTS }, () => null)
}

function normalizeParams(
  type: ProcessorType | ModulatorType,
  raw: unknown,
): Record<string, number> {
  const stored = record(raw)
  return Object.fromEntries(
    moduleSpec(type).params.map((spec) => [
      spec.id,
      clamped(stored[spec.id], spec.min, spec.max, spec.default),
    ]),
  )
}

function validId(raw: unknown, taken: Set<string>): string | null {
  if (typeof raw !== 'string' || !ID.test(raw) || taken.has(raw)) return null
  taken.add(raw)
  return raw
}

export function normalizePatch(raw: unknown): BenchPatch {
  const patch = record(raw)
  const taken = new Set<string>()
  const processors: BenchProcessor[] = []
  for (const entry of list(patch.processors)) {
    if (processors.length >= MAX_PROCESSORS) break
    const module = record(entry)
    const type = module.type
    if (!isModuleType(type) || BENCH_MODULES[type].kind !== 'processor') continue
    const id = validId(module.id, taken)
    if (id === null) continue
    const processorType = type as ProcessorType
    const paramIds = moduleSpec(processorType).params.map((spec) => spec.id)
    const slots = list(module.snapshots)
    processors.push({
      id,
      type: processorType,
      params: normalizeParams(processorType, module.params),
      bypass: bool(module.bypass, false),
      snapshots: emptySnapshots().map((_, slot) => {
        const stored = slots[slot]
        return typeof stored === 'object' && stored !== null && !Array.isArray(stored)
          ? normalizeParams(processorType, stored)
          : null
      }),
      locks: [...new Set(list(module.locks))].filter(
        (lock): lock is string => typeof lock === 'string' && paramIds.includes(lock),
      ),
      ...(BENCH_MODULES[processorType].buffer === 'sample'
        ? // An absolute path or nothing: a relative one would be read from wherever main runs.
          {
            sample:
              typeof module.sample === 'string' && module.sample.startsWith('/')
                ? module.sample
                : null,
          }
        : {}),
    })
  }
  const modulators: BenchModulator[] = []
  for (const entry of list(patch.modulators)) {
    if (modulators.length >= MAX_MODULATORS) break
    const module = record(entry)
    const type = module.type
    if (!isModuleType(type) || BENCH_MODULES[type].kind !== 'modulator') continue
    const id = validId(module.id, taken)
    if (id === null) continue
    modulators.push({
      id,
      type: type as ModulatorType,
      params: normalizeParams(type as ModulatorType, module.params),
    })
  }
  const isModulator = (id: string) => modulators.some((modulator) => modulator.id === id)
  const connections: BenchConnection[] = []
  for (const entry of list(patch.connections)) {
    if (connections.length >= MAX_CONNECTIONS) break
    const connection = record(entry)
    const to = record(connection.to)
    const from = connection.from
    // Onto a processor's param, or onto another modulator's (#238).
    const target =
      processors.find((processor) => processor.id === to.module) ??
      modulators.find((modulator) => modulator.id === to.module)
    if (typeof from !== 'string' || !isModulator(from) || !target) continue
    if (typeof to.param !== 'string' || !Object.hasOwn(target.params, to.param)) continue
    // A loop, or one connection too many for the nodes they run as, is dropped like any other.
    if (isModulator(target.id) && closesLoop(connections, from, target.id)) continue
    const edge = { from, to: { module: target.id, param: to.param } }
    if (connectionNodeCount([...connections, edge], isModulator) > MAX_CONNECTION_NODES) continue
    const id = validId(connection.id, taken)
    if (id === null) continue
    connections.push({ id, ...edge, depth: clamped(connection.depth, DEPTH_MIN, DEPTH_MAX, 1) })
  }
  return {
    version: PATCH_VERSION,
    level: clamped(patch.level, 0, LEVEL_MAX, 1),
    processors,
    modulators,
    connections,
  }
}
