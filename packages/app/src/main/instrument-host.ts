import {
  type AudioDeviceEvent,
  type AudioOutput,
  Bench,
  type BenchPatch,
  type BenchPatchFiles,
  type Clock,
  defaultOutputOf,
  EngineRack,
  type EngineResult,
  type EngineStore,
  type EvalResult,
  PerformanceClock,
  PostBuffer,
  type RackPort,
  type RackState,
  type RecordingResult,
  type RecordOptions,
  runBenchCommand,
  ScDeviceError,
  type ScopeSource,
  ScopeTap,
  ScSession,
  type ScSessionEvents,
  type Sequencer,
  type ServerStatus,
  type SessionState,
  TypedEmitter,
  wavetableInstaller,
} from '@usyn/sc-core'
import type {
  ArpSettings,
  ArpSettingsPatch,
  ClockFollowUpdate,
  ClockHandshake,
  ClockSettingsPatch,
  ClockState,
  EngineCommandInput,
  EngineId,
  MasterPatch,
  MasterSection,
  ParamGroup,
  SeqParams,
  SeqState,
} from '@usyn/sc-core/engines'
import { ENGINE_IDS, pedalMappingNotice, seqIsRead } from '@usyn/sc-core/engines'
import {
  type BenchCommand,
  type BenchResult,
  type ClockStatus,
  clockStatus,
  type MixParams,
  type MixState,
  type ModParams,
  type ModState,
  type PerformSet,
  type PerformState,
} from '@usyn/sc-core/protocol'
import type {
  AppUiState,
  AudioOutputList,
  CommandOrigin,
  DeviceNotice,
  IpcEvent,
  StorageNotice,
  UiSnapshot,
} from '../shared/ipc-contract.js'

/** Logged (stderr) whenever a session the host wired reaches ready. app-smoke mirrors it. */
export const SESSION_READY_LINE = '[usyn] SC session ready'

interface InstrumentHostEvents {
  event: (event: IpcEvent) => void
}

/** What the window and the post window say when a recording switches the mono check off (#188). */
export const MONO_OFF_NOTE = 'Mono check off: a recording started.'

/**
 * The slice of ScSession the host drives — the seam tests inject a fake
 * through. It is also the engine rack's port: notes and knobs go straight to
 * scsynth over the session's OSC fast path, and so do the buffer commands
 * (`bufferCommand`, settled by scsynth's `/done` or `/fail`) with which the
 * rack builds each new session's wavetables.
 */
export interface HostSession extends RackPort {
  readonly state: SessionState
  readonly scsynthPort: number
  on<K extends keyof ScSessionEvents & string>(event: K, listener: ScSessionEvents[K]): unknown
  lastStatus(): ServerStatus | null
  eval(code: string, timeoutMs?: number): Promise<EvalResult>
  stopAll(): Promise<void>
  setMasterVolume(db: number): void
  /** The mono check (#188); optional so a session double need not have one. */
  readonly masterMono?: boolean
  setMasterMono?(on: boolean): void
  setMasterSection(patch: MasterPatch): MasterSection
  record(opts: RecordOptions): Promise<RecordingResult>
  dispose(): Promise<void>
}

/** What one boot asks of its session. */
export interface SessionBootOptions {
  /**
   * The audio output to boot on (#65), or null for macOS's default output.
   * Always one or the other: never left out, so ScSession's own env fallback
   * never applies. A hermetic smoke's test device comes in through
   * `InstrumentHostOptions.testAudioDevice` instead (65.7).
   */
  readonly outputDevice: string | null
}

/** Boots a session, calling `attach` before the boot starts (see ScSession.create). */
export type CreateSession = (
  attach: (session: HostSession) => void,
  opts: SessionBootOptions,
) => Promise<HostSession>

/** The timers the device watch runs on (#65): a seam, so tests drive them by hand. */
export interface DeviceTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** Milliseconds on a monotonic clock. */
  now(): number
}

/**
 * While SC is booted, the outputs are listed this often (#65). The window's
 * `devicechange` is blind without a media permission, so main polls
 * (system_profiler answers in ~0.15 s).
 */
export const DEVICE_POLL_MS = 3_000
/** 65.4: a new default output must still hold this long later before SC follows it. */
export const DEFAULT_SETTLE_MS = 2_000
/** No more than one follow-reboot (a default change, a stall) in this long: no reboot loops. */
export const FOLLOW_REBOOT_GAP_MS = 10_000
/**
 * A default-mode stall gets one follow-reboot; another stall this soon after
 * it stops SC with a `disconnected` notice instead.
 */
export const STALL_RETRY_WINDOW_MS = 30_000
/** The `degraded` notice's text: SC plays, but scsynth's input side may be the mic. */
export const DEGRADED_DETAIL =
  'No safe input-side device found; macOS may open a microphone (a Bluetooth headset may drop to call quality).'

const realTimers: DeviceTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => performance.now(),
}

/** The device watch of one ready session (#65). */
interface DeviceWatch {
  readonly session: HostSession
  /** The device the session booted on; null: the system default, followed live. */
  readonly device: string | null
  /** Default mode: the default output's name when the watch began; undefined until a poll told it. */
  baseline: string | undefined
  timer: unknown
}

export interface InstrumentHostOptions {
  /**
   * Where sessions keep their pids/scratch files, and the audio dir that holds
   * recordings (see app-paths.ts). A hermetic instance needs its own: a shared
   * run dir would reap the other instance's SC pids.
   */
  readonly runDir?: string
  readonly audioDir?: string
  readonly createSession?: CreateSession
  /**
   * TEST RUNS ONLY (#65, 65.7): the output the default session factory boots
   * a default-mode boot (outputDevice null) on instead of macOS's default —
   * app-paths.ts `testAudioDevice`, a hermetic smoke's BlackHole 16ch. The
   * host's own view stays default mode (its watch, its notices). Default null.
   */
  readonly testAudioDevice?: string | null
  /**
   * Where engine state and user presets persist (sc-core EngineStore, opened
   * on the instance's support dir). The host's rack plays from it and writes
   * through to it, and `dispose()` flushes and disposes it — it is the host's
   * from here on. Default: an in-memory store (nothing persists).
   */
  readonly store?: EngineStore
  /**
   * The Bench's patch files (#234), opened by the caller: the Bench comes up
   * as its working patch stood, and `dispose()` flushes them. Without them the
   * patch is in memory and `save` / `open` are refused.
   */
  readonly benchFiles?: BenchPatchFiles
  /**
   * Why `store` can't save this session, as opening it found (engine-store-open.ts);
   * the window shows it (#41). Default null: every change is saved.
   */
  readonly storage?: StorageNotice | null
  /**
   * The clock the host owns for life (#55): it is the host's from here on, and
   * `dispose()` stops it. Default: on main's time base, at the store's tempo
   * and source (internal, 120 BPM without one). Either way, the rack writes
   * every tempo or source change through to the store (#57).
   */
  readonly clock?: PerformanceClock
  /**
   * The pinned audio output (#65, `settings.audioOutput`), read at each boot;
   * null = the system default. Default: always null.
   */
  readonly audioOutput?: () => string | null
  /**
   * The groups an engine's rolls leave alone (#142, `settings.rollLocks`), read
   * at each roll that names none. Absent: such a roll takes the rack's defaults.
   */
  readonly rollLocks?: (engine: EngineId) => readonly ParamGroup[]
  /**
   * How the host sees the machine's outputs (#65): `list` for the picker, the
   * fallback a missing pin offers, and the 3 s watch while SC is booted —
   * which runs on `timers` (default: real ones). Without `list` nothing is
   * listed and nothing is watched (tests, hermetic hosts): main passes sc-core's
   * `listAudioOutputs`.
   */
  readonly audioDevices?: {
    readonly list: () => Promise<readonly AudioOutput[]>
    readonly timers?: DeviceTimers
  }
}

/** One boot in flight. Quit and dispose abort it — they never wait for it to finish. */
interface BootAttempt {
  aborted: boolean
  /** Settles the attempt at once, whatever its session's boot is still doing. */
  readonly abort: () => void
  readonly abortedSignal: Promise<null>
  /** The session still booting: wired (its posts flow) but not yet ready to drive. */
  pending: HostSession | null
  done: Promise<void>
  /** The output this boot asked for; null: the system default. */
  readonly device: string | null
}

/**
 * The single owner of the ScSession and the app's instrument state. The
 * renderer (via IPC) and the MCP (via the WS control server) both call these
 * methods and subscribe to the same events — "shared live instrument" is a
 * consequence of this class existing, not a feature bolted on elsewhere.
 *
 * Engine commands go to the `EngineRack` the host owns for its whole life —
 * engine choice and knobs outlive sessions, and each session the host installs
 * is attached to it. The rack's own events are what the host mirrors (`engine`,
 * `voices`), so a change looks the same to every subscriber whichever path —
 * UI, MCP, MIDI — made it.
 *
 * The post log lives here, not in the session: it is wired before the boot
 * starts and outlives a failed boot, so SuperCollider's boot output — and why
 * a boot died — always reaches the post window.
 */
/** The most often a bank change nobody requested (live record, Keep) is told to the window: one `seq` event a window, trailing (#136). */
const SEQ_EVENT_WINDOW_MS = 200

export class InstrumentHost extends TypedEmitter<InstrumentHostEvents> {
  #createSession: CreateSession
  #session: HostSession | null = null
  #attempt: BootAttempt | null = null
  #postBuffer = new PostBuffer()
  #masterVolumeDb = 0
  /** Why the mono check last went off by itself; null once it is switched again or a new session starts (#188). */
  #masterMonoNote: string | null = null
  #lastEval: string | null = null
  #disposed = false
  readonly #rack: EngineRack
  /** The Bench (#233): one a host, attached with the rack; its patch is in memory. */
  readonly #bench = new Bench()
  readonly #benchFiles: BenchPatchFiles | null
  /** The live display's tap (#38): runs on the rack's generations, polls only while watched. */
  readonly #scope = new ScopeTap()
  #lastRecording: string | null = null
  readonly #store: EngineStore | null
  /** What opening the store found (engine-store-open.ts): fixed for the session. */
  readonly #openNotice: StorageNotice | null
  /** A save that failed since launch, until a later one lands. */
  #saveFailure: StorageNotice | null = null
  /** The active engine the last `state` event reported. */
  #reportedEngine: EngineId
  /** The tempo source the arp will step on (#55): outlives sessions, like the rack. */
  readonly #clock: PerformanceClock
  /** The grid last sent as a `clockOut` event (#134), to skip a repeat. */
  #lastClockOut: string | null = null
  /** What the last `perform`, `mix` and `mod` events reported (JSON): each is sent on a change only. */
  readonly #reported = { perform: '', mix: '', mod: '', seq: '' }
  /**
   * The mix and the modulation as last compared (#95): the rack replaces a
   * part on change, so the same parts mean the same mix, with nothing serialized.
   */
  #lastMix: MixState | null = null
  #lastMod: ModState | null = null
  /** A mix or mod request is running: its parts land one by one, and one event follows the whole. */
  #inMixRequest = false
  /** `seq` requests running: the rack's own announcements during them wait for the one event after the last (#136). */
  #seqRequests = 0
  /** A request or a bank change happened while one ran: the last to finish sends the event. */
  #seqDirty = false
  /** The trailing timer of a bank change nobody requested: at most one `seq` event per `SEQ_EVENT_WINDOW_MS`. */
  #seqTimer: ReturnType<typeof setTimeout> | null = null
  readonly #audioOutput: () => string | null
  readonly #rollLocks: ((engine: EngineId) => readonly ParamGroup[]) | undefined
  readonly #listOutputs: (() => Promise<readonly AudioOutput[]>) | null
  readonly #timers: DeviceTimers
  /** What the window shows about the audio output (#65); null: nothing wrong. */
  #deviceNotice: DeviceNotice | null = null
  /** The output the ready session booted on; null: the system default. */
  #sessionDevice: string | null = null
  #watch: DeviceWatch | null = null
  /** When the last follow-reboot (a default change or a stall) started. */
  #lastFollowAt = Number.NEGATIVE_INFINITY
  /** When a default-mode stall last got its one follow-reboot. */
  #stallRebootAt = Number.NEGATIVE_INFINITY
  /**
   * Bumped by every boot or stop the user (or dispose) asks for. A stall's
   * follow-reboot or stop captures it and, after each await, steps aside when
   * it moved: the user's Quit or Reboot wins, and no stale notice lands.
   */
  #epoch = 0

  constructor(opts: InstrumentHostOptions = {}) {
    super()
    const { runDir, audioDir } = opts
    this.#store = opts.store ?? null
    this.#benchFiles = opts.benchFiles ?? null
    this.#openNotice = opts.storage ?? null
    // The tempo and clock source are global and kept in state.json (#57, 50.5):
    // a clock the host makes starts there, and the rack writes changes back.
    this.#clock =
      opts.clock ?? new PerformanceClock(opts.store ? { settings: opts.store.clock() } : {})
    // One clock: the rack's arp steps on the host's, and schedules on its time base (#56).
    this.#rack = new EngineRack({
      ...(opts.store ? { store: opts.store } : {}),
      installers: [wavetableInstaller, this.#scope.installer],
      clock: this.#clock,
    })
    this.#reportedEngine = this.#rack.activeEngine
    // Mappings on CC66/CC67, pedals since #169: the store dropped them, the post log says so once.
    const dropped = opts.store?.droppedPedalMappings ?? 0
    if (dropped > 0) this.#post(pedalMappingNotice(dropped))
    this.#changed('perform', this.perform())
    this.#lastMix = this.#rack.mixState()
    this.#lastMod = this.#rack.modulation()
    this.#changed('mix', this.#lastMix)
    this.#changed('mod', this.#lastMod)
    this.#changed('seq', this.#rack.seqSnapshot())
    this.#audioOutput = opts.audioOutput ?? (() => null)
    this.#rollLocks = opts.rollLocks
    this.#listOutputs = opts.audioDevices?.list ?? null
    this.#timers = opts.audioDevices?.timers ?? realTimers
    this.#createSession =
      opts.createSession ??
      ((attach, { outputDevice }) =>
        ScSession.create(
          { runDir, audioDir, outputDevice: outputDevice ?? opts.testAudioDevice ?? null },
          attach,
        ))
    this.#rack.on('state', (state) => this.#onRackState(state))
    this.#rack.on('voices', (voices) => this.emit('event', { kind: 'voices', voices }))
    // A transport change nobody asked for (a chain's end, a queued pattern landing, a count-in's end): one event each (#136).
    this.#rack.on('seq', () => {
      if (this.#seqRequests === 0) this.#emitSeqIfChanged()
    })
    // A bank change from live record, Keep or step entry: the window's mirror hears it, throttled.
    this.#rack.on('seqBank', () => {
      if (this.#seqRequests > 0) this.#seqDirty = true
      else this.#scheduleSeqEvent()
    })
    // Before the listener: the restored patch is the state the window asks for, not a change.
    this.#benchFiles?.follow(this.#bench)
    this.#bench.on('change', (patch) => this.#emitBench(patch))
    this.#scope.on('frame', (frame) => this.emit('event', { kind: 'scope', frame }))
    // 46.7: one `clock` event at each beat boundary and on any change.
    const emitClock = (clock: ClockState) => this.emit('event', { kind: 'clock', clock })
    this.#clock.onBeat(emitClock)
    this.#clock.onChange(emitClock)
    // #134: the grid MIDI clock out pulses on, whenever it changed (not at each beat).
    this.#clock.onChange(() => this.#emitClockOutGrid(false))
  }

  /**
   * The internal clock's grid on the page's time base, for the window's MIDI clock
   * out (#134): sent once the page has handshaken, and on a change of it. `force`
   * sends it whatever was last sent (a page that handshakes may be a reloaded one).
   */
  #emitClockOutGrid(force: boolean): void {
    if (this.#disposed) return
    const grid = this.#clock.clockOutGridForPage()
    if (!grid) return
    const key = JSON.stringify(grid)
    if (!force && key === this.#lastClockOut) return
    this.#lastClockOut = key
    this.emit('event', { kind: 'clockOut', grid })
  }

  /** The clock, for the stages that step on it (the arp, #56). */
  get clock(): Clock {
    return this.#clock
  }

  /** Change the clock's settings (validated by the caller: clockSettingsPatchSchema). */
  setClock(patch: ClockSettingsPatch): ClockState {
    return this.#clock.set(patch)
  }

  /** A tap of tap tempo (46.3): the internal tempo is set once a run of taps gives one. */
  tapClock(): ClockState {
    return this.#clock.tap()
  }

  /** The clock as the MCP reads it (50.7): tempo, source, lock and transport. */
  clockStatus(): ClockStatus {
    return clockStatus(this.#clock.state())
  }

  /**
   * Change the active engine's arp settings (#56; validated again by the
   * rack's schema). Kept in the preset's performance block (#57), and sent
   * as a `perform` event (#58).
   */
  setArp(patch: ArpSettingsPatch): ArpSettings {
    const arp = this.#rack.setArpSettings(patch)
    this.#emitPerformIfChanged()
    return arp
  }

  /** `engine`'s (default: the active one's) performance block and the global transpose (50.7). */
  perform(engine?: EngineId): PerformState {
    return this.#rack.perform({ action: 'get', ...(engine ? { engine } : {}) })
  }

  /**
   * Patch `engine`'s (default: the active one's) performance block and set
   * the global transpose (50.7: the MCP's `synth_perform`, the window's
   * `sc:perform`). Untrusted: the rack checks it whole first, so one bad
   * field changes nothing. The window hears of it as a `perform` event when
   * the active engine's state changed. Returns `engine`'s state after.
   */
  setPerform(set: Omit<PerformSet, 'action'>): PerformState {
    const after = this.#rack.perform({ ...set, action: 'set' })
    this.#emitPerformIfChanged()
    return after
  }

  /** The sequencer (#127): the transport and the pattern, the rack's. Main's side only; the window, the MCP and a surface reach it through `seq` (#136). */
  get sequencer(): Sequencer {
    return this.#rack.sequencer
  }

  /** Clear the arp's set, latched keys too, and stop it: the renderer that controls it is gone (47.6). */
  stopArp(): void {
    this.#rack.stopArp()
  }

  /**
   * The mix request (#95: the MCP's `synth_mix`, the window's `sc:mix`),
   * checked by the caller and again whole by the rack, so one bad field
   * changes nothing. The window and the MCP hear of a change as a `mix`
   * event. Answers with the mix after.
   */
  mix(request: MixParams): MixState {
    return this.#mixRequest(() => this.#rack.mix(request))
  }

  /**
   * The modulation request (#95: the MCP's `synth_mod`, the window's
   * `sc:mod`), checked by the caller and again whole by the rack. A change
   * goes out as a `mod` event. Answers with the modulation after.
   */
  mod(request: ModParams): ModState {
    return this.#mixRequest(() => this.#rack.modulate(request))
  }

  /**
   * The sequencer request (#136: the MCP's `synth_seq`, the window's `sc:seq`),
   * checked by the caller and again whole by the rack, so one bad part changes
   * nothing. A change goes out as one `seq` event for the whole request, a pure
   * read as none. Answers with the sequencer's state, its position included.
   */
  async seq(request: SeqParams, _origin?: 'surface'): Promise<SeqState> {
    this.#seqRequests++
    try {
      // The sets' file is read afresh only for a request that names a set part (the rack
      // reads it for those whatever this says): an empty read, the window's 4-a-second
      // position poll and a steps-only edit never need it. A surface's never does either.
      return await this.#rack.seq(request, { reload: false })
    } finally {
      this.#seqRequests--
      // A pure read never sends an event, whatever moved since the last one.
      if (!seqIsRead(request)) this.#seqDirty = true
      if (this.#seqRequests === 0 && this.#seqDirty) {
        this.#seqDirty = false
        this.#emitSeqIfChanged()
      }
    }
  }

  /** Tell the window of a bank change nobody asked for: once the window has passed, with whatever the bank is by then. */
  #scheduleSeqEvent(): void {
    if (this.#disposed || this.#seqTimer) return
    this.#seqTimer = setTimeout(() => {
      this.#seqTimer = null
      if (this.#seqRequests > 0) this.#seqDirty = true
      else this.#emitSeqIfChanged()
    }, SEQ_EVENT_WINDOW_MS)
  }

  /** A `seq` event when the sequencer's state (never its position) changed since the last one. */
  #emitSeqIfChanged(): void {
    if (this.#disposed) return
    const sequencer = this.#rack.seqSnapshot()
    if (this.#changed('seq', sequencer)) this.emit('event', { kind: 'seq', sequencer })
  }

  /**
   * One Bench command (#233: the MCP's `bench_*` tools, the window's
   * `sc:bench`), its shape checked by the caller, its ids and ranges by the
   * Bench. Works with SC off: the patch is built and sounds once SC is up.
   * A change goes out as a `bench` event. Answers with the patch after.
   */
  async bench(command: BenchCommand): Promise<BenchResult> {
    const result = await runBenchCommand(this.#bench, command, this.#benchFiles ?? undefined)
    // A save or a delete changes the name and the list, not the patch: no `change` came.
    if (command.op === 'save' || command.op === 'deletePatch') this.#emitBench(result.patch)
    return result
  }

  #emitBench(patch: BenchPatch): void {
    if (this.#disposed) return
    this.emit('event', { kind: 'bench', patch, name: this.#benchFiles?.name ?? null })
  }

  /**
   * Run a request over the rack's holders and report once after it: the
   * rack's state events during it (one per part) send no mix or mod event.
   * A set that moves both (an insert's new type drops the assignments onto
   * params it lacks) reports both.
   */
  #mixRequest<T>(run: () => T): T {
    this.#inMixRequest = true
    try {
      return run()
    } finally {
      this.#inMixRequest = false
      this.#emitMixIfChanged()
      this.#emitModIfChanged()
    }
  }

  /** The window's page clock, for MIDI clock in (validated by the caller: clockHandshakeSchema). */
  clockHandshake(page: ClockHandshake): void {
    this.#clock.handshake(page)
    this.#emitClockOutGrid(true)
  }

  /** The window's MIDI clock follower state (validated by the caller: clockFollowSchema). */
  clockFollow(update: ClockFollowUpdate): void {
    this.#clock.follow(update)
  }

  /** The page that followed MIDI clock is gone (crashed or navigated): the clock is lost. */
  clockPageGone(): void {
    this.#clock.externalGone()
  }

  getState(): AppUiState {
    const state = this.#session?.state ?? (this.#attempt ? 'booting' : 'off')
    return {
      sessionState: state,
      booted: state === 'ready',
      masterVolumeDb: this.#masterVolumeDb,
      masterMono: this.#session?.masterMono ?? false,
      // The note is the running session's: none without one.
      masterMonoNote: this.#session ? this.#masterMonoNote : null,
      lastEval: this.#lastEval,
      activeEngine: this.#rack.activeEngine,
      perform: this.perform(),
      clock: this.clockStatus(),
      mix: this.#rack.mixState(),
      mod: this.#rack.modulation(),
    }
  }

  /**
   * The engine store failed a save after launch (#41): the window shows
   * `notice` until a save lands (storageSaved) — unless it already shows why
   * nothing is saved (`memory`, `readOnly`). The first failure's notice stays
   * up through the retries.
   */
  storageFailed(notice: StorageNotice): void {
    if (this.#disposed || this.#saveFailure) return
    const before = this.#storageNotice()
    this.#saveFailure = notice
    this.#emitStorageIfChanged(before)
  }

  /** A save landed with none left failing (#41 review): a failure's notice comes down. */
  storageSaved(): void {
    if (this.#disposed || !this.#saveFailure) return
    const before = this.#storageNotice()
    this.#saveFailure = null
    this.#emitStorageIfChanged(before)
  }

  /**
   * The notice the window shows: why nothing (or not everything) is saved
   * outranks a failed save, which outranks a file set aside at launch.
   */
  #storageNotice(): StorageNotice | null {
    const open = this.#openNotice
    if (open && open.kind !== 'setAside') return open
    return this.#saveFailure ?? open
  }

  #emitStorageIfChanged(before: StorageNotice | null): void {
    const storage = this.#storageNotice()
    if (storage !== before) this.emit('event', { kind: 'storage', storage })
  }

  serverStatus() {
    return this.#session?.lastStatus() ?? null
  }

  get scsynthPort(): number | null {
    return this.#session?.scsynthPort ?? null
  }

  /**
   * Boot SC on the pinned output (or the system default). A pin that can't be
   * used rejects with ScDeviceError, boots nothing and raises a device notice
   * (65.5) — auto-boot comes through here, so it waits on the prompt too. A
   * new boot clears the device notice first: it is the notices' Reboot.
   */
  async boot(): Promise<AppUiState> {
    this.#epoch++
    return this.#bootOn(this.#audioOutput())
  }

  /** 65.5's "Use <default> this time": the system default for this boot only; the pin stays saved. */
  async useDefaultOutputOnce(): Promise<AppUiState> {
    this.#epoch++
    this.#setDeviceNotice(null)
    return this.#bootOn(null)
  }

  async #bootOn(device: string | null): Promise<AppUiState> {
    const state = this.#session?.state
    if (this.#session && state !== 'disposed' && state !== 'crashed') return this.getState()
    let attempt = this.#attempt
    if (!attempt) {
      this.#setDeviceNotice(null)
      attempt = this.#startBoot(device)
    }
    await attempt.done
    return this.getState()
  }

  /** Stop SC — a boot in flight is aborted, not waited for. */
  async quit(): Promise<AppUiState> {
    this.#epoch++
    await this.#stop()
    this.#emitState()
    return this.getState()
  }

  /** Quit, then boot again (on the pin, read now). The rack carries the engine state over. */
  async reboot(): Promise<AppUiState> {
    await this.quit()
    return this.boot()
  }

  /**
   * The pinned output changed (the Settings picker, saved already): SC booted
   * or booting moves onto it at once. One stopped by a device notice
   * (missing at boot, disconnected, failed to start) boots on it — picking
   * another device answers the notice. Otherwise SC stays off.
   */
  async audioOutputChanged(): Promise<void> {
    if (this.#disposed) return
    const state = this.#session?.state
    const live = (this.#session && state !== 'disposed' && state !== 'crashed') || this.#attempt
    const stopped = this.#deviceNotice !== null && this.#deviceNotice.kind !== 'degraded'
    if (!live && !stopped) return
    await this.reboot()
  }

  /** The machine's outputs, and the default's name, for the picker (#65). */
  async audioOutputs(): Promise<AudioOutputList> {
    if (!this.#listOutputs) return { outputs: [], defaultName: null }
    const outputs = await this.#listOutputs()
    return { outputs, defaultName: defaultOutputOf(outputs) }
  }

  /** Take the device notice down (#65). */
  dismissDeviceNotice(): void {
    this.#setDeviceNotice(null)
  }

  async eval(code: string, timeoutMs?: number): Promise<EvalResult> {
    const session = await this.#ready()
    this.#lastEval = code
    let result: EvalResult
    try {
      result = await session.eval(code, timeoutMs)
    } catch (err) {
      this.#postEvalFailure(err instanceof Error ? err.message : String(err))
      throw err
    }
    // A runtime error is caught in the bootstrap and travels over OSC alone, so
    // sclang posts no ERROR line for it: the post window (and the Code button's
    // badge) hear of it here — whoever ran the eval, the window or the MCP (#33).
    // A syntax error is the exception: sclang posts its own ERROR lines for one.
    if (!result.ok && !result.syntaxError) {
      this.#postEvalFailure(result.error ?? 'no reason given')
    }
    this.#emitState()
    return result
  }

  #postEvalFailure(reason: string): void {
    this.#post(`[usyn] eval failed: ${reason.split('\n')[0]}`)
  }

  async stopAll(): Promise<void> {
    // A panic button must never BOOT the stack as a side effect.
    const session = this.#session
    if (session?.state !== 'ready') return
    // The arp and the sequencer first, sending nothing (CmdPeriod frees every
    // node): no step may be scheduled between the CmdPeriod's /clearSched and
    // its tree rebuild.
    this.#rack.stopArp({ release: false })
    this.#rack.stopSequencer({ release: false })
    this.#rack.stopMetronome()
    await session.stopAll()
  }

  /** The master section's EQ and compressor settings (#89): the rack's, in the mix (#94, #95). */
  get masterSection(): MasterSection {
    return this.#rack.masterSection()
  }

  /**
   * Change the master section (#89). The rack keeps it across boots and hands
   * every session it attaches to the whole section; the live session takes
   * the change at once. A bad patch throws and changes nothing. The window
   * and the MCP hear of it as a `mix` event (#95).
   */
  setMasterSection(patch: MasterPatch): MasterSection {
    return this.#mixRequest(() => this.#rack.setMasterSection(patch))
  }

  /**
   * The mono check (#188): hear the mix in mono. A listening aid of the
   * running SC, never stored: a new boot starts with it off, and a recording
   * or capture starting switches it off (the note says so until it is
   * switched again). Throws with SC off.
   */
  setMasterMono(on: boolean): void {
    const session = this.#session
    if (session?.state !== 'ready' || !session.setMasterMono) {
      throw new Error('the mono check needs SuperCollider running')
    }
    this.#masterMonoNote = null
    session.setMasterMono(on)
    this.#emitState()
  }

  setVolume(db: number): void {
    this.#masterVolumeDb = Math.max(-90, Math.min(6, db))
    this.#session?.setMasterVolume(this.#masterVolumeDb)
    // A session still booting takes it too (it applies it once its master node
    // exists) — the header must never show one level while SC plays another.
    this.#attempt?.pending?.setMasterVolume(this.#masterVolumeDb)
    this.#emitState()
  }

  /**
   * Whether the window's display slot is watching (shown, in a visible window):
   * the scope tap runs and its frames go out as `scope` events only then — and
   * only while SC is ready. A watch set while SC is off starts with the next boot.
   */
  watchScope(on: boolean): void {
    if (this.#disposed) return
    this.#scope.watch(on)
  }

  /**
   * What the scope reads (the Scope view's pick): the output, or one engine's
   * voices before its inserts. The window's own, never stored: a new page
   * starts on the output.
   */
  setScopeSource(source: ScopeSource): void {
    if (this.#disposed) return
    this.#scope.setSource(source)
  }

  /** The scope keeps the two sides apart (the Scope view's stereo picture) or mixes them. */
  setScopeStereo(on: boolean): void {
    if (this.#disposed) return
    this.#scope.setStereo(on)
  }

  async record(seconds: number, name?: string): Promise<RecordingResult> {
    const session = await this.#ready()
    const take = await session.record({ seconds, name })
    this.#lastRecording = take.path
    return take
  }

  /**
   * The file of the take recorded last in this run, for "Show in Finder" (#210):
   * main names it, so no path ever comes from a page. Null before the first take.
   */
  get lastRecording(): string | null {
    return this.#lastRecording
  }

  postLog(lines: number): string[] {
    return this.#postBuffer.tail(lines)
  }

  /**
   * Everything a window mirrors, read at one instant — nothing can change
   * between its parts, so it matches exactly the events emitted before it
   * (the IPC layer pairs it with their seq). No status while SC isn't ready.
   */
  snapshot(postLines: number): Omit<UiSnapshot, 'seq'> {
    const { voices, ...engine } = this.#rack.snapshot()
    const state = this.getState()
    return {
      state,
      engine,
      voices,
      sequencer: this.#rack.seqSnapshot(),
      status: state.booted ? this.serverStatus() : null,
      postLog: this.postLog(postLines),
      storage: this.#storageNotice(),
      clock: this.#clock.state(),
      deviceNotice: this.#deviceNotice,
    }
  }

  /**
   * Run one engine command (untrusted: the rack validates it against the
   * shared zod union). Never boots SC — knobs and engine choice work while it
   * is off, and notes are dropped until a session is ready.
   *
   * `origin` is who sent it, as the caller's channel tells it. The params a
   * command changes go out at once as a `params` event carrying it (a preset
   * load's as `preset`), and a switch of engine as a `state` event — neither
   * waits for the rack's throttled `engine` event.
   */
  async engine(cmd: unknown, origin: CommandOrigin): Promise<EngineResult> {
    if (this.#disposed) throw new Error('the instrument is disposed')
    const result = await this.#rack.execute(this.#withRollLocks(cmd))
    if (this.#disposed) return result
    if (this.#rack.activeEngine !== this.#reportedEngine) this.#emitState()
    // The rack accepted it, so it is a valid command, and the fields read here
    // are as sent (strict objects; nothing on them is transformed).
    const change = paramChange(cmd as EngineCommandInput, result, origin)
    if (change) this.emit('event', change)
    return result
  }

  /**
   * A roll that names no locks rolls under the owner's (#142): the window's,
   * the iPad's and the MCP's alike, since only main reads `settings.json`. A
   * command that isn't such a roll goes through untouched, for the rack to judge.
   */
  #withRollLocks(cmd: unknown): unknown {
    if (!this.#rollLocks || typeof cmd !== 'object' || cmd === null) return cmd
    const roll = cmd as { op?: unknown; mode?: unknown; engine?: unknown; locked?: unknown }
    if (roll.op !== 'randomize' || roll.mode === 'back' || roll.locked !== undefined) return cmd
    const engine = roll.engine ?? this.#rack.activeEngine
    if (!(ENGINE_IDS as readonly unknown[]).includes(engine)) return cmd
    return { ...cmd, locked: [...this.#rollLocks(engine as EngineId)] }
  }

  /**
   * Quitting the app: stops SC at once — a boot in flight is aborted, never
   * waited for (a stalled boot would hold the quit, and the single-instance
   * lock, for up to its 90 s boot timeout).
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#epoch++
    if (this.#seqTimer) clearTimeout(this.#seqTimer)
    this.#seqTimer = null
    // Flush first: making the last knob move and preset save durable needs no
    // SC, so it must not wait behind (or be skipped by) SC's teardown.
    // The Bench's patch is written on its own: a failure there is logged and
    // never keeps the engine store from being flushed and disposed.
    this.#benchFiles?.unfollow()
    const benchFlushed = this.#benchFiles?.flush().catch((err: unknown) => {
      console.error(
        `[usyn] could not save the Bench's patch at quit: ${err instanceof Error ? err.message : err}`,
      )
    })
    const flushed = this.#store?.flush().then(
      () => null,
      (err: unknown) => ({ err }),
    )
    let failed: { readonly err: unknown } | null | undefined
    try {
      this.#clock.dispose()
      this.#scope.dispose()
      await this.#stop()
      this.#rack.dispose()
    } finally {
      await benchFlushed
      failed = await flushed
      // A flush that failed has already waited out the disk or a lock (up to
      // ~12 s): trying again at once only doubles the quit (#41 review), so
      // its error stands. Otherwise, after the rack (which never disposes its
      // store), this also writes anything the teardown itself changed.
      if (!failed) await this.#store?.dispose()
    }
    if (failed) throw failed.err
  }

  /** Dispose the session and the session still booting, and release the boot's waiters. */
  async #stop(): Promise<void> {
    this.#stopWatch()
    const attempt = this.#attempt
    this.#attempt = null
    const session = this.#session
    this.#session = null
    // While its scsynth still runs: held and pedal-sustained voices are released
    // there first, or they would ring until the session is gone (stuck notes).
    this.#rack.detach()
    this.#bench.detach()
    const disposals: Promise<void>[] = []
    if (attempt) {
      attempt.aborted = true
      attempt.abort()
      if (attempt.pending) disposals.push(attempt.pending.dispose())
    }
    if (session) disposals.push(session.dispose())
    await Promise.all(disposals)
  }

  #startBoot(device: string | null): BootAttempt {
    let abort!: () => void
    const abortedSignal = new Promise<null>((resolve) => {
      abort = () => resolve(null)
    })
    const attempt: BootAttempt = {
      aborted: false,
      abort,
      abortedSignal,
      pending: null,
      done: Promise.resolve(),
      device,
    }
    this.#attempt = attempt
    attempt.done = this.#boot(attempt).finally(() => {
      if (this.#attempt === attempt) this.#attempt = null
      this.#emitState()
    })
    // "booting" shows at once, before SC has printed a line.
    this.#emitState()
    return attempt
  }

  async #boot(attempt: BootAttempt): Promise<void> {
    const crashed = this.#session
    this.#session = null
    if (crashed) await crashed.dispose().catch(() => {})
    if (attempt.aborted) return
    const created = this.#createSession(
      (pending) => {
        attempt.pending = pending
        this.#wire(pending)
        // Attached only after a quit: nothing may keep it.
        if (attempt.aborted) pending.dispose().catch(() => {})
      },
      { outputDevice: attempt.device },
    )
    let session: HostSession | null
    try {
      session = await Promise.race([created, attempt.abortedSignal])
    } catch (err) {
      // The rest of a boot error repeats output the post log already holds.
      const reason = (err instanceof Error ? err.message : String(err)).split('\n')[0]
      this.#post(`[usyn] boot failed: ${reason}`)
      await this.#noticeBootFailure(err, attempt)
      throw err
    }
    if (session === null) {
      // Aborted by a quit, which disposed the pending session. A boot that
      // still completes must not leave SC running with no owner.
      created.then((late) => late.dispose()).catch(() => {})
      this.#post('[usyn] boot cancelled')
      return
    }
    attempt.pending = null
    if (attempt.aborted || this.#disposed) {
      // The quit landed between the boot finishing and this line.
      await session.dispose()
      return
    }
    this.#session = session
    // Belt and braces with setVolume's pending path: whatever the fader did
    // during the boot, the ready session ends at the level the header shows.
    session.setMasterVolume(this.#masterVolumeDb)
    this.#rack.attach(session)
    this.#bench.attach(session)
    this.#sessionDevice = attempt.device
    this.#startWatch(session, attempt.device)
  }

  /** A boot that failed on its audio device raises the notice for it (#65). */
  async #noticeBootFailure(err: unknown, attempt: BootAttempt): Promise<void> {
    if (!(err instanceof ScDeviceError) || this.#disposed) return
    const { device } = attempt
    if (device !== null && (err.reason === 'missing' || err.reason === 'notSelectable')) {
      const fallback = await this.#listSafely().then((outputs) =>
        outputs ? defaultOutputOf(outputs) : null,
      )
      // A quit or another boot since: this attempt's notice is stale.
      if (this.#disposed || this.#attempt !== attempt) return
      this.#setDeviceNotice({ kind: 'missingAtBoot', device, reason: err.reason, fallback })
      return
    }
    this.#setDeviceNotice({ kind: 'startFailed', device })
  }

  #setDeviceNotice(notice: DeviceNotice | null): void {
    if (this.#disposed && notice !== null) return
    if (JSON.stringify(notice) === JSON.stringify(this.#deviceNotice)) return
    this.#deviceNotice = notice
    this.emit('event', { kind: 'deviceNotice', deviceNotice: notice })
  }

  /** The outputs, or null when they can't be listed (no lister, a failed or timed-out run). */
  async #listSafely(): Promise<readonly AudioOutput[] | null> {
    if (!this.#listOutputs) return null
    try {
      return await this.#listOutputs()
    } catch {
      return null
    }
  }

  #onAudioDevice(session: HostSession, event: AudioDeviceEvent): void {
    if (this.#disposed) return
    if (event.kind === 'degraded') {
      // Sent as the session gets ready, before the boot hands it over.
      if (session === this.#session || session === this.#attempt?.pending) {
        this.#post(`[usyn] degraded audio (${event.reason}): ${DEGRADED_DETAIL}`)
        this.#setDeviceNotice({ kind: 'degraded', detail: DEGRADED_DETAIL })
      }
      return
    }
    if (session !== this.#session) return
    if (event.kind === 'rateChanged') {
      // Informational: scsynth plays on, at another rate (a Bluetooth headset
      // dropping to call mode, a device switched underneath it). No notice.
      this.#post(
        `[usyn] the audio device's sample rate changed: ${event.nominal} Hz → ${event.actual} Hz`,
      )
      return
    }
    void this.#onStall()
  }

  /**
   * The device stopped running. Pinned (65.2): stop, and say so — no switch.
   * System default: one follow-reboot onto whatever macOS routes to now; a
   * second stall soon after, or a reboot that fails, stops SC with the notice.
   */
  async #onStall(): Promise<void> {
    const device = this.#sessionDevice
    this.#stopWatch()
    if (device !== null) return this.#lose(device)
    const now = this.#timers.now()
    if (now - this.#stallRebootAt < STALL_RETRY_WINDOW_MS) {
      this.#post(
        `[usyn] the system default audio output stalled again within ${STALL_RETRY_WINDOW_MS / 1000} s of its follow-reboot; not rebooting SC again`,
      )
      return this.#lose(null)
    }
    const blocked = this.#followBlock()
    if (blocked !== null) {
      this.#post(
        `[usyn] the system default audio output stalled; not rebooting SC onto it: ${blocked}`,
      )
      return this.#lose(null)
    }
    this.#stallRebootAt = now
    this.#post('[usyn] the system default audio output stalled; rebooting SC onto it')
    await this.#followDefault()
  }

  /** The output went away: stop SC (no auto-switch, 65.2) and raise `disconnected`. */
  async #lose(device: string | null): Promise<void> {
    const name = device === null ? 'the system default output' : JSON.stringify(device)
    this.#post(`[usyn] audio output ${name} disconnected; SuperCollider stopped`)
    const epoch = this.#epoch
    await this.#stop().catch(() => {})
    this.#emitState()
    // A Quit or Reboot during the teardown: the notice would be stale.
    if (epoch !== this.#epoch) return
    this.#setDeviceNotice({ kind: 'disconnected', device })
  }

  /**
   * Follow-reboot onto the system default (a stall, a default change). One
   * that fails stops SC: under the failed boot's own device notice when it
   * raised one (startFailed, missingAtBoot), else with `disconnected`. A user
   * Quit or boot since: theirs stands, with no notice for it.
   */
  async #followDefault(): Promise<void> {
    const epoch = this.#epoch
    const ready = await this.#followReboot(null)
    if (ready || epoch !== this.#epoch) return
    const kind = this.#deviceNotice?.kind
    if (kind !== 'startFailed' && kind !== 'missingAtBoot') return this.#lose(null)
    this.#post('[usyn] the follow-reboot failed on the audio device; SuperCollider stopped')
    await this.#stop().catch(() => {})
    this.#emitState()
  }

  /**
   * Why a follow-reboot may not start now, or null if it may: none in the
   * last FOLLOW_REBOOT_GAP_MS, and no boot in flight.
   */
  #followBlock(): string | null {
    if (this.#disposed) return 'the app is quitting'
    if (this.#attempt !== null) return 'a boot is in flight'
    if (this.#timers.now() - this.#lastFollowAt < FOLLOW_REBOOT_GAP_MS) {
      return `the last follow-reboot was under ${FOLLOW_REBOOT_GAP_MS / 1000} s ago`
    }
    return null
  }

  /**
   * Quit and boot again on `device` (the session's own mode). False if the
   * boot failed, or a user Quit or boot came in (that one stands: no boot here).
   */
  async #followReboot(device: string | null): Promise<boolean> {
    this.#lastFollowAt = this.#timers.now()
    const epoch = this.#epoch
    try {
      await this.#stop()
      this.#emitState()
      if (epoch !== this.#epoch) return false
      await this.#bootOn(device)
      return this.#session?.state === 'ready'
    } catch {
      return false
    }
  }

  #startWatch(session: HostSession, device: string | null): void {
    this.#stopWatch()
    if (!this.#listOutputs) return
    const watch: DeviceWatch = { session, device, baseline: undefined, timer: null }
    this.#watch = watch
    // At once: the default's name now is the baseline a change is measured against.
    this.#schedule(watch, 0, () => this.#poll(watch))
  }

  #stopWatch(): void {
    const watch = this.#watch
    this.#watch = null
    if (watch?.timer != null) this.#timers.clearTimeout(watch.timer)
  }

  #schedule(watch: DeviceWatch, ms: number, run: () => Promise<void>): void {
    watch.timer = this.#timers.setTimeout(() => {
      watch.timer = null
      void run()
    }, ms)
  }

  /** One poll: a pinned device gone stops SC; a new default waits DEFAULT_SETTLE_MS to be sure. */
  async #poll(watch: DeviceWatch): Promise<void> {
    const outputs = await this.#listSafely()
    if (this.#watch !== watch) return
    if (watch.session.state !== 'ready') {
      this.#stopWatch()
      return
    }
    // A failed or empty listing tells nothing: never a vanish, never a change.
    if (outputs && outputs.length > 0) {
      if (watch.device !== null) {
        if (!matchOutput(watch.device, outputs)) {
          this.#stopWatch()
          await this.#lose(watch.device)
          return
        }
      } else {
        const name = defaultOutputOf(outputs)
        if (watch.baseline === undefined) {
          if (name !== null) watch.baseline = name
        } else if (name !== null && name !== watch.baseline) {
          this.#schedule(watch, DEFAULT_SETTLE_MS, () => this.#settle(watch))
          return
        }
      }
    }
    this.#schedule(watch, DEVICE_POLL_MS, () => this.#poll(watch))
  }

  /**
   * 65.4: the default changed 2 s ago; follow it if it still differs (and the
   * loop guard allows). A follow-reboot that fails: `disconnected`.
   */
  async #settle(watch: DeviceWatch): Promise<void> {
    const outputs = await this.#listSafely()
    if (this.#watch !== watch) return
    const name = outputs && outputs.length > 0 ? defaultOutputOf(outputs) : null
    const old = watch.baseline
    if (name !== null && old !== undefined && name !== old) {
      const change = `${JSON.stringify(old)} → ${JSON.stringify(name)}`
      const blocked = this.#followBlock()
      if (blocked === null) {
        this.#stopWatch()
        this.#post(
          `[usyn] the system default output changed: ${change}; rebooting SuperCollider onto it`,
        )
        await this.#followDefault()
        return
      }
      this.#post(
        `[usyn] the system default output changed: ${change}; not following it yet: ${blocked}`,
      )
    }
    this.#schedule(watch, DEVICE_POLL_MS, () => this.#poll(watch))
  }

  async #ready(): Promise<HostSession> {
    await this.boot()
    const session = this.#session
    if (session?.state !== 'ready') {
      throw new Error(`SuperCollider session is ${session?.state ?? 'off'}`)
    }
    return session
  }

  #post(line: string): void {
    this.#postBuffer.push(line)
    this.emit('event', { kind: 'post', line })
  }

  #wire(session: HostSession): void {
    // The level the header shows, set before or between boots: a new session
    // starts at 0 dB, and applies this once its master node exists.
    session.setMasterVolume(this.#masterVolumeDb)
    session.on('post', (line) => this.#post(line))
    // A new session starts with the mono check off, and with no note about the last one's.
    this.#masterMonoNote = null
    session.on('masterMono', (on, reason) => {
      // A recording is the mix, never the mono check of it: say why it went off,
      // on the button and in the post window.
      const byRecording = !on && reason === 'recording'
      this.#masterMonoNote = byRecording ? MONO_OFF_NOTE : null
      if (byRecording) this.#post(`[usyn] ${MONO_OFF_NOTE}`)
      this.#emitState()
    })
    session.on('status', (status) => this.emit('event', { kind: 'status', status }))
    session.on('meter', (meter) => this.emit('event', { kind: 'meter', meter }))
    session.on('audioDevice', (event) => this.#onAudioDevice(session, event))
    session.on('state', (state, detail) => {
      // Why SC went down, and each reboot it tries, is otherwise only in the event.
      if (state === 'crashed')
        console.error(`[usyn] SuperCollider crashed: ${detail ?? 'no detail'}`)
      // To main's log, from the session's own reply-driven ready — even one
      // the host then refuses (a quit landed): app-smoke's quit-mid-boot
      // proves the quit aborted the boot by this line's absence.
      if (state === 'ready') console.error(SESSION_READY_LINE)
      this.#emitState()
    })
  }

  #emitState(): void {
    // Whoever sends it, a state event reports the active engine (#21 note 4).
    this.#reportedEngine = this.#rack.activeEngine
    this.emit('event', { kind: 'state', state: this.getState() })
  }

  /** Mirror the rack; the app state's `activeEngine` changes only on a switch, not per knob. */
  #onRackState(state: RackState): void {
    this.emit('event', { kind: 'engine', state })
    if (state.activeEngine !== this.#reportedEngine) this.#emitState()
    // A preset load, Init or an engine switch can change the active block (50.6).
    this.#emitPerformIfChanged()
    // A preset load brings its effects block; a knob or MIDI learn moves a strip or an assignment's base (#95).
    if (!this.#inMixRequest) {
      this.#emitMixIfChanged()
      this.#emitModIfChanged()
    }
  }

  /** A `mix` event (#95) when the mix changed since the last one. */
  #emitMixIfChanged(): void {
    if (this.#disposed) return
    const mix = this.#rack.mixState()
    const last = this.#lastMix
    if (
      last &&
      mix.strips === last.strips &&
      mix.inserts === last.inserts &&
      mix.returns === last.returns &&
      mix.master === last.master &&
      mix.delta === last.delta
    ) {
      return
    }
    this.#lastMix = mix
    if (this.#changed('mix', mix)) this.emit('event', { kind: 'mix', mix })
  }

  /** A `mod` event (#95) when the modulation changed since the last one. */
  #emitModIfChanged(): void {
    if (this.#disposed) return
    const mod = this.#rack.modulation()
    if (mod === this.#lastMod) return
    this.#lastMod = mod
    if (this.#changed('mod', mod)) this.emit('event', { kind: 'mod', mod })
  }

  /** A `perform` event (50.9) when the active engine's block or the transpose changed since the last. */
  #emitPerformIfChanged(): void {
    if (this.#disposed) return
    const perform = this.perform()
    if (this.#changed('perform', perform)) this.emit('event', { kind: 'perform', perform })
  }

  /** Whether `value` differs from what the last `kind` event reported; remembers it either way. */
  #changed(kind: 'perform' | 'mix' | 'mod' | 'seq', value: unknown): boolean {
    const json = JSON.stringify(value)
    if (json === this.#reported[kind]) return false
    this.#reported[kind] = json
    return true
  }
}

/**
 * Whether the pinned `want` is among `outputs`, by its exact name. The names
 * are system_profiler's, which are full; only scsynth's legacy names inside
 * sclang are truncated, and the bootstrap's own prefix rule deals with those
 * (lang/bootstrap.ts `buildDeviceBlock`). A prefix here would keep a vanished
 * "Speakers Plus" present while "Speakers" is listed.
 */
function matchOutput(want: string, outputs: readonly AudioOutput[]): boolean {
  return outputs.some((output) => output.name === want)
}

type ParamsEvent = Extract<IpcEvent, { kind: 'params' }>

/** The params event a command that ran causes — what the rack stored — or null if it changed none. */
function paramChange(
  cmd: EngineCommandInput,
  result: EngineResult,
  origin: CommandOrigin,
): ParamsEvent | null {
  if (cmd.op === 'setParams') {
    // Read right after the command ran: an engine left unnamed was the active one.
    const engine = cmd.engine ?? result.state.activeEngine
    const stored = result.state.params[engine]
    // The rack refuses an id its engine lacks, so every one sent is stored.
    const params = Object.fromEntries(
      Object.keys(cmd.params).map((id) => [id, stored[id] as number]),
    )
    return { kind: 'params', engine, params, origin }
  }
  // A learned controller that moved an engine param (#93): the knob follows at once.
  if (cmd.op === 'cc' && result.moved) {
    return { kind: 'params', engine: result.moved.engine, params: result.moved.params, origin }
  }
  // A roll (#142): the knobs it moved follow at once, a step back's too. Like a preset load it is
  // no page's knob send, so it never settles one (a knob sent just after would flicker).
  if (cmd.op === 'randomize' && result.rolled && Object.keys(result.rolled.params).length > 0) {
    const { engine, params } = result.rolled
    return { kind: 'params', engine, params, origin: 'preset' }
  }
  // A preset load and Init replace the engine's whole param set.
  if (cmd.op === 'presets' && (cmd.action === 'load' || cmd.action === 'init') && result.presets) {
    const { engine } = result.presets
    return { kind: 'params', engine, params: result.state.params[engine], origin: 'preset' }
  }
  return null
}
