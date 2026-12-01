/**
 * Undo and redo for an engine's knobs and switches (#221). The history is
 * kept by watching the values main reports, whoever changed them: a step is
 * a run of changes followed by a quiet moment, so a whole drag, a roll or a
 * preset load is one step each. Undo hands back the values to set, which go
 * through the ordinary `setParams` (so a modulated param moves its base).
 *
 * Per engine, pure and timer-free: the caller says what it sees and when.
 * What it restores is the params alone, not a preset's effects or playing
 * settings, and not its name.
 */
export type Params = Readonly<Record<string, number>>

/** Changes closer together than this are one step. */
export const HISTORY_QUIET_MS = 400
/** Steps kept per engine. */
export const HISTORY_LIMIT = 100

interface Track {
  past: Params[]
  present: Params | null
  future: Params[]
  /** Changes seen since `present` that have not been quiet long enough to be a step. */
  latest: Params | null
  latestAt: number
}

const same = (a: Params, b: Params): boolean => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/** The params of `to` that differ from `from`: what an undo sends. */
export function paramsDiff(from: Params, to: Params): Record<string, number> {
  const diff: Record<string, number> = {}
  for (const [key, value] of Object.entries(to)) if (from[key] !== value) diff[key] = value
  return diff
}

export interface ParamHistory<Key extends string> {
  /** The engine's values as main reports them now. */
  observe(engine: Key, params: Params, now: number): void
  /** Turn a quiet run of changes into a step. True when one was made (the buttons may change). */
  settle(now: number): boolean
  canUndo(engine: Key): boolean
  canRedo(engine: Key): boolean
  /** Step back: the values to set, or null with nothing to undo. */
  undo(engine: Key, now: number): Record<string, number> | null
  redo(engine: Key, now: number): Record<string, number> | null
}

export function createParamHistory<Key extends string>(
  quietMs = HISTORY_QUIET_MS,
  limit = HISTORY_LIMIT,
): ParamHistory<Key> {
  const tracks = new Map<Key, Track>()
  const track = (engine: Key): Track => {
    let found = tracks.get(engine)
    if (!found) {
      found = { past: [], present: null, future: [], latest: null, latestAt: 0 }
      tracks.set(engine, found)
    }
    return found
  }
  /** A pending run becomes a step, whatever its age (before an undo, or once it is quiet). */
  const commit = (t: Track): boolean => {
    if (!t.latest || !t.present) return false
    t.past.push(t.present)
    if (t.past.length > limit) t.past.shift()
    t.present = t.latest
    t.latest = null
    t.future = []
    return true
  }
  const step = (engine: Key, from: 'past' | 'future'): Record<string, number> | null => {
    const t = track(engine)
    commit(t)
    const target = t[from].pop()
    if (!target || !t.present) return null
    t[from === 'past' ? 'future' : 'past'].push(t.present)
    const diff = paramsDiff(t.present, target)
    // The echo of what is about to be set matches `present`: it is no new step.
    t.present = target
    return diff
  }
  return {
    observe(engine, params, now) {
      const t = track(engine)
      if (!t.present) {
        t.present = params
        return
      }
      if (same(params, t.present)) {
        // Back where it was (or an undo's own echo): nothing pending.
        t.latest = null
        return
      }
      if (t.latest && same(params, t.latest)) return
      t.latest = params
      t.latestAt = now
    },
    settle(now) {
      let made = false
      for (const t of tracks.values()) {
        if (t.latest && now - t.latestAt >= quietMs) made = commit(t) || made
      }
      return made
    },
    canUndo: (engine) => {
      const t = tracks.get(engine)
      return Boolean(t && (t.past.length > 0 || t.latest))
    },
    canRedo: (engine) => {
      const t = tracks.get(engine)
      return Boolean(t && t.future.length > 0 && !t.latest)
    },
    undo: (engine) => step(engine, 'past'),
    redo: (engine) => step(engine, 'future'),
  }
}
