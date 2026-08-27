import { join } from 'node:path'
import {
  defaultAppSupportDir,
  type EvalResult,
  type RecordingResult,
  ScSession,
} from '@usyn/sc-core'
import type { Backend } from './backend.js'

/** Wraps a private ScSession when no app is running. Own run dir — the app's
 * pidfiles must never be treated as this process's stale children. */
export class HeadlessBackend implements Backend {
  readonly mode = 'headless' as const

  constructor(readonly session: ScSession) {}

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
}

export function headlessRunDir(): string {
  return join(defaultAppSupportDir(), 'run-mcp')
}

/** Lazily boots and memoizes the headless session; disposes it on handover to the app. */
export class HeadlessManager {
  #session: ScSession | null = null
  #creating: Promise<ScSession> | null = null

  current(): ScSession | null {
    const state = this.#session?.state
    // A terminally crashed session must not be handed out — ensure() replaces it.
    return this.#session && state !== 'disposed' && state !== 'crashed' ? this.#session : null
  }

  async ensure(): Promise<ScSession> {
    const current = this.current()
    if (current) return current
    const crashed = this.#session
    this.#session = null
    if (crashed) await crashed.dispose().catch(() => {})
    if (!this.#creating) {
      this.#creating = ScSession.create({ runDir: headlessRunDir() })
        .then((session) => {
          this.#session = session
          return session
        })
        .finally(() => {
          this.#creating = null
        })
    }
    return this.#creating
  }

  async dispose(): Promise<void> {
    // A boot in flight must finish before it can be torn down, or SC leaks ownerless.
    if (this.#creating) await this.#creating.catch(() => null)
    const session = this.#session
    this.#session = null
    if (session) await session.dispose()
  }
}
