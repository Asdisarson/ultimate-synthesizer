import {
  CAPTURE_MARGIN_SECONDS,
  CAPTURE_TAIL_MAX_SECONDS,
  type EngineRack,
  isPreparing,
  type RackState,
  SAMPLE_LOAD_TIMEOUT_MS,
} from '@usyn/sc-core'
import type { EngineCommandInput, EngineId } from '@usyn/sc-core/engines'

/** How long a play or a sample load waits for its engine to finish preparing. */
export const PREPARE_TIMEOUT_MS = 30_000
/** On top of an engine command's own duration: recorder start, analysis, the WS round trip. */
const ENGINE_REQUEST_SLACK_MS = 30_000

/** The engine a sounding command needs playable, or null for one that plays nothing. */
function soundingEngine(cmd: EngineCommandInput, state: RackState): EngineId | null {
  if (cmd.op === 'playNotes') return state.activeEngine
  if (cmd.op === 'loadSample') return cmd.engine ?? state.activeEngine
  return null
}

const needsPlayable = (cmd: EngineCommandInput): boolean =>
  cmd.op === 'playNotes' || cmd.op === 'loadSample'

/** The rack's state now, and its state events (the unsubscribe it returns ends them). */
export interface RackStateSource {
  read(): RackState | Promise<RackState>
  subscribe(listener: (state: RackState) => void): () => void
  /**
   * Aborted when the source goes away — the app connection closed, the
   * headless rack dropped — with the reason a wait then rejects with.
   */
  readonly signal?: AbortSignal
}

/**
 * Before a play or a sample load: right after a boot the wavetables are still
 * being built and the sample engines are still loading their sample, and the
 * rack rejects a command for an engine in that state. Wait — driven by the
 * rack's own state events, never a guessed delay — until the engine is no
 * longer preparing (it is playable, or failed for good), at most `timeoutMs`;
 * the command then gets the rack's own answer either way. A source that goes
 * away meanwhile (its `signal` aborts) ends the wait at once: it rejects with
 * the signal's reason.
 */
export async function untilPlayable(
  cmd: EngineCommandInput,
  source: RackStateSource,
  timeoutMs = PREPARE_TIMEOUT_MS,
): Promise<void> {
  if (!needsPlayable(cmd)) return
  const { signal } = source
  signal?.throwIfAborted()
  let settle: () => void = () => {}
  let fail: (reason: unknown) => void = () => {}
  const settled = new Promise<void>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  settled.catch(() => {}) // awaited below; a close during the read must not go unhandled
  const check = (state: RackState): void => {
    const engine = soundingEngine(cmd, state)
    if (!engine || !isPreparing(state.unavailable[engine])) settle()
  }
  const onAbort = () => fail(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  // Subscribe before reading, so a state change in between is never missed.
  const unsubscribe = source.subscribe(check)
  const timer = setTimeout(settle, timeoutMs)
  try {
    check(await source.read())
    await settled
  } finally {
    clearTimeout(timer)
    unsubscribe()
    signal?.removeEventListener('abort', onAbort)
  }
}

/** The headless rack as a RackStateSource; `signal` aborts when the rack is dropped. */
export function rackStateSource(rack: EngineRack, signal?: AbortSignal): RackStateSource {
  return {
    signal,
    read: () => rack.snapshot(),
    subscribe: (listener) => {
      rack.on('state', listener)
      return () => rack.off('state', listener)
    },
  }
}

/**
 * How long to wait for the app's answer to an engine command: at least the WS
 * default, and for a phrase its length (plus the capture's tail) plus slack.
 * The wait for a preparing engine happens before the request is sent.
 */
export function engineRequestTimeoutMs(cmd: EngineCommandInput, defaultMs: number): number {
  if (cmd.op === 'playNotes') {
    const end = cmd.notes.reduce((last, note) => Math.max(last, note.start + note.duration), 0)
    const recorded = end + (cmd.capture ? CAPTURE_TAIL_MAX_SECONDS + CAPTURE_MARGIN_SECONDS : 0)
    return Math.max(defaultMs, Math.ceil(recorded * 1000) + ENGINE_REQUEST_SLACK_MS)
  }
  if (cmd.op === 'loadSample') {
    return Math.max(defaultMs, SAMPLE_LOAD_TIMEOUT_MS + ENGINE_REQUEST_SLACK_MS)
  }
  return defaultMs
}
