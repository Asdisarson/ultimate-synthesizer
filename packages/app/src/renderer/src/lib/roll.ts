/**
 * Rolls from the window (#142): the commands the roll bar sends, and the
 * Spread the player last picked (the session's, not saved). A roll names no
 * locks: main rolls under the owner's (`settings.rollLocks`), so the iPad's
 * roll and the Mac's are the same roll.
 */
import {
  DEFAULT_ROLL_LOCKS,
  DEFAULT_ROLL_SPREAD,
  type EngineCommandInput,
  type EngineDef,
  type EngineId,
  PARAM_GROUP_IDS,
  type ParamGroup,
  type RollLocks,
  type RollMode,
  rollLocksFor,
} from '@usyn/sc-core/engines'
import type { ParamEditor } from '../state/param-editor.js'

/** Mutate's reach, as the bar words it. */
export const ROLL_SPREADS = [
  { id: 'subtle', label: 'Subtle', spread: 0.05 },
  { id: 'medium', label: 'Medium', spread: DEFAULT_ROLL_SPREAD },
  { id: 'wild', label: 'Wild', spread: 0.35 },
] as const
export type RollSpreadId = (typeof ROLL_SPREADS)[number]['id']

let sessionSpread: RollSpreadId = 'medium'

/** The Spread picked this session (Medium until one is). */
export function rollSpread(): RollSpreadId {
  return sessionSpread
}

export function setRollSpread(id: RollSpreadId): void {
  sessionSpread = id
}

export function rollCommand(
  engine: EngineDef,
  mode: RollMode | 'back',
  spread: RollSpreadId = sessionSpread,
): EngineCommandInput {
  if (mode !== 'mutate') return { op: 'randomize', engine: engine.id, mode }
  const reach = ROLL_SPREADS.find((option) => option.id === spread)?.spread
  return {
    op: 'randomize',
    engine: engine.id,
    mode,
    ...(reach === undefined ? {} : { spread: reach }),
  }
}

export interface RollDeps {
  readonly editor: Pick<ParamEditor, 'flush'>
  readonly send: (cmd: EngineCommandInput) => Promise<unknown>
}

/** Roll, after the param editor has sent what waits (a queued knob value would land after the roll and undo part of it). */
export function roll(
  engine: EngineDef,
  mode: RollMode | 'back',
  deps: RollDeps,
  spread?: RollSpreadId,
): Promise<unknown> {
  deps.editor.flush()
  return deps.send(rollCommand(engine, mode, spread))
}

/** Whether `group` of `engine` is locked against rolls. */
export function isRollLocked(locks: RollLocks, engine: EngineId, group: ParamGroup): boolean {
  return rollLocksFor(locks, engine).includes(group)
}

/**
 * The locks with `group` of `engine` toggled: the whole record, as a settings
 * patch replaces it. An engine back at the defaults is dropped from it.
 */
export function toggleRollLock(locks: RollLocks, engine: EngineId, group: ParamGroup): RollLocks {
  const current = rollLocksFor(locks, engine)
  const next = PARAM_GROUP_IDS.filter((id) => (id === group) !== current.includes(id))
  const { [engine]: _own, ...others } = locks
  const isDefault =
    next.length === DEFAULT_ROLL_LOCKS.length && next.every((id) => DEFAULT_ROLL_LOCKS.includes(id))
  return isDefault ? others : { ...others, [engine]: next }
}
