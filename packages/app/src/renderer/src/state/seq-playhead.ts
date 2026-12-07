/**
 * The Sequencer view's playhead (#137): drawn locally, never streamed. The
 * `seq` snapshot carries no run origin, so where each track is comes from
 * `seq` reads of the position (at most four a second, and only while the
 * driver is on), and between two reads the steps are carried forward by the
 * clock's beat grid (`lib/sequencer-view.ts` `playheadStep`, from the
 * `clock` events the window already gets: tempo, the last beat and when it
 * fell). The driver is on while the transport plays and the view is up, or
 * the count-in runs (the strip's pill counts its clicks).
 */
import type { ClockState, EngineId, Pattern, SeqState } from '@usyn/sc-core/engines'
import { beatAt, type PlayheadRead, playheads } from '../lib/sequencer-view.js'
import { createStore, type Store } from './store.js'

/** The most often the position is read. */
export const POLL_MS = 250
/** How often the carried-forward steps are worked out (a change of step re-renders; nothing else does). */
export const TICK_MS = 40

export interface Heads {
  /** Each playing track's step now. */
  readonly steps: Readonly<Partial<Record<EngineId, number>>>
  /** The count-in is sounding. */
  readonly countingIn: boolean
  /** Its click, 1-4 (0 outside a count-in). */
  readonly countBeat: number
}

export const NO_HEADS: Heads = { steps: {}, countingIn: false, countBeat: 0 }

export interface PlayheadDeps {
  /** `usyn.seq({})`: the state with its position. */
  read(): Promise<SeqState>
  /** The clock as its last event had it; null before one. */
  clock(): ClockState | null
  /** Now, on main's time base (`performance.timeOrigin + performance.now()`). */
  now(): number
  /** The live pattern (its tracks' divisions and lengths). */
  pattern(): Pattern
  /** The page's visibility: polls and ticks stop while it is hidden and resume on show. Omitted: always visible. */
  visibility?: {
    hidden(): boolean
    onChange(listener: () => void): () => void
  }
}

export interface Playhead {
  readonly heads: Store<Heads>
  /** Run the polls and the ticks, or stop them and clear the heads. */
  setActive(on: boolean): void
  dispose(): void
}

interface Held {
  readonly read: PlayheadRead
  readonly countingIn: boolean
  readonly countBeat: number
}

function sameSteps(
  a: Readonly<Partial<Record<EngineId, number>>>,
  b: Readonly<Partial<Record<EngineId, number>>>,
): boolean {
  const keys = Object.keys(a) as EngineId[]
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

export function createPlayhead(deps: PlayheadDeps): Playhead {
  const heads = createStore<Heads>(NO_HEADS)
  let polling: ReturnType<typeof setInterval> | null = null
  let ticking: ReturnType<typeof setInterval> | null = null
  let held: Held | null = null
  let reading = false
  let generation = 0
  /** Whether the view wants the head (on), whatever the page's visibility. */
  let wanted = false

  const beatNow = (): number | null => {
    const clock = deps.clock()
    return clock ? beatAt(clock, deps.now()) : null
  }

  const tick = () => {
    if (!held) return
    const beat = beatNow()
    // No clock event yet: the read's own steps stand until one comes.
    const at = beat ?? held.read.beat
    const steps = playheads(held.read, at, deps.pattern())
    const countBeat = held.countingIn
      ? Math.min(4, Math.max(1, held.countBeat + Math.floor(Math.max(0, at - held.read.beat))))
      : 0
    const current = heads.getState()
    if (
      current.countingIn === held.countingIn &&
      current.countBeat === countBeat &&
      sameSteps(current.steps, steps)
    ) {
      return
    }
    heads.set({ steps, countingIn: held.countingIn, countBeat })
  }

  const poll = () => {
    if (reading) return
    reading = true
    const mine = generation
    deps.read().then(
      (state) => {
        if (mine !== generation) return
        reading = false
        const position = state.position
        if (!position) {
          held = null
          heads.set(NO_HEADS)
          return
        }
        held = {
          read: { steps: position.steps, beat: beatNow() ?? 0 },
          countingIn: position.countingIn,
          countBeat: position.countingIn ? position.beat : 0,
        }
        tick()
      },
      () => {
        if (mine === generation) reading = false
      },
    )
  }

  const stop = () => {
    generation += 1
    if (polling !== null) clearInterval(polling)
    if (ticking !== null) clearInterval(ticking)
    polling = null
    ticking = null
    held = null
    reading = false
    heads.set(NO_HEADS)
  }

  const start = () => {
    if (polling !== null) return
    poll()
    polling = setInterval(poll, POLL_MS)
    ticking = setInterval(tick, TICK_MS)
  }

  const sync = () => {
    const visible = !deps.visibility?.hidden()
    if (wanted && visible) start()
    else if (polling !== null) stop()
  }
  const unlisten = deps.visibility?.onChange(sync)

  return {
    heads,
    setActive(on) {
      wanted = on
      sync()
    },
    dispose() {
      wanted = false
      unlisten?.()
      stop()
    },
  }
}
