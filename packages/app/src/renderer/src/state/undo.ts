/**
 * Undo and redo, wired (#221): the history (`lib/param-history.ts`) watches
 * the params main reports, a store says per engine whether there is a step
 * back or forward, and the two actions set the values through the ordinary
 * `setParams`, once main has echoed every edit sent before. The window's own:
 * main keeps no history, and a change made by MIDI, Claude or the iPad is a
 * step here like any other, since it changed what the knobs show.
 */
import { ENGINE_IDS, type EngineCommandInput, type EngineId } from '@usyn/sc-core/engines'
import { createParamHistory, HISTORY_QUIET_MS } from '../lib/param-history.js'
import type { InstrumentState } from './instrument.js'
import { createStore, type Store } from './store.js'

export interface UndoState {
  readonly undo: readonly EngineId[]
  readonly redo: readonly EngineId[]
}

export interface UndoActions {
  undo(engine: EngineId): void
  redo(engine: EngineId): void
}

export interface UndoDeps {
  readonly instrument: Pick<Store<InstrumentState>, 'getState' | 'subscribe'>
  /** Send what the param editor still holds, so the step undone is the one the user sees. */
  readonly flush: () => void
  readonly send: (cmd: EngineCommandInput) => Promise<unknown>
  readonly now?: () => number
  readonly setTimeout?: (run: () => void, ms: number) => unknown
}

export function createUndo(deps: UndoDeps): { store: Store<UndoState>; actions: UndoActions } {
  const history = createParamHistory<EngineId>()
  const store = createStore<UndoState>({ undo: [], redo: [] })
  const now = deps.now ?? (() => performance.now())
  const later = deps.setTimeout ?? ((run, ms) => window.setTimeout(run, ms))
  const seen = new Map<EngineId, unknown>()

  const publish = () => {
    const next = {
      undo: ENGINE_IDS.filter((id) => history.canUndo(id)),
      redo: ENGINE_IDS.filter((id) => history.canRedo(id)),
    }
    const was = store.getState()
    if (next.undo.join() !== was.undo.join() || next.redo.join() !== was.redo.join()) {
      store.set(next)
    }
  }
  const watch = () => {
    const params = deps.instrument.getState().rack?.params
    if (!params) return
    let changed = false
    for (const id of ENGINE_IDS) {
      const mine = params[id]
      if (!mine || seen.get(id) === mine) continue
      seen.set(id, mine)
      history.observe(id, mine, now())
      changed = true
    }
    if (!changed) return
    publish()
    later(() => {
      if (history.settle(now())) publish()
    }, HISTORY_QUIET_MS + 20)
  }
  deps.instrument.subscribe(watch)
  watch()

  const step = async (engine: EngineId, which: 'undo' | 'redo') => {
    deps.flush()
    // The history learns a value from main's echo, which may still be on its way (the edit
    // just flushed, or one sent a moment ago). Main answers in order, so once this read is
    // back every echo before it has been seen, and the step undone is the one on screen.
    try {
      await deps.send({ op: 'list' })
    } catch (err) {
      // Main did not answer: the step would be taken blind, and its setParams would fail too.
      console.error(
        `[usyn] could not ${which} on ${engine}: ${err instanceof Error ? err.message : String(err)}`,
      )
      return
    }
    const params = history[which](engine, now())
    publish()
    if (!params || Object.keys(params).length === 0) return
    deps.send({ op: 'setParams', engine, params }).catch((err: unknown) => {
      console.error(
        `[usyn] could not ${which} on ${engine}: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }
  return {
    store,
    actions: {
      undo: (engine) => void step(engine, 'undo'),
      redo: (engine) => void step(engine, 'redo'),
    },
  }
}
