/**
 * What the Sequencer view has selected (#137): the track on the right, the
 * step under the editor, the page of sixteen steps, and for a kit whether its
 * note grid shows in place of its lanes. The window's own, like the mixer's
 * tab: main never knows, and nothing here is a pattern (that is main's
 * `sequencer` slice).
 */
import type { EngineId } from '@usyn/sc-core/engines'
import type { Store } from './store.js'

export interface SeqViewState {
  /** The track being edited; null follows the rail's active engine until one is picked. */
  readonly track: EngineId | null
  /** The step the inspector shows, or none. */
  readonly step: number | null
  /** The inspector's note: one of the step's. */
  readonly note: number | null
  /** The editor's page of sixteen steps. */
  readonly page: number
  /** Engines whose kit shows its note grid instead of its lanes. */
  readonly grid: Readonly<Partial<Record<EngineId, boolean>>>
  /** The pitch last written in each track's grid: where a step's key writes its note from the keyboard. */
  readonly pitch: Readonly<Partial<Record<EngineId, number>>>
}

export const INITIAL_SEQ_VIEW_STATE: SeqViewState = {
  track: null,
  step: null,
  note: null,
  page: 0,
  grid: {},
  pitch: {},
}

export interface SeqViewActions {
  /** Edit another track: its first page, no step. */
  selectTrack(engine: EngineId): void
  /** Show a step (and one of its notes) in the inspector; null clears it. */
  selectStep(step: number | null, note?: number | null): void
  setPage(page: number): void
  setGrid(engine: EngineId, on: boolean): void
  /** Remember the pitch last written on a track. */
  setPitch(engine: EngineId, note: number): void
}

export function createSeqViewActions(store: Store<SeqViewState>): SeqViewActions {
  return {
    selectTrack: (engine) =>
      store.update((state) =>
        state.track === engine
          ? state
          : { ...state, track: engine, step: null, note: null, page: 0 },
      ),
    selectStep: (step, note = null) =>
      store.update((state) =>
        state.step === step && state.note === note ? state : { ...state, step, note },
      ),
    setPage: (page) =>
      store.update((state) =>
        state.page === page ? state : { ...state, page, step: null, note: null },
      ),
    setPitch: (engine, note) =>
      store.update((state) =>
        state.pitch[engine] === note
          ? state
          : { ...state, pitch: { ...state.pitch, [engine]: note } },
      ),
    setGrid: (engine, on) =>
      store.update((state) =>
        (state.grid[engine] ?? false) === on
          ? state
          : { ...state, grid: { ...state.grid, [engine]: on } },
      ),
  }
}

export const selectSeqTrack = (state: SeqViewState): EngineId | null => state.track
