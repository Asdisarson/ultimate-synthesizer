import type { EngineResult, EvalResult, RecordingResult } from '@usyn/sc-core'
import type { EngineCommandInput } from '@usyn/sc-core/engines'

/**
 * One interface, two implementations: AppBackend relays over WS to the running
 * Electron app (the app owns SC — Claude turns the same knobs the user sees);
 * HeadlessBackend owns a private ScSession when no app is running. Every tool
 * is written once against this interface.
 */
export interface Backend {
  readonly mode: 'app' | 'headless'
  status(): Promise<Record<string, unknown>>
  /** Ensure SC is actually booted (in app mode the app boots its session). */
  boot(): Promise<void>
  eval(code: string, timeoutMs?: number): Promise<EvalResult>
  stopAll(): Promise<void>
  setVolume(db: number): Promise<void>
  record(seconds: number, name?: string): Promise<RecordingResult>
  postLog(lines: number): Promise<string[]>
  /**
   * One engine command (the shared `engineCommandSchema` union) on the
   * instrument's engine rack — the app's, so the UI mirrors it, or the
   * headless one. Never boots SC. A play or a sample load first waits (rack
   * events, bounded) for an engine that is still preparing after a boot.
   */
  engine(cmd: EngineCommandInput): Promise<EngineResult>
  /** App mode only — UI state snapshot. */
  getState?(): Promise<Record<string, unknown>>
  /**
   * App mode only — `masterVolumeDb` and `<engine>.<param>` keys; the user's
   * knobs move live. Resolves with what the app stored (clamped).
   */
  setParams?(params: Record<string, number>): Promise<Record<string, number>>
}

/** What the `synth_*` tools drive: the engine side of a backend. */
export type EngineBackend = Pick<Backend, 'mode' | 'boot' | 'engine'>

export class AppOnlyError extends Error {
  constructor(tool: string) {
    super(
      `${tool} needs the ultimate-synthesizer app running (APP_NOT_RUNNING). ` +
        'Headless mode is active — sc_* and synth_* tools still work.',
    )
    this.name = 'AppOnlyError'
  }
}
