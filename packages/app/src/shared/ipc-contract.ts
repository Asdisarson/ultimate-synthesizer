import type { EvalResult, MeterFrame, RecordingResult, ServerStatus } from '@usyn/sc-core'

/**
 * The typed contract between main, preload, and renderer — one module imported
 * by all three sides. Request/response over invoke/handle channels; server
 * pushes over the single event channel (the predecessor had no push path at
 * all, which is why its inbound OSC never got wired).
 */
export const IPC_EVENT_CHANNEL = 'usyn:event'

export interface AppUiState {
  readonly sessionState: string
  readonly booted: boolean
  readonly masterVolumeDb: number
  readonly lastEval: string | null
}

export interface IpcCommands {
  'sc:boot': () => Promise<AppUiState>
  'sc:quit': () => Promise<AppUiState>
  'sc:eval': (code: string) => Promise<EvalResult>
  'sc:stopAll': () => Promise<void>
  'sc:setVolume': (db: number) => Promise<void>
  'sc:record': (seconds: number) => Promise<RecordingResult>
  'sc:getState': () => Promise<AppUiState>
  'sc:postLog': (lines: number) => Promise<string[]>
}

export type IpcChannel = keyof IpcCommands

export type IpcEvent =
  | { kind: 'post'; line: string }
  | { kind: 'status'; status: ServerStatus }
  | { kind: 'meter'; meter: MeterFrame }
  | { kind: 'state'; state: AppUiState }

export interface UsynBridge {
  invoke<C extends IpcChannel>(
    channel: C,
    ...args: Parameters<IpcCommands[C]>
  ): ReturnType<IpcCommands[C]>
  onEvent(callback: (event: IpcEvent) => void): () => void
}
