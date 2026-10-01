import type {
  EngineResult,
  EvalResult,
  MeterFrame,
  RackState,
  RackVoice,
  RecordingResult,
  ServerStatus,
} from '@usyn/sc-core'
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import type {
  AppSettings,
  AppSettingsPatch,
  AppUiState,
  IpcEvent,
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
  /** One engine command — the same channel MIDI, musical typing and the panel use. */
  engine: (cmd: EngineCommandInput): Promise<EngineResult> => window.usyn.invoke('sc:engine', cmd),
  /** The path of a dropped or picked file, for `loadSample`. */
  pathForFile: (file: File): string => window.usyn.pathForFile(file),
  onEvent: (callback: (event: IpcEvent) => void): (() => void) => window.usyn.onEvent(callback),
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
  ServerStatus,
}
