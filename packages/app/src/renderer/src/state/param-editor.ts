/**
 * The window's param edits: a value shows at once (a local value over main's,
 * see instrument.ts), and goes to main through the frame coalescer — at most
 * one `setParams` per engine per frame however fast a knob is dragged; a
 * release sends what waits at once. Main stores, clamps and echoes it back as
 * a `ui` params event, which settles the local value.
 */
import {
  clampParam,
  type EngineCommandInput,
  type EngineId,
  getEngine,
} from '@usyn/sc-core/engines'
import { FrameCoalescer, type FrameScheduler } from './frame-coalescer.js'
import {
  editParam,
  type InstrumentState,
  paramKey,
  paramsFailed,
  paramsSent,
  releaseParam,
} from './instrument.js'
import type { Store } from './store.js'

export interface ParamEditor {
  /** A gesture moves a param: shown now, held over main's echoes until `release`. */
  drag(engine: EngineId, id: string, value: number): void
  /** A one-off change (a click, a key): shown now, main's value again once echoed. */
  set(engine: EngineId, id: string, value: number): void
  /** The gesture let go: what waits goes out now. */
  release(engine: EngineId, id: string): void
  /**
   * Many one-off changes as one command (Init: every param to its default),
   * sent at once — after what waits, so no queued knob value lands after it.
   * Counted like any send: only its own echo settles it.
   */
  setAll(engine: EngineId, params: Readonly<Record<string, number>>): void
  /** Send what waits now (before a command that must land after it, a preset load). */
  flush(): void
  /** Drop what waits, unsent. */
  dispose(): void
}

export function createParamEditor(
  store: Store<InstrumentState>,
  send: (cmd: EngineCommandInput) => Promise<unknown>,
  frames?: FrameScheduler,
): ParamEditor {
  const engineOf = new Map<string, readonly [EngineId, string]>()
  const coalescer = new FrameCoalescer<number>((batch) => {
    const byEngine = new Map<EngineId, Record<string, number>>()
    for (const [key, value] of batch) {
      const [engine, id] = engineOf.get(key) as readonly [EngineId, string]
      byEngine.set(engine, { ...byEngine.get(engine), [id]: value })
    }
    for (const [engine, params] of byEngine) {
      const keys = Object.keys(params).map((id) => paramKey(engine, id))
      store.update((state) => paramsSent(state, keys))
      send({ op: 'setParams', engine, params }).catch((err: unknown) => {
        store.update((state) => paramsFailed(state, keys))
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not set ${keys.join(', ')}: ${reason}`)
      })
    }
  }, frames)

  const edit = (engine: EngineId, id: string, value: number, held: boolean) => {
    const param = getEngine(engine).params.find((candidate) => candidate.id === id)
    if (!param) throw new Error(`engine '${engine}' has no param '${id}'`)
    const clamped = clampParam(param, value)
    const key = paramKey(engine, id)
    engineOf.set(key, [engine, id])
    store.update((state) => editParam(state, engine, id, clamped, held))
    coalescer.set(key, clamped)
  }

  return {
    drag: (engine, id, value) => edit(engine, id, value, true),
    set: (engine, id, value) => edit(engine, id, value, false),
    release(engine, id) {
      // What waits goes out now; the value stays shown until main echoes it.
      coalescer.flush()
      store.update((state) => releaseParam(state, engine, id))
    },
    setAll(engine, params) {
      coalescer.flush()
      for (const [id, value] of Object.entries(params)) edit(engine, id, value, false)
      coalescer.flush()
    },
    flush: () => coalescer.flush(),
    dispose: () => coalescer.dispose(),
  }
}
