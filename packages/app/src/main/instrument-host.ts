import {
  type Clock,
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
  ScopeTap,
  ScSession,
  type ScSessionEvents,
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
} from '@usyn/sc-core/engines'
import {
  type ClockStatus,
  clockStatus,
  type PerformSet,
  type PerformState,
  performSetSchema,
} from '@usyn/sc-core/protocol'
import type {
  AppUiState,
  CommandOrigin,
  IpcEvent,
  StorageNotice,
  UiSnapshot,
} from '../shared/ipc-contract.js'

/** Logged (stderr) whenever a session the host wired reaches ready. app-smoke mirrors it. */
export const SESSION_READY_LINE = '[usyn] SC session ready'

interface InstrumentHostEvents {
  event: (event: IpcEvent) => void
}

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
  record(opts: RecordOptions): Promise<RecordingResult>
  dispose(): Promise<void>
}

/** Boots a session, calling `attach` before the boot starts (see ScSession.create). */
export type CreateSession = (attach: (session: HostSession) => void) => Promise<HostSession>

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
   * Where engine state and user presets persist (sc-core EngineStore, opened
   * on the instance's support dir). The host's rack plays from it and writes
   * through to it, and `dispose()` flushes and disposes it — it is the host's
   * from here on. Default: an in-memory store (nothing persists).
   */
  readonly store?: EngineStore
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
export class InstrumentHost extends TypedEmitter<InstrumentHostEvents> {
  #createSession: CreateSession
  #session: HostSession | null = null
  #attempt: BootAttempt | null = null
  #postBuffer = new PostBuffer()
  #masterVolumeDb = 0
  #lastEval: string | null = null
  #disposed = false
  readonly #rack: EngineRack
  /** The live display's tap (#38): runs on the rack's generations, polls only while watched. */
  readonly #scope = new ScopeTap()
  readonly #store: EngineStore | null
  /** What opening the store found (engine-store-open.ts): fixed for the session. */
  readonly #openNotice: StorageNotice | null
  /** A save that failed since launch, until a later one lands. */
  #saveFailure: StorageNotice | null = null
  /** The active engine the last `state` event reported. */
  #reportedEngine: EngineId
  /** The tempo source the arp will step on (#55): outlives sessions, like the rack. */
  readonly #clock: PerformanceClock
  /** The perform state the last `perform` event reported (JSON): one is sent only on a change. */
  #reportedPerform: string

  constructor(opts: InstrumentHostOptions = {}) {
    super()
    const { runDir, audioDir } = opts
    this.#store = opts.store ?? null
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
    this.#reportedPerform = JSON.stringify(this.perform())
    this.#createSession =
      opts.createSession ?? ((attach) => ScSession.create({ runDir, audioDir }, attach))
    this.#rack.on('state', (state) => this.#onRackState(state))
    this.#rack.on('voices', (voices) => this.emit('event', { kind: 'voices', voices }))
    this.#scope.on('frame', (frame) => this.emit('event', { kind: 'scope', frame }))
    // 46.7: one `clock` event at each beat boundary and on any change.
    const emitClock = (clock: ClockState) => this.emit('event', { kind: 'clock', clock })
    this.#clock.onBeat(emitClock)
    this.#clock.onChange(emitClock)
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
  perform(engine: EngineId = this.#rack.activeEngine): PerformState {
    return {
      engine,
      performance: this.#rack.performance(engine),
      transpose: this.#rack.transpose,
    }
  }

  /**
   * Patch `engine`'s (default: the active one's) performance block and set
   * the global transpose (50.7: the MCP's `synth_perform`, the window's
   * `sc:perform`). Untrusted: checked whole first, so one bad field changes
   * nothing. The window hears of it as a `perform` event when the active
   * engine's state changed. Returns `engine`'s state after.
   */
  setPerform(set: Omit<PerformSet, 'action'>): PerformState {
    const {
      engine = this.#rack.activeEngine,
      performance,
      transpose,
    } = performSetSchema.parse({ ...set, action: 'set' })
    // The transpose first: the rack's state event for the block then carries both, as one change.
    if (transpose !== undefined) this.#rack.setTranspose(transpose)
    if (performance) this.#rack.setPerformance(performance, engine)
    this.#emitPerformIfChanged()
    return this.perform(engine)
  }

  /** Clear the arp's set, latched keys too, and stop it: the renderer that controls it is gone (47.6). */
  stopArp(): void {
    this.#rack.stopArp()
  }

  /** The window's page clock, for MIDI clock in (validated by the caller: clockHandshakeSchema). */
  clockHandshake(page: ClockHandshake): void {
    this.#clock.handshake(page)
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
      lastEval: this.#lastEval,
      activeEngine: this.#rack.activeEngine,
      perform: this.perform(),
      clock: this.clockStatus(),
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

  async boot(): Promise<AppUiState> {
    const state = this.#session?.state
    if (this.#session && state !== 'disposed' && state !== 'crashed') return this.getState()
    const attempt = this.#attempt ?? this.#startBoot()
    await attempt.done
    return this.getState()
  }

  /** Stop SC — a boot in flight is aborted, not waited for. */
  async quit(): Promise<AppUiState> {
    await this.#stop()
    this.#emitState()
    return this.getState()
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
    // The arp first, sending nothing (CmdPeriod frees every node): no step may
    // be scheduled between the CmdPeriod's /clearSched and its tree rebuild.
    this.#rack.stopArp({ release: false })
    await session.stopAll()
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

  async record(seconds: number, name?: string): Promise<RecordingResult> {
    const session = await this.#ready()
    return session.record({ seconds, name })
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
      status: state.booted ? this.serverStatus() : null,
      postLog: this.postLog(postLines),
      storage: this.#storageNotice(),
      clock: this.#clock.state(),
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
    const result = await this.#rack.execute(cmd)
    if (this.#disposed) return result
    if (this.#rack.activeEngine !== this.#reportedEngine) this.#emitState()
    // The rack accepted it, so it is a valid command, and the fields read here
    // are as sent (strict objects; nothing on them is transformed).
    const change = paramChange(cmd as EngineCommandInput, result, origin)
    if (change) this.emit('event', change)
    return result
  }

  /**
   * Quitting the app: stops SC at once — a boot in flight is aborted, never
   * waited for (a stalled boot would hold the quit, and the single-instance
   * lock, for up to its 90 s boot timeout).
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    // Flush first: making the last knob move and preset save durable needs no
    // SC, so it must not wait behind (or be skipped by) SC's teardown.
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
    const attempt = this.#attempt
    this.#attempt = null
    const session = this.#session
    this.#session = null
    // While its scsynth still runs: held and pedal-sustained voices are released
    // there first, or they would ring until the session is gone (stuck notes).
    this.#rack.detach()
    const disposals: Promise<void>[] = []
    if (attempt) {
      attempt.aborted = true
      attempt.abort()
      if (attempt.pending) disposals.push(attempt.pending.dispose())
    }
    if (session) disposals.push(session.dispose())
    await Promise.all(disposals)
  }

  #startBoot(): BootAttempt {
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
    const created = this.#createSession((pending) => {
      attempt.pending = pending
      this.#wire(pending)
      // Attached only after a quit: nothing may keep it.
      if (attempt.aborted) pending.dispose().catch(() => {})
    })
    let session: HostSession | null
    try {
      session = await Promise.race([created, attempt.abortedSignal])
    } catch (err) {
      // The rest of a boot error repeats output the post log already holds.
      const reason = (err instanceof Error ? err.message : String(err)).split('\n')[0]
      this.#post(`[usyn] boot failed: ${reason}`)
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
    session.on('status', (status) => this.emit('event', { kind: 'status', status }))
    session.on('meter', (meter) => this.emit('event', { kind: 'meter', meter }))
    session.on('state', (state) => {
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
  }

  /** A `perform` event (50.9) when the active engine's block or the transpose changed since the last. */
  #emitPerformIfChanged(): void {
    if (this.#disposed) return
    const perform = this.perform()
    const json = JSON.stringify(perform)
    if (json === this.#reportedPerform) return
    this.#reportedPerform = json
    this.emit('event', { kind: 'perform', perform })
  }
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
  // A preset load and Init replace the engine's whole param set.
  if (cmd.op === 'presets' && (cmd.action === 'load' || cmd.action === 'init') && result.presets) {
    const { engine } = result.presets
    return { kind: 'params', engine, params: result.state.params[engine], origin: 'preset' }
  }
  return null
}
