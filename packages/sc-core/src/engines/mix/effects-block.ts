/**
 * A preset's effects block (#94, 75.6): the processing that travels with an
 * engine's preset — its channel strip's four insert slots, its two send
 * amounts, and the assignments onto the engine (its params, its inserts'
 * params, its sends). Level, pan, mute and solo, the returns, the master
 * section, the modulators, the macro knobs and the assignments onto a
 * strip's level or pan are the mix's, global (mix-block.ts). Loading a
 * preset restores its block and never moves the mix.
 *
 * `normalizeEffects` is the tolerant load of what a file or the catalog
 * holds, as `normalizePerformance` is for the performance block: each slot
 * and field on its own; an insert of a type the catalog lacks is an empty
 * slot, a param it lacks is dropped and a missing one is its default; an
 * assignment nothing in the block could take (another engine's, a global
 * target, a param that isn't modulated, an insert param the slot lacks) is
 * dropped, and one assignment per target stays. Browser-safe: no `node:*`
 * (the engines subpath's test walks the graph).
 */

import { INSERT_SLOTS } from '../../server/layout.js'
import type { EngineDef, EngineId, PresetDef } from '../catalog.js'
import { bool, clamped, list, record } from '../tolerant.js'
import {
  INSERT_TYPES,
  type Insert,
  type InsertType,
  insertParamSpecs,
  insertValue,
  isBusChain,
  isPick,
} from './inserts.js'
import {
  type Assignment,
  type AssignmentRequest,
  assignmentRequestSchema,
  type ModTarget,
  sourceKey,
  targetKey,
} from './modulation.js'
import { isStripSend } from './strip.js'

export interface EffectsBlock {
  /** The strip's slots, in order; null is an empty slot. Always INSERT_SLOTS long. */
  readonly inserts: readonly (Insert | null)[]
  /** The strip's post-fader sends, 0..1. */
  readonly sends: { readonly reverb: number; readonly delay: number; readonly drive: number }
  /** The assignments onto the engine, without ids (the rack gives them on load). */
  readonly assignments: readonly AssignmentRequest[]
}

export const DEFAULT_EFFECTS: EffectsBlock = {
  inserts: Array.from({ length: INSERT_SLOTS }, () => null),
  sends: { reverb: 0, delay: 0, drive: 0 },
  assignments: [],
}

/** Whether `target` travels with `engine`'s preset: its params, its inserts' params, its sends. */
export function isPresetTarget(engine: EngineId, target: ModTarget): boolean {
  if (target.engine !== engine) return false
  return target.kind !== 'strip' || isStripSend(target.control)
}

/** Whether `target` is the mix's, global: a strip's level or pan. */
export function isGlobalTarget(target: ModTarget): boolean {
  // A strip's level and pan are the mix's; so is every param of a return's or the master's insert (#190).
  if (target.kind === 'insert') return isBusChain(target.engine)
  return target.kind === 'strip' && (target.control === 'levelDb' || target.control === 'pan')
}

/** An assignment as a file stores it: without the rack's id. */
export function storedAssignment({ source, target, depth }: Assignment): AssignmentRequest {
  return { source, target, depth }
}

/**
 * An assignment from what a file holds: its depth clamped into ±1, then the
 * request schema's say on the rest (a bad source or target is no
 * assignment). Null when it is none.
 */
export function normalizeAssignment(raw: unknown): AssignmentRequest | null {
  const item = record(raw)
  const parsed = assignmentRequestSchema.safeParse({
    source: item.source,
    target: item.target,
    depth: clamped(item.depth, -1, 1, 0),
  })
  return parsed.success ? parsed.data : null
}

/** The assignments from what a file holds that `keep` accepts, one per target (the first wins). */
export function normalizeAssignments(
  raw: unknown,
  keep: (assignment: AssignmentRequest) => boolean,
): AssignmentRequest[] {
  const kept: AssignmentRequest[] = []
  const taken = new Set<string>()
  for (const item of list(raw)) {
    const assignment = normalizeAssignment(item)
    if (!assignment || !keep(assignment)) continue
    const key = targetKey(assignment.target)
    if (taken.has(key)) continue
    taken.add(key)
    kept.push(assignment)
  }
  return kept
}

/** One insert from what a file holds: null for anything that isn't one of a known type. */
export function normalizeInsert(raw: unknown): Insert | null {
  const item = record(raw)
  const type = (INSERT_TYPES as readonly unknown[]).includes(item.type)
    ? (item.type as InsertType)
    : null
  if (type === null) return null
  const stored = record(item.params)
  const params: Record<string, number> = {}
  for (const spec of insertParamSpecs(type)) {
    params[spec.id] = insertValue(spec, clamped(stored[spec.id], spec.min, spec.max, spec.default))
  }
  return { type, bypass: bool(item.bypass, false), params }
}

/** A block from what a file or the catalog holds for `engine` (see the module comment). */
export function normalizeEffects(engine: EngineDef, raw: unknown): EffectsBlock {
  const block = record(raw)
  const stored = list(block.inserts)
  const inserts = Array.from({ length: INSERT_SLOTS }, (_, slot) => normalizeInsert(stored[slot]))
  const sends = record(block.sends)
  const assignments = normalizeAssignments(
    block.assignments,
    (assignment) =>
      isPresetTarget(engine.id, assignment.target) && canTake(engine, inserts, assignment.target),
  )
  return {
    inserts,
    sends: {
      reverb: clamped(sends.reverb, 0, 1, 0),
      delay: clamped(sends.delay, 0, 1, 0),
      // A block stored before the drive return (#189) has no drive send: 0.
      drive: clamped(sends.drive, 0, 1, 0),
    },
    assignments,
  }
}

/** Whether the block's engine, inserts or sends have `target` to modulate (what the rack's assign would accept). */
function canTake(
  engine: EngineDef,
  inserts: readonly (Insert | null)[],
  target: ModTarget,
): boolean {
  switch (target.kind) {
    case 'param':
      return engine.params.some((spec) => spec.id === target.param && spec.kind === 'continuous')
    case 'insert': {
      const insert = inserts[target.slot]
      const spec = insert && insertParamSpecs(insert.type).find((s) => s.id === target.param)
      return spec !== undefined && spec !== null && !isPick(spec)
    }
    case 'strip':
      return true
  }
}

/** A factory preset's full effects block: its catalog block normalized, or none. */
export function presetEffects(engine: EngineDef, preset: PresetDef): EffectsBlock {
  return preset.effects ? normalizeEffects(engine, preset.effects) : DEFAULT_EFFECTS
}

/** Whether two blocks are the same processing: slot by slot, send by send, assignment by target. */
export function sameEffects(a: EffectsBlock, b: EffectsBlock): boolean {
  return canonical(a) === canonical(b)
}

export function isDefaultEffects(block: EffectsBlock): boolean {
  return sameEffects(block, DEFAULT_EFFECTS)
}

/** A block as one string with a fixed order, for comparing. */
function canonical(block: EffectsBlock): string {
  return JSON.stringify([
    block.inserts.map((insert) =>
      insert === null
        ? null
        : [
            insert.type,
            insert.bypass,
            insertParamSpecs(insert.type).map((spec) => insert.params[spec.id] ?? spec.default),
          ],
    ),
    block.sends.reverb,
    block.sends.delay,
    block.sends.drive,
    [...block.assignments]
      .map((a) => [targetKey(a.target), sourceKey(a.source), a.depth] as const)
      .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
  ])
}
