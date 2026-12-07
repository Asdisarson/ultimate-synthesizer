import type {
  ControlLockfile,
  EngineResult,
  EvalResult,
  RackState,
  RecordingResult,
} from '@usyn/sc-core'
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import {
  appStateSchema,
  type BenchCommandInput,
  type BenchResult,
  type ClockParams,
  type ClockStatus,
  type MixParams,
  type MixState,
  type ModParams,
  type ModState,
  type PerformParams,
  type PerformState,
  PROTOCOL_VERSION,
  responseSchema,
  type SeqParams,
  type SeqState,
  serverFrameSchema,
} from '@usyn/sc-core/protocol'
import WebSocket from 'ws'
import type { Backend } from './backend.js'
import { engineRequestTimeoutMs, untilPlayable } from './playable.js'

const CONNECT_TIMEOUT_MS = 3000
const REQUEST_TIMEOUT_MS = 90_000

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * WS client to the running app's control server: token-authenticated hello,
 * then JSON-RPC-ish request/response. State is read on demand; the one event
 * consumed is the rack's `engine` state, which a play waits on while its
 * engine is still preparing.
 */
export class AppClient implements Backend {
  readonly mode = 'app' as const
  #ws: WebSocket
  #nextId = 1
  #pending = new Map<number, PendingRequest>()
  #closed = false
  /** Why the app closed the connection, e.g. its 1002 protocol-mismatch reason. */
  #closeReason: string | null = null
  #engineListeners = new Set<(state: RackState) => void>()
  /** Aborted (with why) once the connection is gone: a play's preparing wait ends then. */
  readonly #gone = new AbortController()

  private constructor(ws: WebSocket) {
    this.#ws = ws
    ws.on('message', (data) => this.#onMessage(String(data)))
    ws.on('close', (code, reason) => {
      const why = String(reason)
      this.#closeReason = why ? `${code} ${why}` : null
      this.#failAll(new Error(this.#closedMessage()))
    })
    ws.on('error', () => this.#failAll(new Error('app connection error')))
  }

  static connect(lockfile: ControlLockfile): Promise<AppClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${lockfile.port}`, {
        headers: { 'x-usyn-token': lockfile.token },
        handshakeTimeout: CONNECT_TIMEOUT_MS,
      })
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error('timed out connecting to app control server'))
      }, CONNECT_TIMEOUT_MS + 500)
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token: lockfile.token, version: PROTOCOL_VERSION }))
        clearTimeout(timer)
        resolve(new AppClient(ws))
      })
      ws.once('error', (err) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  /**
   * Is the app that wrote `lockfile` really answering on its port? True when
   * a WS upgrade carrying its token is accepted — only the app holds that
   * token, so some other listener on a reused port says false, as does
   * nothing listening or no answer in time. Sends no frame: the connection
   * is closed before any hello, so an app of another protocol version is
   * asked nothing it would refuse.
   */
  static probe(lockfile: ControlLockfile): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${lockfile.port}`, {
        headers: { 'x-usyn-token': lockfile.token },
        handshakeTimeout: CONNECT_TIMEOUT_MS,
      })
      const done = (answered: boolean) => {
        clearTimeout(timer)
        ws.removeAllListeners()
        ws.on('error', () => {}) // a late error after the verdict is no one's concern
        if (answered) ws.close()
        else ws.terminate()
        resolve(answered)
      }
      const timer = setTimeout(() => done(false), CONNECT_TIMEOUT_MS + 500)
      ws.once('open', () => done(true))
      // A refused upgrade (the app's 401 for a wrong token) arrives as an error too.
      ws.once('error', () => done(false))
    })
  }

  get open(): boolean {
    return !this.#closed && this.#ws.readyState === WebSocket.OPEN
  }

  close(): void {
    this.#closed = true
    if (!this.#gone.signal.aborted) this.#gone.abort(new Error('app connection closed by this MCP'))
    this.#ws.close()
  }

  request(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!this.open) {
      const why = this.#closeReason ? ` (${this.#closeReason})` : ''
      return Promise.reject(new Error(`app connection is not open${why}`))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`app did not answer ${method} within ${timeoutMs}ms`))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      this.#ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async status(): Promise<Record<string, unknown>> {
    return (await this.request('status')) as Record<string, unknown>
  }

  async boot(): Promise<void> {
    await this.request('boot')
  }

  async eval(code: string, timeoutMs?: number): Promise<EvalResult> {
    // The WS wait must outlast the eval's own timeout, or long evals die at the transport.
    const requestTimeout = Math.max(REQUEST_TIMEOUT_MS, (timeoutMs ?? 0) + 15_000)
    return (await this.request('eval', { code, timeoutMs }, requestTimeout)) as EvalResult
  }

  async stopAll(): Promise<void> {
    await this.request('stopAll')
  }

  async setVolume(db: number): Promise<void> {
    await this.request('setVolume', { db })
  }

  async record(seconds: number, name?: string): Promise<RecordingResult> {
    const requestTimeout = Math.max(REQUEST_TIMEOUT_MS, seconds * 1000 + 30_000)
    return (await this.request('record', { seconds, name }, requestTimeout)) as RecordingResult
  }

  async postLog(lines: number): Promise<string[]> {
    return (await this.request('postLog', { lines })) as string[]
  }

  async getState(): Promise<Record<string, unknown>> {
    return appStateSchema.parse(await this.request('getState'))
  }

  /** What the app stored — clamped — for each key sent (`masterVolumeDb`, `<engine>.<param>`). */
  async setParams(params: Record<string, number>): Promise<Record<string, number>> {
    const result = (await this.request('setParams', { params })) as {
      applied?: Record<string, number>
    }
    return result?.applied ?? {}
  }

  async engine(cmd: EngineCommandInput): Promise<EngineResult> {
    await untilPlayable(cmd, {
      signal: this.#gone.signal,
      read: async () => ((await this.request('engine', { op: 'list' })) as EngineResult).state,
      subscribe: (listener) => {
        this.#engineListeners.add(listener)
        return () => this.#engineListeners.delete(listener)
      },
    })
    return (await this.request(
      'engine',
      cmd,
      engineRequestTimeoutMs(cmd, REQUEST_TIMEOUT_MS),
    )) as EngineResult
  }

  /** The perform request, relayed: the app's host checks it and runs it on its rack; the window follows. */
  async perform(params: PerformParams): Promise<PerformState> {
    return (await this.request('perform', params)) as PerformState
  }

  /** The clock request, relayed to the app's clock (MIDI clock in included). */
  async clock(params: ClockParams): Promise<ClockStatus> {
    return (await this.request('clock', params)) as ClockStatus
  }

  /** The mix request, relayed: the app's rack checks it whole and runs it; the window follows (#95). */
  async mix(params: MixParams): Promise<MixState> {
    return (await this.request('mix', params)) as MixState
  }

  /** One Bench command, relayed: the app's Bench runs it; the window follows (#233). */
  async bench(cmd: BenchCommandInput): Promise<BenchResult> {
    return (await this.request('bench', cmd)) as BenchResult
  }

  /** The modulation request, relayed likewise (#95). */
  async mod(params: ModParams): Promise<ModState> {
    return (await this.request('mod', params)) as ModState
  }

  /** The sequencer request, relayed likewise (#136). */
  async seq(params: SeqParams): Promise<SeqState> {
    return (await this.request('seq', params)) as SeqState
  }

  #closedMessage(): string {
    return this.#closeReason
      ? `app connection closed (${this.#closeReason})`
      : 'app connection closed'
  }

  #onMessage(raw: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    const parsed = serverFrameSchema.safeParse(frame)
    if (!parsed.success) return
    if ('event' in parsed.data) {
      if (parsed.data.event === 'engine') this.#onEngineEvent(parsed.data.data)
      return // the other events only keep the socket warm; state is read on demand
    }
    const response = responseSchema.parse(parsed.data)
    const pending = this.#pending.get(response.id)
    if (!pending) return
    this.#pending.delete(response.id)
    clearTimeout(pending.timer)
    if (response.error) {
      pending.reject(new Error(`${response.error.code}: ${response.error.message}`))
    } else {
      pending.resolve(response.result)
    }
  }

  #onEngineEvent(data: unknown): void {
    const state = (data as { state?: RackState } | null)?.state
    if (!state || typeof state !== 'object' || typeof state.unavailable !== 'object') return
    for (const listener of this.#engineListeners) listener(state)
  }

  #failAll(err: Error): void {
    this.#closed = true
    if (!this.#gone.signal.aborted) this.#gone.abort(err)
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.#pending.clear()
  }
}
