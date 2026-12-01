/**
 * Who watches the scope. The window can show it in more than one place at a
 * time — the header's mini scope beside the slot under the engine panel — and
 * main's watch is one switch (`sc:scope`): it goes on with the first watcher
 * and off with the last, never in between. A send that failed is tried again
 * with the next change, so one lost call never leaves main out of step.
 */
export interface ScopeWatch {
  /** One watcher's own switch, for a scope view's `watch` dep: on or off, idempotent. */
  watcher(): (on: boolean) => Promise<void>
}

export function createScopeWatch(send: (on: boolean) => Promise<void>): ScopeWatch {
  let watchers = 0
  /** What main was last told, and took. */
  let sent = false
  return {
    watcher() {
      let mine = false
      return async (on) => {
        if (on === mine) return
        mine = on
        watchers += on ? 1 : -1
        const wanted = watchers > 0
        if (wanted === sent) return
        sent = wanted
        try {
          await send(wanted)
        } catch (err) {
          // Unless a later change already moved it on.
          if (sent === wanted) sent = !wanted
          throw err
        }
      }
    },
  }
}
