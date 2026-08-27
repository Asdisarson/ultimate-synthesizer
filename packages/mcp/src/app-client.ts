import type { ControlLockfile, EvalResult, RecordingResult } from '@usyn/sc-core'
import {
  appStateSchema,
  PROTOCOL_VERSION,
  responseSchema,
  serverFrameSchema,
} from '@usyn/sc-core/protocol'
import WebSocket from 'ws'
import type { Backend } from './backend.js'

const CONNECT_TIMEOUT_MS = 3000
const REQUEST_TIMEOUT_MS = 90_000

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * WS client to the running app's control server: token-authenticated hello,
 * then JSON-RPC-ish request/response. Events are consumed only to keep the
 * connection warm — the MCP reads state on demand.
 */
export class AppClient implements Backend {
  readonly mode = 'app' as const
  #ws: WebSocket
  #nextId = 1
  #pending = new Map<number, PendingRequest>()
  #closed = false

  private constructor(ws: WebSocket) {
    this.#ws = ws
    ws.on('message', (data) => this.#onMessage(String(data)))
    ws.on('close', () => this.#failAll(new Error('app connection closed')))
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

  get open(): boolean {
    return !this.#closed && this.#ws.readyState === WebSocket.OPEN
  }

  close(): void {
    this.#closed = true
    this.#ws.close()
  }

  request(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!this.open) return Promise.reject(new Error('app connection is not open'))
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

  async setParams(params: Record<string, number>): Promise<void> {
    await this.request('setParams', { params })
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
    if ('event' in parsed.data) return // events keep the socket warm; state is read on demand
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

  #failAll(err: Error): void {
    this.#closed = true
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.#pending.clear()
  }
}
