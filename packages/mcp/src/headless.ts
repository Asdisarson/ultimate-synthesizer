import {
  EngineRack,
  type EngineResult,
  EngineStore,
  type EvalResult,
  type RecordingResult,
  ScSession,
} from '@usyn/sc-core'
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import type { Backend, EngineBackend } from './backend.js'
import type { McpPaths } from './paths.js'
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
}

interface HeadlessEngines {
  readonly rack: EngineRack
  readonly store: EngineStore
}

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
 * stale while the app owned the instrument.
 *
 * As an EngineBackend it is the headless engine side with SC off: `boot()`
 * boots a session, `engine()` runs a command on the rack.
 */
export class HeadlessManager implements EngineBackend {
  readonly mode = 'headless' as const
  #session: ScSession | null = null
  #creating: Promise<ScSession> | null = null
  #engines: Promise<HeadlessEngines> | null = null
  /** The opened rack, for attaching a session the moment it exists. */
  #rack: EngineRack | null = null

  constructor(readonly paths: McpPaths) {}

  current(): ScSession | null {
    const state = this.#session?.state
    // A terminally crashed session must not be handed out — ensure() replaces it.
    return this.#session && state !== 'disposed' && state !== 'crashed' ? this.#session : null
  }

  /** A session (or its boot), or the engine rack and store, is held. */
  get holdsAnything(): boolean {
    return this.current() !== null || this.#creating !== null || this.#engines !== null
  }

  async ensure(): Promise<ScSession> {
    const current = this.current()
    if (current) return current
    const crashed = this.#session
    this.#session = null
    if (crashed) await crashed.dispose().catch(() => {})
    if (!this.#creating) {
      const { headlessRunDir, audioDir, stateDir } = this.paths
      this.#creating = ScSession.create({ runDir: headlessRunDir, audioDir, stateDir })
        .then((session) => {
          this.#session = session
          this.#rack?.attach(session)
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
  rack(): Promise<EngineRack> {
    this.#engines ??= this.#openEngines()
    return this.#engines.then(({ rack }) => rack)
  }

  async engine(cmd: EngineCommandInput): Promise<EngineResult> {
    const rack = await this.rack()
    await untilPlayable(cmd, rackStateSource(rack))
    return rack.execute(cmd)
  }

  async dispose(): Promise<void> {
    // A boot in flight must finish before it can be torn down, or SC leaks ownerless.
    if (this.#creating) await this.#creating.catch(() => null)
    const session = this.#session
    const opening = this.#engines
    this.#session = null
    this.#engines = null
    this.#rack = null
    const engines = opening ? await opening.catch(() => null) : null
    // Flush first: the last knob turn and preset save need no SC, so they must
    // not wait behind (or be skipped by) SC's teardown.
    const flushed = engines?.store.flush()
    try {
      // The rack before the session: it releases held notes while SC still runs.
      engines?.rack.dispose()
      if (session) await session.dispose()
    } finally {
      await flushed?.catch(() => {})
      await engines?.store.dispose()
    }
  }

  async #openEngines(): Promise<HeadlessEngines> {
    const store = await openStore(this.paths.stateDir)
    const rack = new EngineRack({ store })
    this.#rack = rack
    const session = this.current()
    if (session) rack.attach(session)
    return { rack, store }
  }
}

/**
 * The shared engine store in `dir`; one that can't open leaves this MCP's
 * engine state in memory (said on stderr — stdout is the MCP transport).
 */
async function openStore(dir: string): Promise<EngineStore> {
  try {
    const store = await EngineStore.open(dir)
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
