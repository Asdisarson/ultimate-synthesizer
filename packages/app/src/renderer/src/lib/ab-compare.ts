/**
 * A/B compare and a group clipboard (#220), as pure state.
 *
 * A/B: two slots of an engine's params to flip between while a note sounds.
 * The slot you are on follows the knobs; the other keeps what it had when you
 * left it. B starts as a copy of A, so the first flip changes nothing until
 * you edit. Kept while the app runs, per engine; never stored.
 *
 * The clipboard holds one group's values (Tone, Envelope…) to paste into the
 * same group later: another preset, or another engine, where only the params
 * that group has there are set.
 */
export type Params = Readonly<Record<string, number>>
export type AbSlot = 'A' | 'B'

export interface AbState {
  readonly active: AbSlot
  /** What the slot you are not on holds; null until the first flip. */
  readonly other: Params | null
}

export const AB_START: AbState = { active: 'A', other: null }

/**
 * Flip to the other slot: the values to set (those that differ), and the
 * state after, in which the slot left behind holds `current`.
 */
export function flipAb(
  state: AbState,
  current: Params,
): { readonly state: AbState; readonly set: Record<string, number> } {
  const target = state.other ?? current
  const set: Record<string, number> = {}
  for (const [id, value] of Object.entries(target)) if (current[id] !== value) set[id] = value
  return { state: { active: state.active === 'A' ? 'B' : 'A', other: current }, set }
}

export interface GroupClip {
  readonly group: string
  readonly from: string
  readonly values: Params
}

/** A group's values, as they are now. */
export function copyGroup(
  group: string,
  from: string,
  ids: readonly string[],
  current: Params,
): GroupClip {
  const values: Record<string, number> = {}
  for (const id of ids) {
    const value = current[id]
    if (value !== undefined) values[id] = value
  }
  return { group, from, values }
}

/** What a paste into `group` sets: the clip's values for the params the group has here that differ. Null: nothing to paste. */
export function pasteGroup(
  clip: GroupClip | null,
  group: string,
  ids: readonly string[],
  current: Params,
): Record<string, number> | null {
  if (!clip || clip.group !== group) return null
  const set: Record<string, number> = {}
  for (const id of ids) {
    const value = clip.values[id]
    if (value !== undefined && current[id] !== value) set[id] = value
  }
  return Object.keys(set).length > 0 ? set : null
}
