// Type-only imports: this module is bundled into the preload and the renderer,
// where sc-core's main entry (node:dgram, child_process…) must never load.

import type {
  AudioOutput,
  EngineResult,
  EvalResult,
  MeterFrame,
  RackState,
  RackVoice,
  RecordingResult,
  ScopeFrame,
  ScopeSource,
  ServerStatus,
} from '@usyn/sc-core'
import type {
  ArpSettings,
  ArpSettingsPatch,
  ClockFollowUpdate,
  ClockHandshake,
  ClockOutGrid,
  ClockSettingsPatch,
  ClockState,
  EngineCommandInput,
  EngineId,
  RollLocks,
} from '@usyn/sc-core/engines'
import type {
  AppState,
  BenchCommandInput,
  BenchPatch,
  BenchResult,
  MixParams,
  MixState,
  ModParams,
  ModState,
  PerformParams,
  PerformState,
  SeqParams,
  SeqSnapshot,
  SeqState,
} from '@usyn/sc-core/protocol'
import type { UiPrefs } from './ui-prefs.js'
import type { XoneK2Settings } from './xone-k2.js'

/**
 * The typed contract between main, preload, and renderer — one module imported
 * by all three sides. Request/response over invoke/handle channels; server
 * pushes over the single event channel (the predecessor had no push path at
 * all, which is why its inbound OSC never got wired).
 */
export const IPC_EVENT_CHANNEL = 'usyn:event'

/** The app state main reports — the WS protocol's `appStateSchema`, so the two can't drift. */
export type AppUiState = Readonly<AppState>

/**
 * Musical typing's octave range: the A key plays C of the octave (C4 = MIDI 60), so
 * octave −1 starts at MIDI 0 and octave 8's top key (+16) is MIDI 124. Main validates
 * `qwertyOctave` against it; the renderer clamps Z / X and the strip's −/+ to it.
 */
export const QWERTY_OCTAVE_MIN = -1
export const QWERTY_OCTAVE_MAX = 8
export const QWERTY_OCTAVE_DEFAULT = 4

/**
 * Musical typing's velocity ladder (#163): C steps down it, V up. Main accepts only
 * these; 100 is the velocity every typed note had before the ladder.
 */
export const TYPING_VELOCITIES = [20, 40, 60, 80, 100, 127] as const
export const TYPING_VELOCITY_DEFAULT = 100

/** Whether `value` is a rung of the typing velocity ladder. */
export function isTypingVelocity(value: unknown): value is number {
  return (TYPING_VELOCITIES as readonly unknown[]).includes(value)
}

/**
 * Musical typing's key layouts (#166): Piano (the A row white keys, the row above the
 * black), Wicki-Hayden (a whole tone along a row; each Q-row key a fourth above the A key
 * below-right of it and a fifth above the one below-left: Q = A + 5, W = A + 7) and fourths
 * (a semitone along a row, the Q row a fourth above).
 */
export const TYPING_LAYOUTS = ['piano', 'wicki', 'fourths'] as const
export type TypingLayout = (typeof TYPING_LAYOUTS)[number]
export const TYPING_LAYOUT_DEFAULT: TypingLayout = 'piano'

/** Whether `value` names one of the typing layouts. */
export function isTypingLayout(value: unknown): value is TypingLayout {
  return (TYPING_LAYOUTS as readonly unknown[]).includes(value)
}

/** App-level preferences persisted by main (`settings.json` in the app-support dir). */
export interface AppSettings {
  readonly version: 1
  /** Boot SuperCollider when the app launches (D12). */
  readonly autoBoot: boolean
  /** The Web MIDI input to play from; null = all inputs. */
  readonly midiInput: string | null
  /**
   * The Web MIDI output the internal clock's pulses, Start and Stop go to (#134); null = off,
   * nothing sent. The hardware setup's, never a preset's, set only from the Mac window.
   */
  readonly midiClockOut: string | null
  /**
   * The Xone:K2 layout (`shared/xone-k2.ts`): whether a connected K2 is the window's
   * controller, and the channel it sends on. The hardware setup's. A patch replaces the block.
   */
  readonly xoneK2: XoneK2Settings
  /** Musical typing: the octave the A key plays C in (C4 = MIDI 60). */
  readonly qwertyOctave: number
  /** Musical typing: the velocity every typed note plays at, a rung of `TYPING_VELOCITIES` (#163). */
  readonly typingVelocity: number
  /** Musical typing: which key plays which note (#166). */
  readonly typingLayout: TypingLayout
  /**
   * The audio output scsynth plays on, as macOS names it (#65); null = the
   * system default, followed live. Changed through `sc:setSettings`: main
   * reboots SC onto it when SC is running.
   */
  readonly audioOutput: string | null
  /**
   * The groups each engine's rolls leave alone (#142); an engine absent here
   * has the defaults (`DEFAULT_ROLL_LOCKS`). A patch replaces the whole record.
   */
  readonly rollLocks: RollLocks
  /** How the window is laid out and what it remembers (`ui-prefs.ts`). A patch replaces the block. */
  readonly ui: UiPrefs
}

/**
 * A partial settings change; main validates it before applying. Omit a field to leave
 * it unchanged — one sent as `undefined` is rejected (the type can't forbid it).
 */
export type AppSettingsPatch = Partial<Omit<AppSettings, 'version'>>

/**
 * Who sent an engine command, as main tells it from the channel it arrived on:
 * the window's own controls (`ui`), its MIDI input (`midi`, which the renderer
 * names when it sends), Claude over the control server (`mcp`), or a control
 * surface, the page on a wired iPad (`surface`, #98). Never read from the
 * command itself: the command schema is shared with the MCP. A surface never
 * sends as `ui`: the Mac window would take its moves for its own echoes.
 */
export type CommandOrigin = 'ui' | 'midi' | 'mcp' | 'surface'

/** Where a param change came from — a command's origin, or a preset load (`preset`). */
export type ParamOrigin = CommandOrigin | 'preset'

/** How many post-log lines a snapshot carries — the renderer's log ring holds as many. */
export const SNAPSHOT_POST_LINES = 1000

/**
 * Everything a window mirrors, read in main at one instant. `seq` is the seq of
 * the last event sent before it was read: the renderer subscribes first, then
 * applies the snapshot, then only events with a higher seq.
 */
export interface UiSnapshot {
  readonly seq: number
  readonly state: AppUiState
  /** The rack's state: active engine, every engine's params, wheels, pedal. */
  readonly engine: RackState
  readonly voices: readonly RackVoice[]
  /** The last server status; null while SC is not running. */
  readonly status: ServerStatus | null
  /** The post log's last SNAPSHOT_POST_LINES lines, oldest first. */
  readonly postLog: readonly string[]
  /** Engine state and presets aren't reaching the disk this session; null when they are. */
  readonly storage: StorageNotice | null
  /** The clock (#55): tempo, source, lock, transport and the last beat. */
  readonly clock: ClockState
  /** What's wrong with the audio output now (#65); null when nothing is. */
  readonly deviceNotice: DeviceNotice | null
  /** The sequencer (#136), as the `seq` event carries it: no position. A surface's lacks the Mac's part. Not `seq`: that is the event counter. */
  readonly sequencer: SeqSnapshot
}

/**
 * Something about the audio output the window shows next to the session pill
 * (#65) — in the snapshot, and as a `deviceNotice` event when it changes. None
 * takes focus; each comes down on a boot, `sc:useDefaultOutputOnce` or
 * `sc:dismissDeviceNotice`.
 * - `missingAtBoot` (65.5): the pinned output can't be used, so SC was not
 *   booted (auto-boot waits too). `missing`: not connected; `notSelectable`: a
 *   Bluetooth headset macOS isn't routing to. Offer "Use <fallback> this time"
 *   (`sc:useDefaultOutputOnce`; the button names "the system default" when
 *   `fallback` is null) and "Change device…" (Settings).
 * - `startFailed`: scsynth found the device and could not start it, every try.
 *   Offer Reboot (`sc:boot`). `device` null: the system default.
 * - `disconnected` (65.2): the output went away (or stalled) mid-session, so SC
 *   was stopped — no switch to another device. Offer Reboot (`sc:boot`).
 *   `device` null: the system default stalled again after one follow-reboot.
 * - `degraded`: informational — SC plays, but scsynth's input side may be the
 *   microphone. Dismissable.
 */
export type DeviceNotice =
  | {
      readonly kind: 'missingAtBoot'
      readonly device: string
      readonly reason: 'missing' | 'notSelectable'
      /** The current macOS default output's name; null when it can't be listed. */
      readonly fallback: string | null
    }
  | { readonly kind: 'startFailed'; readonly device: string | null }
  | { readonly kind: 'disconnected'; readonly device: string | null }
  | { readonly kind: 'degraded'; readonly detail: string }

/** One audio output as system_profiler lists it (sc-core's AudioOutput). */
export type AudioOutputInfo = AudioOutput

/** `sc:listAudioOutputs`: the machine's outputs, and the macOS default's name (null: none, or unlisted). */
export interface AudioOutputList {
  readonly outputs: readonly AudioOutputInfo[]
  readonly defaultName: string | null
}

/**
 * Why the engine store (state.json, presets.json) isn't saving this session,
 * or what it did to a file at launch (#41) — what main found opening it comes
 * in the snapshot.
 * - `memory`: the store could not open; nothing is saved, and Save and Save
 *   as… last until the app quits.
 * - `readOnly`: a file the load could not read (or set aside) is left as it
 *   is, and changes to it are kept in memory only.
 * - `setAside`: a file was bad and the load moved it aside (#41 review) —
 *   saving works, onto a fresh file, but what the bad one held (the user's
 *   presets) is only in the copy the detail names.
 * - `unsaved`: a save failed after launch (a dir that can't be written, a
 *   full disk) — sent as a `storage` event. The store retries on the next
 *   change and at quit; a save that lands sends the notice main shows
 *   without it (null, or the launch's).
 */
export interface StorageNotice {
  readonly kind: 'memory' | 'readOnly' | 'setAside' | 'unsaved'
  /** What failed, and where — the notice's tooltip. */
  readonly detail: string
}

/**
 * What the Mac window shows about the control surface (#98): an iPad on the
 * cable, and where its use stands. None takes focus (musical typing owns the
 * keyboard). Null: no iPad is plugged in, or the user said "Not now".
 * - `ask`: "iPad connected. Use it to control the instrument?" with Yes, Not
 *   now and the **Always for this iPad** checkbox.
 * - `linking`: Yes was given; the cable's link is still coming up (about 20 s).
 * - `ready`: the surface is on. `url` is the address to bookmark on the iPad,
 *   until that iPad has paired once (null from then on).
 * - `pairing`: a browser on the iPad asks to be remembered; both screens show
 *   `code`. "They match" approves it.
 * - `connected`: the iPad's page is in use.
 * - `failed`: the surface could not start (its port is taken).
 */
export type SurfaceNotice =
  | { readonly kind: 'ask'; readonly ipad: string }
  | { readonly kind: 'linking'; readonly ipad: string }
  | { readonly kind: 'ready'; readonly ipad: string; readonly url: string | null }
  | { readonly kind: 'pairing'; readonly ipad: string; readonly code: string }
  | { readonly kind: 'connected'; readonly ipad: string }
  | { readonly kind: 'failed'; readonly ipad: string; readonly reason: string }

/** An iPad the Mac remembers, for the Settings list. */
export interface RememberedIpad {
  readonly id: string
  readonly name: string
  /** Plugging it in turns the surface on with no question. */
  readonly always: boolean
  readonly lastSeenAt: number
}

export interface SurfaceStatus {
  readonly notice: SurfaceNotice | null
  readonly remembered: readonly RememberedIpad[]
}

/** The Mac window's part in the control surface; every action answers with the status after it. */
export type SurfaceRequest =
  | { readonly action: 'get' }
  /** Use the plugged-in iPad, until it is unplugged. */
  | { readonly action: 'yes'; readonly always: boolean }
  /** Not now: the notice goes away until the iPad is plugged in again. */
  | { readonly action: 'no' }
  /** Stop using the iPad: the surface goes off. */
  | { readonly action: 'off' }
  /**
   * "They match" / "They don't": answer the pairing whose `code` the notice
   * showed. Another pairing that started meanwhile is not answered by it.
   */
  | { readonly action: 'approve'; readonly code: string }
  | { readonly action: 'deny'; readonly code: string }
  | { readonly action: 'setAlways'; readonly id: string; readonly always: boolean }
  /** Forget a remembered iPad: its browser pairs again next time. */
  | { readonly action: 'forget'; readonly id: string }

export interface IpcCommands {
  'sc:boot': () => Promise<AppUiState>
  'sc:quit': () => Promise<AppUiState>
  'sc:eval': (code: string) => Promise<EvalResult>
  'sc:stopAll': () => Promise<void>
  'sc:setVolume': (db: number) => Promise<void>
  /** The mono check (#188): on or off. Needs SC running; never stored. */
  'sc:masterMono': (on: boolean) => Promise<void>
  'sc:record': (seconds: number) => Promise<RecordingResult>
  /**
   * Save the scope's picture (#211): a PNG data URL of what the window drew. Main checks it,
   * names the file and writes it under its own `pictures` folder; resolves with the file's name.
   */
  'sc:saveScopePicture': (png: string) => Promise<string>
  /** Show the picture saved last in Finder; false when there is none yet. Takes no path. */
  'sc:revealPicture': () => Promise<boolean>
  /**
   * Presets as files (#219). Export writes the engine's knob values under main's own
   * `exports` folder and resolves with the file's name. Import opens main's own file dialog,
   * loads the preset it holds as a new user preset and resolves with where it went; null on a cancel.
   */
  'sc:exportPreset': (engine: EngineId) => Promise<string>
  'sc:revealExport': () => Promise<boolean>
  'sc:importPreset': () => Promise<{ engine: EngineId; name: string } | null>
  /** Show the take recorded last in Finder; false when there is none yet. Takes no path. */
  'sc:revealRecording': () => Promise<boolean>
  'sc:getState': () => Promise<AppUiState>
  'sc:postLog': (lines: number) => Promise<string[]>
  'sc:getSettings': () => Promise<AppSettings>
  /** Rejects (changing nothing) unless every field in the patch is valid. */
  'sc:setSettings': (patch: AppSettingsPatch) => Promise<AppSettings>
  /**
   * One engine command (`engineCommandSchema`) — the same union the MCP sends
   * as the WS `engine` method; main validates it. Never boots SC. `origin` says
   * which of the window's inputs sent it (default `ui`); anything else counts as `ui`.
   */
  'sc:engine': (cmd: EngineCommandInput, origin?: 'ui' | 'midi') => Promise<EngineResult>
  /** The state to mirror, read at one instant, and the seq of the last event sent before it. */
  'sc:getSnapshot': () => Promise<UiSnapshot>
  /**
   * Load sample… (#31): main opens its own file dialog (wav / aif / aiff /
   * flac) and loads the picked file into `engine` (sampler or granular) — the
   * path never comes from the renderer. Resolves null if the dialog is
   * cancelled; rejects like `loadSample` (the current sample keeps playing).
   */
  'sc:pickSample': (engine: EngineId) => Promise<EngineResult | null>
  /**
   * The display slot is watching (true: shown, in a visible window) or not:
   * `scope` frames flow only while it is and SC is ready. Anything but `true` is off.
   */
  'sc:scope': (on: boolean) => Promise<void>
  /**
   * What the scope reads: the output (after the master) or one engine's voices
   * before its inserts — the Scope view's pick. Never stored; anything that is
   * not an engine id is the output.
   */
  'sc:scopeSource': (source: ScopeSource) => Promise<void>
  /** The scope's frames carry the two sides (half the length each) or their mix. Never stored. */
  'sc:scopeStereo': (on: boolean) => Promise<void>
  /**
   * Change the clock's settings (#55): the internal tempo (20-300) and the
   * source. Rejects (changing nothing) unless the patch is valid.
   */
  'sc:setClock': (patch: ClockSettingsPatch) => Promise<ClockState>
  /**
   * The page's clock, for MIDI clock in (46.10): its `performance.timeOrigin`
   * and its `performance.now()` at sending. Sent a few times when the source
   * becomes `midi`, before any `sc:clockFollow`; main keeps the smallest offset.
   */
  'sc:clockHandshake': (page: ClockHandshake) => Promise<void>
  /**
   * The MIDI clock follower's state, on change (at most about 10 Hz, transport
   * at once): main follows it while the source is `midi`, after a handshake.
   */
  'sc:clockFollow': (update: ClockFollowUpdate) => Promise<void>
  /**
   * Change the active engine's arp settings (#56): on, mode, octaves,
   * division, gate, swing, latch, and the arp pattern (#135: `pattern`, the
   * whole row of up to sixteen cells; an empty one clears it, a patch without
   * one leaves it). Rejects (changing nothing) unless the patch is valid. The
   * change comes back as a `perform` event too.
   */
  'sc:setArp': (patch: ArpSettingsPatch) => Promise<ArpSettings>
  /**
   * The WS `perform` method's request (50.7): `get` an engine's block (default
   * the active one's) and the transpose, or `set` part of the block and the
   * transpose. Rejects (changing nothing) unless the whole request is valid.
   */
  'sc:perform': (params: PerformParams) => Promise<PerformState>
  /**
   * The WS `mix` method's request (#95): `get` the mix — every strip, every
   * insert slot, the returns, the master section — or `set` part of it.
   * Rejects (changing nothing) unless the whole request is valid.
   */
  'sc:mix': (params: MixParams) => Promise<MixState>
  /**
   * The WS `mod` method's request (#95): `get` the modulation — LFOs, follower,
   * macro knobs, assignments — or `set` part of it. Rejects (changing nothing)
   * unless the whole request is valid; a control bus running out part-way
   * through its assignments leaves the parts before it standing.
   */
  'sc:mod': (params: ModParams) => Promise<ModState>
  /**
   * The WS `seq` method's request (#136): none of its parts reads the sequencer's state
   * (and the position, on demand); steps, the chain, the transport, track mutes, record,
   * Keep, the metronome and the pattern sets change it. Rejects (changing nothing) unless
   * the whole request is valid. The change comes back as a `seq` event too.
   */
  'sc:seq': (params: SeqParams) => Promise<SeqState>
  /**
   * The WS `bench` method's request (#233): one Bench command (`benchCommandSchema`).
   * Answers with the patch after it, and what the command made or read.
   */
  'sc:bench': (command: BenchCommandInput) => Promise<BenchResult>
  /** A tap of tap tempo (46.3); the clock's state after it. */
  'sc:tapClock': () => Promise<ClockState>
  /** The audio outputs, for the Settings picker (#65): listed afresh on each call. */
  'sc:listAudioOutputs': () => Promise<AudioOutputList>
  /**
   * "Use <default> this time" (65.5): clear the device notice and boot on the
   * system default for this boot only — the pin stays saved. Rejects like `sc:boot`.
   */
  'sc:useDefaultOutputOnce': () => Promise<AppUiState>
  /** Take the device notice down without doing anything else (#65). */
  'sc:dismissDeviceNotice': () => Promise<void>
  /**
   * The control surface (#98): read its status, answer the plug-in question or
   * a pairing, manage the remembered iPads. The Mac window's alone: a surface
   * can never switch itself on or approve itself.
   */
  'sc:surface': (request: SurfaceRequest) => Promise<SurfaceStatus>
}

export type IpcChannel = keyof IpcCommands

/**
 * The invoke channels the preload lets the renderer reach — every one, and
 * only those: `satisfies` fails the typecheck if a command is added to
 * IpcCommands without being listed here, or listed without existing.
 */
const IPC_CHANNEL_ALLOWLIST = {
  'sc:boot': true,
  'sc:quit': true,
  'sc:eval': true,
  'sc:stopAll': true,
  'sc:setVolume': true,
  'sc:masterMono': true,
  'sc:revealRecording': true,
  'sc:exportPreset': true,
  'sc:revealExport': true,
  'sc:importPreset': true,
  'sc:saveScopePicture': true,
  'sc:revealPicture': true,
  'sc:record': true,
  'sc:getState': true,
  'sc:postLog': true,
  'sc:getSettings': true,
  'sc:setSettings': true,
  'sc:engine': true,
  'sc:getSnapshot': true,
  'sc:pickSample': true,
  'sc:scope': true,
  'sc:scopeSource': true,
  'sc:scopeStereo': true,
  'sc:setClock': true,
  'sc:clockHandshake': true,
  'sc:clockFollow': true,
  'sc:setArp': true,
  'sc:perform': true,
  'sc:mix': true,
  'sc:mod': true,
  'sc:seq': true,
  'sc:bench': true,
  'sc:tapClock': true,
  'sc:listAudioOutputs': true,
  'sc:useDefaultOutputOnce': true,
  'sc:dismissDeviceNotice': true,
  'sc:surface': true,
} as const satisfies Record<IpcChannel, true>

export const IPC_CHANNELS = Object.keys(IPC_CHANNEL_ALLOWLIST) as readonly IpcChannel[]

/** An own key of the allowlist — so `constructor`, `toString` or `__proto__` never pass. */
export function isIpcChannel(channel: unknown): channel is IpcChannel {
  return typeof channel === 'string' && Object.hasOwn(IPC_CHANNEL_ALLOWLIST, channel)
}

/** What the host emits — the control server broadcasts these too (an allowlist of kinds). */
export type IpcEvent =
  | { kind: 'post'; line: string }
  | { kind: 'status'; status: ServerStatus }
  | { kind: 'meter'; meter: MeterFrame }
  /**
   * One frame of the post-master signal for the display slot (≤ 30 Hz, only
   * while it watches). The window's alone: never broadcast to WS (MCP) clients.
   */
  | { kind: 'scope'; frame: ScopeFrame }
  | { kind: 'state'; state: AppUiState }
  /**
   * The storage notice changed since the snapshot: a save failed after launch
   * (#41), or a later one landed and the failure is cleared (null: saving works).
   */
  | { kind: 'storage'; storage: StorageNotice | null }
  /** The device notice changed since the snapshot (#65); null: it came down. The window's alone. */
  | { kind: 'deviceNotice'; deviceNotice: DeviceNotice | null }
  /** The control surface's status changed (#98): the whole status, the last one wins. The window's alone. */
  | { kind: 'surface'; surface: SurfaceStatus }
  /** The engine rack's state: active engine, every engine's params, wheels, pedal. */
  | { kind: 'engine'; state: RackState }
  /**
   * The clock (46.7): at each beat boundary and on any change. The window's
   * alone: never broadcast to WS (MCP) clients, which read it through status.
   */
  | { kind: 'clock'; clock: ClockState }
  /**
   * The grid MIDI clock out pulses on (#134), on the window's own `performance.now()`
   * base: sent once the page has handshaken, after each handshake and on any change of
   * tempo, source, transport or beat 0. The window's alone (`mac`; never to a
   * surface or the MCP): it carries main's clock phase, not a parameter.
   */
  | { kind: 'clockOut'; grid: ClockOutGrid }
  /** The full current voice set (self-healing: a missed event loses nothing). */
  | { kind: 'voices'; voices: readonly RackVoice[] }
  /**
   * The active engine's performance block and the global transpose (50.9),
   * sent when either changed: a set from anywhere, a preset load, Init, an engine switch.
   */
  | { kind: 'perform'; perform: PerformState }
  /** The mix (#95): strips, insert slots, returns, master section, sent when any of it changed. */
  | { kind: 'mix'; mix: MixState }
  /** The modulation (#95): LFOs, follower, macro knobs, assignments, sent when any of it changed. */
  | { kind: 'mod'; mod: ModState }
  /**
   * The sequencer (#136), sent once per request that changed it and when it changes by
   * itself (the transport ended, a queued pattern landed, the chain moved on): never per
   * step or beat, and without its position (read on demand with `sc:seq`). The payload is
   * `sequencer`, not `seq`: that is the event counter.
   */
  | { kind: 'seq'; sequencer: SeqSnapshot }
  /** The Bench's patch (#233), sent when it changed. */
  | { kind: 'bench'; patch: BenchPatch; name: string | null }
  /**
   * Params one command changed, sent at once (the `engine` event follows at
   * ≤ 30 Hz): the values the rack stored (clamped) and who changed them. The
   * window tells its own knob echoes (`ui`) from Claude's or a preset's.
   */
  | {
      kind: 'params'
      engine: EngineId
      params: Readonly<Record<string, number>>
      origin: ParamOrigin
    }

/**
 * An event as the window receives it: numbered in the order main sent it, so
 * the window can drop what its snapshot already holds (`seq` ≤ the snapshot's).
 */
export type SequencedEvent = IpcEvent & { readonly seq: number }

export interface UsynBridge {
  invoke<C extends IpcChannel>(
    channel: C,
    ...args: Parameters<IpcCommands[C]>
  ): ReturnType<IpcCommands[C]>
  onEvent(callback: (event: SequencedEvent) => void): () => void
  /** The path of a dropped or picked file (`webUtils.getPathForFile`; `File.path` is gone). */
  pathForFile(file: File): string
}
