import { clampParam, type ModuleType, moduleSpec } from './modules.js'

/**
 * A processor's snapshots (map #231): eight slots of its param values. A
 * recall puts a slot's values back, a roll throws new ones; neither touches a
 * locked param. Pure: the runtime (bench.ts) sends what these return.
 */
export const SNAPSHOT_SLOTS = 8

export type ParamValues = Readonly<Record<string, number>>

/** `current` with the snapshot's values, each clamped; locked params and unknown ids stay out. */
export function recalled(
  type: ModuleType,
  current: ParamValues,
  snapshot: ParamValues,
  locks: readonly string[],
): Record<string, number> {
  const next: Record<string, number> = { ...current }
  for (const spec of moduleSpec(type).params) {
    const stored = snapshot[spec.id]
    if (locks.includes(spec.id) || typeof stored !== 'number' || !Number.isFinite(stored)) continue
    next[spec.id] = clampParam(spec, stored)
  }
  return next
}

/**
 * A roll: every param that is neither locked nor a level gets a new value in
 * its range (along its curve), `amount` of the way from where it is (1 = the
 * thrown value itself). `rng` returns 0..1.
 */
export function randomized(
  type: ModuleType,
  current: ParamValues,
  locks: readonly string[],
  rng: () => number = Math.random,
  amount = 1,
): Record<string, number> {
  const blend = Math.min(1, Math.max(0, amount))
  const next: Record<string, number> = { ...current }
  for (const spec of moduleSpec(type).params) {
    if (spec.steady || locks.includes(spec.id)) continue
    const roll = Math.min(1, Math.max(0, rng()))
    const thrown =
      spec.curve === 'exp'
        ? spec.min * (spec.max / spec.min) ** roll
        : spec.min + (spec.max - spec.min) * roll
    const from = current[spec.id] ?? spec.default
    next[spec.id] = clampParam(spec, from + (thrown - from) * blend)
  }
  return next
}
