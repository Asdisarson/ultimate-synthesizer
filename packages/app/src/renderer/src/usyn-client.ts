import type {
  EngineResult,
  EvalResult,
  MeterFrame,
  RackState,
  RackVoice,
  RecordingResult,
  ScopeSource,
  ServerStatus,
} from '@usyn/sc-core'
import type { BenchCommandInput, BenchResult } from '@usyn/sc-core/bench'
import type {
  ArpSettings,
  ArpSettingsPatch,
  ClockFollowUpdate,
  ClockHandshake,
  ClockSettingsPatch,
  ClockState,
  EngineCommandInput,
  EngineId,
} from '@usyn/sc-core/engines'
import type {
  MixParams,
  MixState,
  ModParams,
  ModState,
  PerformParams,
  PerformState,
  SeqParams,
  SeqState,
} from '@usyn/sc-core/protocol'
import type {
  AppSettings,
  AppSettingsPatch,
  AppUiState,
  AudioOutputInfo,
  AudioOutputList,
  DeviceNotice,
  IpcEvent,
  SequencedEvent,
  StorageNotice,
  SurfaceRequest,
  SurfaceStatus,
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
  setMasterMono: (on: boolean): Promise<void> => window.usyn.invoke('sc:masterMono', on),
  record: (seconds: number): Promise<RecordingResult> => window.usyn.invoke('sc:record', seconds),
  /** Save the scope's picture (a PNG data URL); main names and writes it, and answers with the name. */
  saveScopePicture: (png: string): Promise<string> =>
    window.usyn.invoke('sc:saveScopePicture', png),
  revealPicture: (): Promise<boolean> => window.usyn.invoke('sc:revealPicture'),
  /** Presets as files (#219): main writes, names and reads them; no path crosses. */
  exportPreset: (engine: EngineId): Promise<string> =>
    window.usyn.invoke('sc:exportPreset', engine),
  revealExport: (): Promise<boolean> => window.usyn.invoke('sc:revealExport'),
  importPreset: (): Promise<{ engine: EngineId; name: string } | null> =>
    window.usyn.invoke('sc:importPreset'),
  /** Show the take recorded last in Finder (main knows its path); false when there is none. */
  revealRecording: (): Promise<boolean> => window.usyn.invoke('sc:revealRecording'),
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
  /** What the scope reads: the output, or one engine before its inserts (the Scope view's pick). */
  scopeSource: (source: ScopeSource): Promise<void> => window.usyn.invoke('sc:scopeSource', source),
  /** The scope's frames carry the two sides apart (the stereo picture) or their mix. */
  scopeStereo: (on: boolean): Promise<void> => window.usyn.invoke('sc:scopeStereo', on),
  /** Load sample…: main's own file dialog, then a load into `engine`; null if cancelled. */
  pickSample: (engine: EngineId): Promise<EngineResult | null> =>
    window.usyn.invoke('sc:pickSample', engine),
  /** Change the clock's internal tempo (20-300) or source (#55). */
  setClock: (patch: ClockSettingsPatch): Promise<ClockState> =>
    window.usyn.invoke('sc:setClock', patch),
  /** MIDI clock in: this page's clock, for main's offset (sent only while the source is `midi`). */
  clockHandshake: (page: ClockHandshake): Promise<void> =>
    window.usyn.invoke('sc:clockHandshake', page),
  /** MIDI clock in: the follower's state, on change (sent only while the source is `midi`). */
  clockFollow: (update: ClockFollowUpdate): Promise<void> =>
    window.usyn.invoke('sc:clockFollow', update),
  /** Change the active engine's arp settings (#56). */
  setArp: (patch: ArpSettingsPatch): Promise<ArpSettings> => window.usyn.invoke('sc:setArp', patch),
  /** Read or change the active engine's performance block and the global transpose (#58, 50.7). */
  perform: (params: PerformParams): Promise<PerformState> =>
    window.usyn.invoke('sc:perform', params),
  /** Read or change the mix (#95, #96): strips, insert slots and their order, returns, master section. Checked whole: a bad field changes nothing. */
  mix: (params: MixParams): Promise<MixState> => window.usyn.invoke('sc:mix', params),
  /** Read or change the modulation (#95, #96): LFOs, follower, macro knobs, assignments. */
  mod: (params: ModParams): Promise<ModState> => window.usyn.invoke('sc:mod', params),
  /** Read the sequencer or change it (#136, #137): steps, chain, transport, mutes, record, Keep, metronome, sets. Checked whole: a bad part changes nothing. */
  seq: (params: SeqParams): Promise<SeqState> => window.usyn.invoke('sc:seq', params),
  /** One Bench command (#236); the answer is the patch as it stands. */
  bench: (command: BenchCommandInput): Promise<BenchResult> =>
    window.usyn.invoke('sc:bench', command),
  /** One tap of tap tempo (46.3); the clock's state after it. */
  tapClock: (): Promise<ClockState> => window.usyn.invoke('sc:tapClock'),
  /** The machine's audio outputs and the macOS default's name (#65); rejects if they can't be listed. */
  listAudioOutputs: (): Promise<AudioOutputList> => window.usyn.invoke('sc:listAudioOutputs'),
  /** 65.5's "Use <default> this time": boot on the system default once; the pin stays saved. */
  bootDefaultOnce: (): Promise<AppUiState> => window.usyn.invoke('sc:useDefaultOutputOnce'),
  /** Take the device notice down (a degraded warning's Dismiss). */
  dismissDeviceNotice: (): Promise<void> => window.usyn.invoke('sc:dismissDeviceNotice'),
  /** The control surface (#98): its status, the plug-in question, a pairing, the remembered iPads. The Mac window's alone: main refuses the iPad's page. */
  surface: (request: SurfaceRequest): Promise<SurfaceStatus> =>
    window.usyn.invoke('sc:surface', request),
  /** The path of a dropped file, for `loadSample` ('' for one that is not on disk). */
  pathForFile: (file: File): string => window.usyn.pathForFile(file),
  onEvent: (callback: (event: SequencedEvent) => void): (() => void) =>
    window.usyn.onEvent(callback),
}

export type {
  AppSettings,
  AppSettingsPatch,
  AppUiState,
  AudioOutputInfo,
  AudioOutputList,
  DeviceNotice,
  EngineCommandInput,
  EngineResult,
  EvalResult,
  IpcEvent,
  MeterFrame,
  MixParams,
  MixState,
  ModParams,
  ModState,
  RackState,
  RackVoice,
  SeqParams,
  SeqState,
  SequencedEvent,
  ServerStatus,
  StorageNotice,
  UiSnapshot,
}
