import { type EvalResult, type RecordingResult, ScSession, TypedEmitter } from '@usyn/sc-core'
import type { AppUiState, IpcEvent } from '../shared/ipc-contract.js'

interface InstrumentHostEvents {
  event: (event: IpcEvent) => void
}

/**
 * The single owner of the ScSession and the app's instrument state. The
 * renderer (via IPC) and the MCP (via the WS control server) both call these
 * methods and subscribe to the same events — "shared live instrument" is a
 * consequence of this class existing, not a feature bolted on elsewhere.
 */
export class InstrumentHost extends TypedEmitter<InstrumentHostEvents> {
  #session: ScSession | null = null
  #booting: Promise<AppUiState> | null = null
  #masterVolumeDb = 0
  #lastEval: string | null = null
  #disposed = false

  getState(): AppUiState {
    const state = this.#session?.state ?? 'off'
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
    const crashed = this.#session
    this.#session = null
    if (crashed) await crashed.dispose().catch(() => {})
    if (!this.#booting) {
      this.#booting = ScSession.create({})
        .then(async (session) => {
          if (this.#disposed) {
            // Quit won the race — never leave SC running with no owner.
            await session.dispose()
            return this.getState()
          }
          this.#session = session
          this.#wire(session)
          this.#emitState()
          return this.getState()
        })
        .finally(() => {
          this.#booting = null
        })
    }
    return this.#booting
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
    return this.#session?.postLog(lines) ?? []
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#booting) await this.#booting.catch(() => null)
    const session = this.#session
    this.#session = null
    if (session) await session.dispose()
  }

  async #ready(): Promise<ScSession> {
    await this.boot()
    const session = this.#session
    if (session?.state !== 'ready') {
      throw new Error(`SuperCollider session is ${session?.state ?? 'off'}`)
    }
    return session
  }

  #wire(session: ScSession): void {
    session.on('post', (line) => this.emit('event', { kind: 'post', line }))
    session.on('status', (status) => this.emit('event', { kind: 'status', status }))
    session.on('meter', (meter) => this.emit('event', { kind: 'meter', meter }))
    session.on('state', () => this.#emitState())
  }

  #emitState(): void {
    this.emit('event', { kind: 'state', state: this.getState() })
  }
}
