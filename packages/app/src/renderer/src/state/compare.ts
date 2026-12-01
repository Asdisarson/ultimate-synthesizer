/**
 * Where A/B compare and the group clipboard are kept (#220): the window's,
 * for as long as it runs. The two slots are just two sets of an engine's knob
 * values: a preset loaded on one slot is that slot's, and the other keeps
 * what it had. Nothing here is stored.
 */
import type { EngineId } from '@usyn/sc-core/engines'
import { AB_START, type AbState, type GroupClip } from '../lib/ab-compare.js'
import { createStore } from './store.js'

export const abStore = createStore<Readonly<Partial<Record<EngineId, AbState>>>>({})
export const selectAb =
  (engine: EngineId) => (state: Readonly<Partial<Record<EngineId, AbState>>>) =>
    state[engine] ?? AB_START

export const clipStore = createStore<GroupClip | null>(null)
