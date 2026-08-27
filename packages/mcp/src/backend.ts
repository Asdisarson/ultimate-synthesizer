import type { EvalResult, RecordingResult } from '@usyn/sc-core'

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
  /** App mode only — UI state snapshot. */
  getState?(): Promise<Record<string, unknown>>
  /** App mode only — turn named params; the user's knobs move live. */
  setParams?(params: Record<string, number>): Promise<void>
}

export class AppOnlyError extends Error {
  constructor(tool: string) {
    super(
      `${tool} needs the ultimate-synthesizer app running (APP_NOT_RUNNING). ` +
        'Headless mode is active — sc_* tools still work.',
    )
    this.name = 'AppOnlyError'
  }
}
