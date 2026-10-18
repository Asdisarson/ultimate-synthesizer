/**
 * How the window mirrors main: subscribe to its events first, then ask for a
 * snapshot, apply it, then replay the events that arrived meanwhile and are
 * newer than it — so nothing falls between the two and nothing counts twice.
 * From then on each event is applied once, in seq order: one whose seq is not
 * newer than the last applied is dropped (Electron promises no order between
 * an invoke's answer and the event channel, so the rule stays on for good).
 */
import type { SequencedEvent, UiSnapshot } from '../../../shared/ipc-contract.js'

/** The slice of the preload bridge the sync reads. */
export interface MainSource {
  onEvent(callback: (event: SequencedEvent) => void): () => void
  getSnapshot(): Promise<UiSnapshot>
}

/** Where the mirrored state goes (the stores). */
export interface SyncTarget {
  snapshot(snapshot: UiSnapshot): void
  event(event: SequencedEvent): void
}

/**
 * Start mirroring; returns `stop`. A refused snapshot is reported to `onError`
 * and the sync carries on with the events alone, so the window still follows
 * main from then on.
 */
export function syncWithMain(
  source: MainSource,
  target: SyncTarget,
  onError: (err: unknown) => void,
): () => void {
  let stopped = false
  /** The seq applied last; null until the snapshot is in. */
  let applied: number | null = null
  let early: SequencedEvent[] = []

  const deliver = (event: SequencedEvent) => {
    if (applied !== null && event.seq <= applied) return
    applied = event.seq
    target.event(event)
  }
  const goLive = (seq: number) => {
    applied = seq
    const held = early
    early = []
    for (const event of held) deliver(event)
  }

  const unsubscribe = source.onEvent((event) => {
    if (stopped) return
    if (applied === null) early.push(event)
    else deliver(event)
  })
  source.getSnapshot().then(
    (snapshot) => {
      if (stopped) return
      // Go live even if applying it throws: otherwise every later event — 20 Hz
      // meter frames included — queues in `early` forever and the UI freezes.
      try {
        target.snapshot(snapshot)
      } catch (err) {
        onError(err)
      } finally {
        goLive(snapshot.seq)
      }
    },
    (err: unknown) => {
      if (stopped) return
      onError(err)
      goLive(0)
    },
  )

  return () => {
    stopped = true
    early = []
    unsubscribe()
  }
}
