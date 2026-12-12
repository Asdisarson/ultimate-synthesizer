/**
 * Rolls (#142): new values for an engine's knobs without turning them.
 * Mutate nudges each unlocked knob around where it is; Randomize puts it
 * anywhere in its safe range. Pure and seeded: the same seed on the same
 * params is the same roll. Moves happen on the knob's travel (0..1,
 * param-math.ts), so an `exp` knob moves evenly by ear. Browser-safe.
 */
import {
  ENGINE_IDS,
  type EngineDef,
  type EngineId,
  LAG_PARAM,
  PARAM_GROUPS,
  type ParamDef,
  type ParamGroup,
} from './catalog.js'
import { fromNorm, quantize, toNorm } from './param-math.js'

export const ROLL_MODES = ['mutate', 'randomize'] as const
export type RollMode = (typeof ROLL_MODES)[number]

export const PARAM_GROUP_IDS = PARAM_GROUPS.map((group) => group.id) as readonly ParamGroup[]

/** Locked until the player says otherwise: a roll changes the tone, not the loudness or the feel of the keys. */
export const DEFAULT_ROLL_LOCKS: readonly ParamGroup[] = ['env', 'amp']
/** Mutate's reach each way, as a share of the knob's travel. */
export const DEFAULT_ROLL_SPREAD = 0.15
export const ROLL_SEED_MAX = 0xffff_ffff

/** The groups each engine's rolls leave alone, where its owner has said; an engine absent here has the defaults. */
export type RollLocks = Partial<Record<EngineId, readonly ParamGroup[]>>

/** The locks `engine` rolls under. */
export function rollLocksFor(locks: RollLocks, engine: EngineId): readonly ParamGroup[] {
  return locks[engine] ?? DEFAULT_ROLL_LOCKS
}

/** Locks from what a file holds: known engines, known groups, each once, in panel order; anything else is dropped. */
export function normalizeRollLocks(raw: unknown): RollLocks {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const locks: RollLocks = {}
  for (const engine of ENGINE_IDS) {
    const groups = (raw as Record<string, unknown>)[engine]
    if (!Array.isArray(groups)) continue
    locks[engine] = PARAM_GROUP_IDS.filter((group) => groups.includes(group))
  }
  return locks
}

/**
 * Never rolled: `root` and `tune` retune the instrument against the keys, and
 * the Drum's `map` (#194) decides what the keys are: a roll must not turn a kit
 * into one pitched piece.
 */
const NEVER_ROLLED: ReadonlySet<string> = new Set(['root', 'tune', 'map', LAG_PARAM])

/**
 * Where a roll may put a knob, as values, when its whole range isn't safe to
 * land in blind: a resonance or a feedback near the top howls, a low cutoff is
 * silence, and the level is the mix's business.
 */
const SAFE_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  res: [0, 0.7],
  // FM 4's first operator is a carrier in every algorithm (#196): rolled low, the patch is silent.
  level1: [0.5, 1],
  feedback: [0, 0.7],
  noise: [0, 0.5],
  cutoff: [150, 18_000],
  level: [-18, 0],
}

export interface RollOptions {
  readonly mode: RollMode
  /** A whole number 0..`ROLL_SEED_MAX`. */
  readonly seed: number
  /** Mutate's reach, 0..1 (default `DEFAULT_ROLL_SPREAD`); Randomize ignores it. */
  readonly spread?: number
  /** Groups whose knobs stay put (default `DEFAULT_ROLL_LOCKS`). */
  readonly locked?: readonly ParamGroup[]
}

/** mulberry32: a small seeded generator of numbers in [0, 1). */
export function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** A knob a roll moves a little (Mutate) or anywhere (Randomize); a selector or a switch only Randomize throws. */
function isKnob(param: ParamDef): boolean {
  return (param.kind === 'continuous' || param.kind === 'int') && param.scope === 'live'
}

/** The knob travel a roll may land on: the safe range's ends, or the whole dial. */
function travel(param: ParamDef): readonly [number, number] {
  const safe = SAFE_RANGES[param.id]
  if (!safe) return [0, 1]
  return [toNorm(param, Math.max(safe[0], param.min)), toNorm(param, Math.min(safe[1], param.max))]
}

/**
 * The params a roll changes, with their new values (a knob that lands where
 * it was is left out). Every param draws from the generator whether or not it
 * moves, so a lock never shifts the other knobs' values for a seed.
 */
export function rollParams(
  engine: EngineDef,
  params: Readonly<Record<string, number>>,
  options: RollOptions,
): Record<string, number> {
  const random = createRng(options.seed)
  const locked = new Set<ParamGroup>(options.locked ?? DEFAULT_ROLL_LOCKS)
  const spread = Math.min(1, Math.max(0, options.spread ?? DEFAULT_ROLL_SPREAD))
  const rolled: Record<string, number> = {}
  for (const param of engine.params) {
    const draw = random()
    if (locked.has(param.group) || NEVER_ROLLED.has(param.id)) continue
    const current = params[param.id] ?? param.default
    const [low, high] = travel(param)
    let norm: number
    if (options.mode === 'randomize') {
      norm = low + draw * (high - low)
    } else {
      if (!isKnob(param)) continue
      // Around where it is, but never out of the safe range it was already inside.
      const at = toNorm(param, current)
      const moved = at + (draw * 2 - 1) * spread
      norm = Math.min(Math.max(high, at), Math.max(Math.min(low, at), moved))
    }
    const value = quantize(param, fromNorm(param, norm))
    if (value !== current) rolled[param.id] = value
  }
  return ordered(engine, params, rolled)
}

/** The sampler's stretch reads from `start` to `end`: a roll that moved either and left them crossed swaps them. A pair the roll never touched (locked) stays as it is. */
function ordered(
  engine: EngineDef,
  params: Readonly<Record<string, number>>,
  rolled: Record<string, number>,
): Record<string, number> {
  const has = (id: string) => engine.params.some((param) => param.id === id)
  if (!has('start') || !has('end')) return rolled
  if (!('start' in rolled) && !('end' in rolled)) return rolled
  const start = rolled.start ?? params.start
  const end = rolled.end ?? params.end
  if (start === undefined || end === undefined || start <= end) return rolled
  return { ...rolled, start: end, end: start }
}
