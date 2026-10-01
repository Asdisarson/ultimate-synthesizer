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

/** App-level preferences persisted by main (`settings.json` in the app-support dir). */
export interface AppSettings {
  readonly version: 1
  /** Boot SuperCollider when the app launches (D12). */
  readonly autoBoot: boolean
  /** The Web MIDI input to play from; null = all inputs. */
  readonly midiInput: string | null
  /** Musical typing: the octave the A key plays C in (C4 = MIDI 60). */
  readonly qwertyOctave: number
}

/**
 * A partial settings change; main validates it before applying. Omit a field to leave
 * it unchanged — one sent as `undefined` is rejected (the type can't forbid it).
 */
export type AppSettingsPatch = Partial<Omit<AppSettings, 'version'>>

export interface IpcCommands {
  'sc:boot': () => Promise<AppUiState>
  'sc:quit': () => Promise<AppUiState>
  'sc:eval': (code: string) => Promise<EvalResult>
  'sc:stopAll': () => Promise<void>
  'sc:setVolume': (db: number) => Promise<void>
  'sc:record': (seconds: number) => Promise<RecordingResult>
  'sc:getState': () => Promise<AppUiState>
  'sc:postLog': (lines: number) => Promise<string[]>
  'sc:getSettings': () => Promise<AppSettings>
  /** Rejects (changing nothing) unless every field in the patch is valid. */
  'sc:setSettings': (patch: AppSettingsPatch) => Promise<AppSettings>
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
