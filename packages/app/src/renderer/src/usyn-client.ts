import type {
  EngineResult,
  EvalResult,
  MeterFrame,
  RackState,
  RackVoice,
  RecordingResult,
  ServerStatus,
} from '@usyn/sc-core'
import type { EngineCommandInput, EngineId } from '@usyn/sc-core/engines'
import type {
  AppSettings,
  AppSettingsPatch,
  AppUiState,
  IpcEvent,
  SequencedEvent,
  StorageNotice,
  UiSnapshot,
  UsynBridge,
} from '../../shared/ipc-contract.js'

declare global {
  interface Window {
    usyn: UsynBridge
  }
}

/** Typed facade over the preload bridge — the only way the UI touches main. */
export const usyn = {
  boot: (): Promise<AppUiState> => window.usyn.invoke('sc:boot'),
  quit: (): Promise<AppUiState> => window.usyn.invoke('sc:quit'),
  eval: (code: string): Promise<EvalResult> => window.usyn.invoke('sc:eval', code),
  stopAll: (): Promise<void> => window.usyn.invoke('sc:stopAll'),
  setVolume: (db: number): Promise<void> => window.usyn.invoke('sc:setVolume', db),
  record: (seconds: number): Promise<RecordingResult> => window.usyn.invoke('sc:record', seconds),
  getState: (): Promise<AppUiState> => window.usyn.invoke('sc:getState'),
  postLog: (lines: number): Promise<string[]> => window.usyn.invoke('sc:postLog', lines),
  getSettings: (): Promise<AppSettings> => window.usyn.invoke('sc:getSettings'),
  setSettings: (patch: AppSettingsPatch): Promise<AppSettings> =>
    window.usyn.invoke('sc:setSettings', patch),
  /**
   * One engine command — the same channel MIDI, musical typing and the panel use.
   * `origin`: which of the window's inputs sent it (default: its own controls).
   */
  engine: (cmd: EngineCommandInput, origin?: 'ui' | 'midi'): Promise<EngineResult> =>
    window.usyn.invoke('sc:engine', cmd, origin),
  /** What the window mirrors, read in main at one instant, with the seq of the last event before it. */
  getSnapshot: (): Promise<UiSnapshot> => window.usyn.invoke('sc:getSnapshot'),
  /** The display slot watches (shown, in a visible window) or not: main sends `scope` frames only while it does. */
  scope: (on: boolean): Promise<void> => window.usyn.invoke('sc:scope', on),
  /** Load sample…: main's own file dialog, then a load into `engine`; null if cancelled. */
  pickSample: (engine: EngineId): Promise<EngineResult | null> =>
    window.usyn.invoke('sc:pickSample', engine),
  /** The path of a dropped file, for `loadSample` ('' for one that is not on disk). */
  pathForFile: (file: File): string => window.usyn.pathForFile(file),
  onEvent: (callback: (event: SequencedEvent) => void): (() => void) =>
    window.usyn.onEvent(callback),
}

export type {
  AppSettings,
  AppSettingsPatch,
  AppUiState,
  EngineCommandInput,
  EngineResult,
  EvalResult,
  IpcEvent,
  MeterFrame,
  RackState,
  RackVoice,
  SequencedEvent,
  ServerStatus,
  StorageNotice,
  UiSnapshot,
}
