import {
  Bench,
  BenchPatchFiles,
  benchDirUnder,
  EngineRack,
  type EngineResult,
  EngineStore,
  type EvalResult,
  PerformanceClock,
  type RecordingResult,
  runBenchCommand,
  ScSession,
} from '@usyn/sc-core'
import { type EngineCommandInput, pedalMappingNotice } from '@usyn/sc-core/engines'
import {
  type BenchCommandInput,
  type BenchResult,
  benchCommandSchema,
  type ClockParams,
  type ClockStatus,
  clockParamsSchema,
  clockStatus,
  type MixParams,
  type MixState,
  type ModParams,
  type ModState,
  mixParamsSchema,
  modParamsSchema,
  type PerformParams,
  type PerformState,
  performParamsSchema,
  type SeqParams,
  type SeqState,
  seqParamsSchema,
} from '@usyn/sc-core/protocol'
import type { Backend, EngineBackend } from './backend.js'
import { type McpPaths, testAudioDeviceFrom } from './paths.js'
import { rackStateSource, untilPlayable } from './playable.js'

/** Wraps a private ScSession when no app is running. Own run dir — the app's
 * pidfiles must never be treated as this process's stale children. */
export class HeadlessBackend implements Backend {
  readonly mode = 'headless' as const

  constructor(
    readonly session: ScSession,
    readonly manager: HeadlessManager,
  ) {}

  async status(): Promise<Record<string, unknown>> {
    const server = this.session.state === 'ready' ? await this.session.status() : null
    // Same shape as app mode's status — clients must not care which mode answered.
    return {
      sessionState: this.session.state,
      booted: this.session.state === 'ready',
      masterVolumeDb: this.session.masterVolumeDb,
      scsynthPort: this.session.scsynthPort,
      server,
    }
  }

  async boot(): Promise<void> {
    // Construction implies boot: HeadlessManager.ensure() only hands out live sessions.
  }

  eval(code: string, timeoutMs?: number): Promise<EvalResult> {
    return this.session.eval(code, timeoutMs)
  }

  stopAll(): Promise<void> {
    return this.session.stopAll()
  }

  async setVolume(db: number): Promise<void> {
    this.session.setMasterVolume(db)
  }

  record(seconds: number, name?: string): Promise<RecordingResult> {
    return this.session.record({ seconds, name })
  }

  async postLog(lines: number): Promise<string[]> {
    return this.session.postLog(lines)
  }

  engine(cmd: EngineCommandInput): Promise<EngineResult> {
    return this.manager.engine(cmd)
  }

  perform(params: PerformParams): Promise<PerformState> {
    return this.manager.perform(params)
  }

  clock(params: ClockParams): Promise<ClockStatus> {
    return this.manager.clock(params)
  }

  mix(params: MixParams): Promise<MixState> {
    return this.manager.mix(params)
  }

  mod(params: ModParams): Promise<ModState> {
    return this.manager.mod(params)
  }

  seq(params: SeqParams): Promise<SeqState> {
    return this.manager.seq(params)
  }

  bench(cmd: BenchCommandInput): Promise<BenchResult> {
    return this.manager.bench(cmd)
  }
}

interface HeadlessEngines {
  readonly rack: EngineRack
  readonly store: EngineStore
  /** Aborted when these are dropped: a play waiting on them for a preparing engine ends then. */
  readonly dropped: AbortController
}

const RACK_CLOSED = 'the headless engine rack was closed (sc_quit, or handover to the app)'

/**
 * Everything headless mode holds: the lazily booted session, and the engine
 * rack that outlives it (D7: Claude plays the same engines with no app).
 *
 * The rack and its EngineStore open on the first engine command — never for
 * an `sc_*` tool — and attach to every session `ensure()` boots, a crash's
 * replacement included. Knobs, engine choice and presets work with SC off.
 *
 * The store lives in the same dir as the app's (`state.json`, `presets.json`)
 * and merges every write into the files under their lock (store.ts), so the
 * two never clobber each other's presets. `dispose()` — on `sc_quit`, on
 * handover to a running app, on exit — drops rack and store as well, so the
 * next headless period re-opens them from disk instead of writing a copy gone
 * stale while the app owned the instrument. An app period this MCP never saw
 * (launched, tuned and quit between two tool calls) is caught too: before
 * each engine command the store is asked whether the files changed since it
 * last read or wrote them, and if so rack and store are re-opened from disk.
 *
 * As an EngineBackend it is the headless engine side with SC off: `boot()`
 * boots a session, `engine()` runs a command on the rack.
 */
export class HeadlessManager implements EngineBackend {
  readonly mode = 'headless' as const
  #session: ScSession | null = null
  #creating: Promise<ScSession> | null = null
  /** The engines' open (or the opened engines); null until the first engine command. */
  #engines: Promise<HeadlessEngines> | null = null
  /** The engines that are current: what a new session attaches to, and what commands run on. */
  #current: HeadlessEngines | null = null
  /** Bumped whenever the engines are dropped: an open that began before it is no longer current. */
  #epoch = 0
  /** A dispose in progress; nothing new opens or boots until it is done. */
  #disposing: Promise<void> | null = null
  /** The check (and maybe re-open) in progress that engine commands share. */
  #checking: Promise<HeadlessEngines> | null = null
  /** The Bench (#233), made by the first Bench command; its patch is in memory. */
  #bench: Bench | null = null
  #benchMaking: Promise<Bench> | null = null
  #benchFiles: BenchPatchFiles | null = null

  constructor(readonly paths: McpPaths) {}

  current(): ScSession | null {
    const state = this.#session?.state
    // A terminally crashed session must not be handed out — ensure() replaces it.
    return this.#session && state !== 'disposed' && state !== 'crashed' ? this.#session : null
  }

  /** A session (or its boot), or the engine rack and store, is held — or still being let go. */
  get holdsAnything(): boolean {
    return (
      this.current() !== null ||
      this.#creating !== null ||
      this.#engines !== null ||
      this.#bench !== null ||
      this.#disposing !== null
    )
  }

  async ensure(): Promise<ScSession> {
    await this.#idle()
    const current = this.current()
    if (current) return current
    const crashed = this.#session
    this.#session = null
    if (crashed) await crashed.dispose().catch(() => {})
    if (!this.#creating) {
      const { headlessRunDir, audioDir, stateDir } = this.paths
      // 65.6: macOS's default output (scsynth follows it by HAL id, its input
      // side a device without inputs, never the mic). Headless never reads
      // settings or follows changes. TEST RUNS ONLY (65.7): a hermetic run
      // (USYN_APP_SUPPORT_DIR) given USYN_TEST_AUDIO_DEVICE (BlackHole 16ch)
      // pins it; production sets neither (testAudioDeviceFrom). Otherwise:
      // null, explicitly. A device that won't start rejects with
      // ScDeviceError, which the tools return through fail().
      this.#creating = ScSession.create({
        runDir: headlessRunDir,
        audioDir,
        stateDir,
        outputDevice: testAudioDeviceFrom(process.env),
      })
        .then(async (session) => {
          this.#session = session
          this.#current?.rack.attach(session)
          // The Bench (made with the rack, or by a Bench command) joins the session.
          this.#bench?.attach(session)
          return session
        })
        .finally(() => {
          this.#creating = null
        })
    }
    return this.#creating
  }

  async boot(): Promise<void> {
    await this.ensure()
  }

  /** The engine rack, opened (with its store) on first use. */
  async rack(): Promise<EngineRack> {
    return (await this.#currentEngines()).rack
  }

  async engine(cmd: EngineCommandInput): Promise<EngineResult> {
    const { rack, dropped } = await this.#currentEngines()
    await untilPlayable(cmd, rackStateSource(rack, dropped.signal))
    return rack.execute(cmd)
  }

  /** The perform request on the headless rack (untrusted: the rack checks it whole). */
  async perform(params: PerformParams): Promise<PerformState> {
    // Checked before the engines open: a refused request opens no store.
    const request = performParamsSchema.parse(params)
    const { rack } = await this.#currentEngines()
    return rack.perform(request)
  }

  /**
   * The clock request on the headless rack's own clock, which starts at the
   * stored tempo and source and writes changes back (#57). MIDI clock is
   * refused: headless has no MIDI input (50.8), so an arp would wait for
   * ticks forever. A MIDI source the app stored is left as it is.
   */
  async clock(params: ClockParams): Promise<ClockStatus> {
    // Checked before the engines open: a refused request opens no store.
    const request = clockParamsSchema.parse(params)
    if (request.action === 'set' && request.source === 'midi') {
      throw new Error(
        'headless mode has no MIDI input, so it runs on the internal clock only — start the app to follow MIDI clock',
      )
    }
    const { rack } = await this.#currentEngines()
    const clock = rack.clock
    if (!(clock instanceof PerformanceClock)) throw new Error('the headless clock is not settable')
    switch (request.action) {
      case 'get':
        return clockStatus(clock.state())
      case 'tap':
        return clockStatus(clock.tap())
      case 'set': {
        const { action: _set, ...patch } = request
        return clockStatus(clock.set(patch))
      }
    }
  }

  /**
   * The mix request on the headless rack (#95; untrusted: the rack checks it
   * whole). The same mix as the app's: the rack restores it from the shared
   * store and hands the master section to every session it attaches to.
   */
  async mix(params: MixParams): Promise<MixState> {
    // Checked before the engines open: a refused request opens no store.
    const request = mixParamsSchema.parse(params)
    const { rack } = await this.#currentEngines()
    return rack.mix(request)
  }

  /**
   * One Bench command on the headless Bench (#233; untrusted: checked here, and
   * the Bench checks ids and ranges). Built with SC off, the patch sounds once
   * a tool boots SC.
   */
  async bench(cmd: BenchCommandInput): Promise<BenchResult> {
    const command = benchCommandSchema.parse(cmd)
    await this.#idle()
    const bench = await this.#benchNow()
    return runBenchCommand(bench, command, this.#benchFiles ?? undefined)
  }

  /**
   * The headless Bench, made on first need: the first Bench command, or the
   * rack (#237: a strip may feed the Bench's bus, and without the Bench's
   * output node that engine would be silent).
   */
  #benchNow(): Promise<Bench> {
    if (this.#bench) return Promise.resolve(this.#bench)
    // One making at a time: a second caller, and a dispose, wait for the first.
    this.#benchMaking ??= this.#makeBench().finally(() => {
      this.#benchMaking = null
    })
    return this.#benchMaking
  }

  async #makeBench(): Promise<Bench> {
    // Its files first (#234): the Bench comes up as the working patch stood.
    // When they cannot be opened it still plays, its patch in memory.
    const files = await BenchPatchFiles.open(benchDirUnder(this.paths.stateDir)).catch(
      (err: unknown) => {
        console.error(
          `[usyn-mcp] the Bench's patch files could not be opened (${err instanceof Error ? err.message : err}); its patch stays in memory`,
        )
        return null
      },
    )
    // Another call may have made the Bench while the files were read.
    if (this.#bench) return this.#bench
    const bench = new Bench()
    files?.follow(bench)
    this.#bench = bench
    this.#benchFiles = files
    const session = this.current()
    if (session) bench.attach(session)
    return bench
  }

  /** The modulation request on the headless rack (#95; untrusted: the rack checks it whole). */
  async mod(params: ModParams): Promise<ModState> {
    const request = modParamsSchema.parse(params)
    const { rack } = await this.#currentEngines()
    return rack.modulate(request)
  }

  /** The sequencer request on the headless rack (#136; untrusted: the rack checks it whole, the play against SC being up). */
  async seq(params: SeqParams): Promise<SeqState> {
    const request = seqParamsSchema.parse(params)
    const { rack } = await this.#currentEngines()
    return rack.seq(request)
  }

  /**
   * Drop the session and the engines, flushing the store. An engine command
   * or a boot asked for meanwhile waits until it is done, so a new store never
   * reads the files before this one's last write lands. A call made while one
   * runs shares it.
   */
  dispose(): Promise<void> {
    if (this.#disposing) return this.#disposing
    const run = this.#disposeNow()
    this.#disposing = run
    const settle = () => {
      if (this.#disposing === run) this.#disposing = null
    }
    run.then(settle, settle)
    return run
  }

  /** Resolves once no dispose is in progress. */
  async #idle(): Promise<void> {
    while (this.#disposing) await this.#disposing.catch(() => {})
  }

  async #disposeNow(): Promise<void> {
    // A boot in flight must finish before it can be torn down, or SC leaks ownerless.
    if (this.#creating) await this.#creating.catch(() => null)
    const session = this.#session
    this.#session = null
    const engines = await this.#dropEngines()
    // A Bench still being made is torn down with the rest, not left behind.
    if (this.#benchMaking) await this.#benchMaking.catch(() => null)
    // Flush first: the last knob turn and preset save need no SC, so they must
    // not wait behind (or be skipped by) SC's teardown.
    const benchFiles = this.#benchFiles
    this.#benchFiles = null
    benchFiles?.unfollow()
    const benchFlushed = benchFiles?.flush().catch((err: unknown) => {
      console.error(
        `[usyn-mcp] could not save the Bench's patch: ${err instanceof Error ? err.message : err}`,
      )
    })
    const flushed = engines?.store.flush()
    try {
      // The rack before the session: it releases held notes while SC still runs.
      engines?.rack.dispose()
      this.#bench?.detach()
      this.#bench = null
      if (session) await session.dispose()
    } finally {
      await benchFlushed
      await flushed?.catch(() => {})
      await engines?.store.dispose()
    }
  }

  /**
   * Stop using the engines: from now on no session attaches to them, no
   * command runs on them, and a play waiting on them for a preparing engine
   * is released. Resolves with them, once open, for the caller to dispose;
   * null when none were held or their open failed.
   */
  async #dropEngines(): Promise<HeadlessEngines | null> {
    const opening = this.#engines
    this.#engines = null
    this.#current = null
    this.#epoch += 1
    const engines = opening ? await opening.catch(() => null) : null
    engines?.dropped.abort(new Error(`${RACK_CLOSED} while a play waited for its engine`))
    return engines
  }

  /**
   * The current engines, opened on first use — and re-opened from disk when
   * the files changed since the store last read or wrote them: an app period
   * between two tool calls (launch, tune, quit) never shows this MCP a
   * lockfile, and the old store would write its stale engine slot back over
   * the app's. Concurrent callers share one check.
   */
  async #currentEngines(): Promise<HeadlessEngines> {
    await this.#idle()
    this.#checking ??= this.#freshEngines().finally(() => {
      this.#checking = null
    })
    return this.#checking
  }

  async #freshEngines(): Promise<HeadlessEngines> {
    this.#engines ??= this.#openEngines(this.#epoch)
    const engines = await this.#engines
    this.#assertCurrent(engines)
    if (!(await engines.store.changedOnDisk())) return engines
    this.#assertCurrent(engines)
    await this.#dropEngines()
    const epoch = this.#epoch
    // Its unsaved changes merge into the files before the new store reads them.
    engines.rack.dispose()
    await engines.store.dispose().catch((err: unknown) => {
      console.error(
        `[usyn-mcp] could not save the headless engine changes before re-reading ${this.paths.stateDir} (${err instanceof Error ? err.message : err})`,
      )
    })
    // A dispose that began meanwhile found nothing to drop: open nothing for it to miss.
    if (epoch !== this.#epoch || this.#disposing) throw new Error(RACK_CLOSED)
    this.#engines = this.#openEngines(epoch)
    const reopened = await this.#engines
    this.#assertCurrent(reopened)
    return reopened
  }

  #assertCurrent(engines: HeadlessEngines): void {
    if (this.#current !== engines) throw new Error(RACK_CLOSED)
  }

  async #openEngines(epoch: number): Promise<HeadlessEngines> {
    const store = await openStore(this.paths.stateDir)
    // No post window here: the notice for mappings dropped on CC66/CC67 (#169) goes to stderr,
    // and the file keeps them, so the app's post log still says it (openStore).
    if (store.droppedPedalMappings > 0)
      console.error(pedalMappingNotice(store.droppedPedalMappings))
    const rack = new EngineRack({ store })
    const engines = { rack, store, dropped: new AbortController() }
    // Dropped while the store opened: whoever dropped them disposes these.
    if (epoch !== this.#epoch) return engines
    this.#current = engines
    const session = this.current()
    if (session) rack.attach(session)
    // A rack never plays without a Bench (#237): a strip may feed the Bench's bus,
    // and without the Bench's output node that engine would be silent.
    await this.#benchNow()
    return engines
  }
}

/**
 * The shared engine store in `dir`; one that can't open leaves this MCP's
 * engine state in memory (said on stderr — stdout is the MCP transport).
 */
async function openStore(dir: string): Promise<EngineStore> {
  try {
    // The app posts the notice for mappings on CC66/CC67 (#169): they stay in the file for it.
    const store = await EngineStore.open(dir, { keepPedalMappings: true })
    for (const [name, outcome] of Object.entries(store.loadOutcome)) {
      if (outcome.status === 'quarantined') {
        const where = outcome.movedTo ? `moved to ${outcome.movedTo}` : 'could not be moved'
        console.error(`[usyn-mcp] engine ${name} file in ${dir} was ${outcome.reason} (${where})`)
      } else if (outcome.status === 'unreadable') {
        console.error(
          `[usyn-mcp] cannot read the engine ${name} file in ${dir} (${outcome.error.message})`,
        )
      }
    }
    if (store.readOnly) {
      console.error(`[usyn-mcp] engine state in ${dir} is left as it is; changes won't be saved`)
    }
    return store
  } catch (err) {
    console.error(
      `[usyn-mcp] could not open the engine store in ${dir} (${err instanceof Error ? err.message : err}); engine state won't be saved`,
    )
    return EngineStore.inMemory()
  }
}
