import type { EvalResult, MeterFrame, RecordingResult, ServerStatus } from '@usyn/sc-core'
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
  onEvent: (callback: (event: IpcEvent) => void): (() => void) => window.usyn.onEvent(callback),
}

export type {
  AppSettings,
  AppSettingsPatch,
  AppUiState,
  EvalResult,
  IpcEvent,
  MeterFrame,
  ServerStatus,
}
