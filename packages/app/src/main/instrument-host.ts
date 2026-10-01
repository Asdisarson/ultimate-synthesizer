import {
  type EvalResult,
  PostBuffer,
  type RecordingResult,
  ScSession,
  type ScSessionEvents,
  type ServerStatus,
  type SessionState,
  TypedEmitter,
} from '@usyn/sc-core'
import type { AppUiState, IpcEvent } from '../shared/ipc-contract.js'

interface InstrumentHostEvents {
  event: (event: IpcEvent) => void
}

/** The slice of ScSession the host drives — the seam tests inject a fake through. */
export interface HostSession {
  readonly state: SessionState
  readonly scsynthPort: number
  on<K extends keyof ScSessionEvents & string>(event: K, listener: ScSessionEvents[K]): unknown
  lastStatus(): ServerStatus | null
  eval(code: string, timeoutMs?: number): Promise<EvalResult>
  stopAll(): Promise<void>
  setMasterVolume(db: number): void
  record(opts: { seconds: number; name?: string }): Promise<RecordingResult>
  dispose(): Promise<void>
}

/** Boots a session, calling `attach` before the boot starts (see ScSession.create). */
export type CreateSession = (attach: (session: HostSession) => void) => Promise<HostSession>

export interface InstrumentHostOptions {
  /**
   * Where sessions keep their pids/scratch files and recordings (see
   * app-paths.ts). A hermetic instance needs its own: a shared run dir would
   * reap the other instance's SC pids.
   */
  readonly runDir?: string
  readonly recordingsDir?: string
  readonly createSession?: CreateSession
}

/**
 * The single owner of the ScSession and the app's instrument state. The
 * renderer (via IPC) and the MCP (via the WS control server) both call these
 * methods and subscribe to the same events — "shared live instrument" is a
 * consequence of this class existing, not a feature bolted on elsewhere.
 *
 * The post log lives here, not in the session: it is wired before the boot
 * starts and outlives a failed boot, so SuperCollider's boot output — and why
 * a boot died — always reaches the post window.
 */
export class InstrumentHost extends TypedEmitter<InstrumentHostEvents> {
  #createSession: CreateSession
  #session: HostSession | null = null
  /** A session still booting: wired (its posts flow) but not yet ready to drive. */
  #pending: HostSession | null = null
  #booting: Promise<void> | null = null
  #postBuffer = new PostBuffer()
  #masterVolumeDb = 0
  #lastEval: string | null = null
  #disposed = false

  constructor(opts: InstrumentHostOptions = {}) {
    super()
    const { runDir, recordingsDir } = opts
    this.#createSession =
      opts.createSession ?? ((attach) => ScSession.create({ runDir, recordingsDir }, attach))
  }

  getState(): AppUiState {
    // #pending also covers the boot's synchronous start, before #booting is assigned.
    const state = this.#session?.state ?? (this.#pending || this.#booting ? 'booting' : 'off')
    return {
      sessionState: state,
      booted: state === 'ready',
      masterVolumeDb: this.#masterVolumeDb,
      lastEval: this.#lastEval,
    }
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
    if (!this.#booting) {
      this.#booting = this.#boot().finally(() => {
        this.#booting = null
        this.#emitState()
      })
      // "booting" shows at once, before SC has printed a line.
      this.#emitState()
    }
    await this.#booting
    return this.getState()
  }

  async quit(): Promise<AppUiState> {
    if (this.#booting) await this.#booting.catch(() => null)
    const session = this.#session
    this.#session = null
    if (session) await session.dispose()
    this.#emitState()
    return this.getState()
  }

  async eval(code: string, timeoutMs?: number): Promise<EvalResult> {
    const session = await this.#ready()
    this.#lastEval = code
    const result = await session.eval(code, timeoutMs)
    this.#emitState()
    return result
  }

  async stopAll(): Promise<void> {
    // A panic button must never BOOT the stack as a side effect.
    const session = this.#session
    if (session?.state !== 'ready') return
    await session.stopAll()
  }

  setVolume(db: number): void {
    this.#masterVolumeDb = Math.max(-90, Math.min(6, db))
    this.#session?.setMasterVolume(this.#masterVolumeDb)
    this.#emitState()
  }

  async record(seconds: number, name?: string): Promise<RecordingResult> {
    const session = await this.#ready()
    return session.record({ seconds, name })
  }

  postLog(lines: number): string[] {
    return this.#postBuffer.tail(lines)
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#booting) await this.#booting.catch(() => null)
    const session = this.#session
    this.#session = null
    if (session) await session.dispose()
  }

  async #boot(): Promise<void> {
    const crashed = this.#session
    this.#session = null
    if (crashed) await crashed.dispose().catch(() => {})
    let session: HostSession
    try {
      session = await this.#createSession((pending) => {
        this.#pending = pending
        this.#wire(pending)
      })
    } catch (err) {
      // The rest of a boot error repeats output the post log already holds.
      const reason = (err instanceof Error ? err.message : String(err)).split('\n')[0]
      this.#post(`[usyn] boot failed: ${reason}`)
      throw err
    } finally {
      this.#pending = null
    }
    if (this.#disposed) {
      // Quit won the race — never leave SC running with no owner.
      await session.dispose()
      return
    }
    this.#session = session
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
    session.on('post', (line) => this.#post(line))
    session.on('status', (status) => this.emit('event', { kind: 'status', status }))
    session.on('meter', (meter) => this.emit('event', { kind: 'meter', meter }))
    session.on('state', () => this.#emitState())
  }

  #emitState(): void {
    this.emit('event', { kind: 'state', state: this.getState() })
  }
}
