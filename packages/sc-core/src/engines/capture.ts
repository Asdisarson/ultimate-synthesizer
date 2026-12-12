/**
 * `playNotes`: a timed phrase on one engine, optionally recorded ("captured")
 * so the caller hears what it made. Pure planning (events, lengths) plus a
 * small timer-driven player; the rack turns events into its own note-ons and
 * note-offs, so a phrase steals, sustains and ends exactly like played keys.
 *
 * Timing is Node timers (a few ms of jitter) — fine for an audition. Sample-
 * accurate scheduling (NTP-timetagged bundles) is the step sequencer's job.
 */

/** One note of a phrase, as the `playNotes` command carries it (seconds from the phrase start). */
export interface PhraseNote {
  readonly note: number
  readonly velocity: number
  readonly start: number
  readonly duration: number
}

export interface PhraseEvent {
  /** Seconds from the phrase start. */
  readonly at: number
  readonly kind: 'on' | 'off'
  readonly note: number
  readonly velocity: number
}

/** The longest release tail a capture waits for after the last note-off. */
export const CAPTURE_TAIL_MAX_SECONDS = 3
/** Extra recording past the tail, so the end of the release isn't cut. */
export const CAPTURE_MARGIN_SECONDS = 0.25

/**
 * Note-ons and note-offs in time order. At the same instant a note-off comes
 * first, so a note repeated back to back ends and re-strikes instead of the
 * new voice being released at once.
 */
export function phraseEvents(notes: readonly PhraseNote[]): PhraseEvent[] {
  const events = notes.flatMap(({ note, velocity, start, duration }): PhraseEvent[] => [
    { at: roundSeconds(start), kind: 'on', note, velocity },
    { at: roundSeconds(start + duration), kind: 'off', note, velocity },
  ])
  // A note whose rounded on and off share an instant ends after it starts, never before.
  const rank = events.map((event, index) => {
    if (event.kind === 'on') return 1
    return events[index - 1]?.at === event.at ? 2 : 0
  })
  return events
    .map((event, index) => ({ event, index }))
    .sort(
      (a, b) =>
        a.event.at - b.event.at || (rank[a.index] ?? 0) - (rank[b.index] ?? 0) || a.index - b.index,
    )
    .map(({ event }) => event)
}

/** Nanosecond grid, so 0.1 + 0.2 and 0.3 are one instant and the off-before-on rule holds. */
function roundSeconds(seconds: number): number {
  return Math.round(seconds * 1e9) / 1e9
}

/** Seconds from the phrase start to its last note-off. */
export function phraseSeconds(notes: readonly PhraseNote[]): number {
  return notes.reduce((end, note) => Math.max(end, note.start + note.duration), 0)
}

/** How long to record a phrase: the phrase, the engine's release (capped) and a margin. */
export function captureSeconds(notes: readonly PhraseNote[], releaseSeconds: number): number {
  const tail = Math.min(Math.max(releaseSeconds, 0), CAPTURE_TAIL_MAX_SECONDS)
  return phraseSeconds(notes) + tail + CAPTURE_MARGIN_SECONDS
}

export interface PhrasePlayback {
  /** Resolves once the last event has played; rejects if the phrase was cancelled. */
  readonly done: Promise<void>
  /** Stop: the remaining events never play, and `done` rejects with `reason`. */
  cancel(reason: Error): void
}

/**
 * Play `events` (from `phraseEvents`) from now: the events at 0 s at once,
 * the rest on timers. A handler that throws cancels the phrase with its error.
 */
export function playPhrase(
  events: readonly PhraseEvent[],
  play: (event: PhraseEvent) => void,
): PhrasePlayback {
  const timers = new Set<NodeJS.Timeout>()
  let settled = false
  let resolveDone: () => void = () => {}
  let rejectDone: (err: Error) => void = () => {}
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // A cancelled phrase nobody awaits must not surface as an unhandled rejection.
  done.catch(() => {})

  const cancel = (reason: Error) => {
    if (settled) return
    settled = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    rejectDone(reason)
  }

  const byTime = new Map<number, PhraseEvent[]>()
  for (const event of events) byTime.set(event.at, [...(byTime.get(event.at) ?? []), event])
  let remaining = byTime.size

  const fire = (batch: readonly PhraseEvent[]) => {
    if (settled) return
    try {
      for (const event of batch) play(event)
    } catch (err) {
      cancel(err instanceof Error ? err : new Error(String(err)))
      return
    }
    remaining -= 1
    if (remaining === 0) {
      settled = true
      resolveDone()
    }
  }

  if (remaining === 0) {
    settled = true
    resolveDone()
  }
  for (const [at, batch] of byTime) {
    if (settled) break
    if (at <= 0) {
      fire(batch)
      continue
    }
    const timer = setTimeout(() => {
      timers.delete(timer)
      fire(batch)
    }, at * 1000)
    timers.add(timer)
  }
  return { done, cancel }
}
