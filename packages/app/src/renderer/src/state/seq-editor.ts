/**
 * The Sequencer view's step edits (#137), the way the mixer's knobs go
 * (mix-editor.ts): a step shows as its edit at once — an overlay the editor
 * and the track rows read over main's pattern — and goes to main through the
 * frame coalescer, every edit of a frame folded into ONE `seq` request with
 * one `steps` part, however fast a velocity is dragged. A step touched twice in
 * a frame goes once, as its last whole shape (every edit is built over the
 * overlay, so none loses another's). A release sends what waits at once.
 * Main checks the request whole and answers with the state after it; that
 * answer lands in the mirror (as the `seq` event does, whichever comes first),
 * and a step's overlay goes once its drag has let go and every send naming it
 * has answered. A refused request drops the overlay and is logged: the view
 * shows main's pattern.
 *
 * Everything else the view asks (a track's length, the bank, the chain, the
 * transport, a mute, a set) is a one-off `request`: step edits waiting go out
 * first, so the order a user made things in is the order main sees them.
 */
import {
  EMPTY_STEP,
  type EngineId,
  type SeqParams,
  type SeqState,
  type Step,
  type StepEdit,
  seqSnapshotOf,
  stepAt,
} from '@usyn/sc-core/engines'
import { stepEdit, stepKey, stepsRequest } from '../lib/sequencer-view.js'
import { FrameCoalescer, type FrameScheduler } from './frame-coalescer.js'
import { type InstrumentState, withSequencer } from './instrument.js'
import { createStore, type Store } from './store.js'

/** One step of one slot of the bank, by name. */
export interface StepTarget {
  readonly slot: number
  readonly engine: EngineId
  readonly index: number
}

/** The overlay's key for a step. */
export function overlayKey(target: StepTarget): string {
  return stepKey(target.slot, target.engine, target.index)
}

/** The steps the view shows over main's, by `overlayKey`. */
export type StepOverlay = Readonly<Record<string, Step>>

export interface SeqEditSends {
  seq(params: SeqParams): Promise<SeqState>
}

interface Pending {
  readonly target: StepTarget
  readonly step: Step
}

interface Entry {
  held: boolean
  inFlight: number
}

export interface SeqEditor {
  readonly overlay: Store<StepOverlay>
  /** The step as the view shows it now: the overlay's, else main's pattern's, of `slot` (the live one when left out). */
  read(engine: EngineId, index: number, slot?: number): Step
  /**
   * Make `update` of the step as it shows now and send it: `held` while a gesture
   * has it (a velocity drag; `release` ends it). Answers the step's target and its new shape.
   * A gesture passes the `slot` it began on, so a pattern that changes under it (a queued
   * switch landing) cannot move the edit, or leave its overlay held, in another slot.
   */
  change(
    engine: EngineId,
    index: number,
    update: (step: Step) => Step,
    held?: boolean,
    slot?: number,
  ): { target: StepTarget; step: Step }
  /** A gesture (a velocity drag) moves a step: shown now, held over main's pattern until `release`. */
  drag(target: StepTarget, step: Step): void
  /** A one-off step change (a click): shown until main answers. */
  set(target: StepTarget, step: Step): void
  /** The gesture let go: what waits goes out now. */
  release(target: StepTarget): void
  /** Send what waits now. */
  flush(): void
  /** One request that is not a step edit: what waits goes first. Resolves with main's answer; a refusal is logged, not thrown. */
  request(params: SeqParams, what?: string): Promise<SeqState | null>
  /** Drop what waits, unsent. */
  dispose(): void
}

/** One `seq` request out of a frame's step edits (null for none), in the order the steps were first touched. */
export function buildStepsRequest(batch: ReadonlyMap<string, Pending>): SeqParams | null {
  const edits: StepEdit[] = []
  for (const { target, step } of batch.values()) {
    edits.push(stepEdit(target.engine, target.index, step, target.slot))
  }
  return edits.length > 0 ? stepsRequest(edits) : null
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createSeqEditor(
  store: Store<InstrumentState>,
  sends: SeqEditSends,
  frames?: FrameScheduler,
): SeqEditor {
  const overlay = createStore<StepOverlay>({})
  const entries = new Map<string, Entry>()

  const dropIfSettled = (key: string) => {
    const entry = entries.get(key)
    if (!entry || entry.held || entry.inFlight > 0) return
    entries.delete(key)
    overlay.update((current) => {
      if (!(key in current)) return current
      const { [key]: _dropped, ...rest } = current
      return rest
    })
  }

  const apply = (answer: SeqState) =>
    store.update((current) => withSequencer(current, seqSnapshotOf(answer)))

  const track = (keys: readonly string[], request: Promise<unknown>) => {
    for (const key of keys) {
      const entry = entries.get(key)
      if (entry) entry.inFlight += 1
    }
    request.then(
      () => {
        for (const key of keys) {
          const entry = entries.get(key)
          if (entry) entry.inFlight -= 1
          dropIfSettled(key)
        }
      },
      (err: unknown) => {
        for (const key of keys) {
          const entry = entries.get(key)
          if (entry) {
            entry.inFlight -= 1
            entry.held = false
          }
          dropIfSettled(key)
        }
        console.error(`[usyn] could not set the steps: ${reason(err)}`)
      },
    )
  }

  // One chain: a request goes out when the one before it has answered, so answers
  // apply in the order the requests were made (a slow early answer never lands over a newer one).
  let tail: Promise<unknown> = Promise.resolve()
  let outstanding = 0
  const noop = () => {}
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = outstanding === 0 ? job() : tail.then(job)
    outstanding += 1
    tail = run.then(noop, noop).then(() => {
      outstanding -= 1
    })
    return run
  }

  const coalescer = new FrameCoalescer<Pending>((batch) => {
    const request = buildStepsRequest(batch)
    if (request) {
      track(
        [...batch.keys()],
        enqueue(() => sends.seq(request).then(apply)),
      )
    }
  }, frames)

  const edit = (target: StepTarget, step: Step, held: boolean) => {
    const key = overlayKey(target)
    const entry = entries.get(key) ?? { held: false, inFlight: 0 }
    entry.held = held
    entries.set(key, entry)
    overlay.update((current) => (current[key] === step ? current : { ...current, [key]: step }))
    coalescer.set(key, { target, step })
  }

  const read = (engine: EngineId, index: number, slot?: number): Step => {
    const sequencer = store.getState().sequencer
    const at = slot ?? sequencer.current
    const shown = overlay.getState()[overlayKey({ slot: at, engine, index })]
    if (shown) return shown
    // Main's copy is the live slot's pattern: another slot has only what is in flight.
    const held = at === sequencer.current ? sequencer.pattern?.tracks[engine] : undefined
    return held ? stepAt(held, index) : EMPTY_STEP
  }

  return {
    overlay,
    read,
    change(engine, index, update, held = false, slot) {
      const target: StepTarget = { slot: slot ?? store.getState().sequencer.current, engine, index }
      const step = update(read(engine, index, target.slot))
      edit(target, step, held)
      return { target, step }
    },
    drag: (target, step) => edit(target, step, true),
    set: (target, step) => edit(target, step, false),
    release(target) {
      const key = overlayKey(target)
      coalescer.flush()
      const entry = entries.get(key)
      if (entry) entry.held = false
      dropIfSettled(key)
    },
    flush: () => coalescer.flush(),
    async request(params, what = 'sequencer') {
      coalescer.flush()
      try {
        return await enqueue(async () => {
          const answer = await sends.seq(params)
          apply(answer)
          return answer
        })
      } catch (err) {
        console.error(`[usyn] could not set the ${what}: ${reason(err)}`)
        return null
      }
    },
    dispose: () => coalescer.dispose(),
  }
}
