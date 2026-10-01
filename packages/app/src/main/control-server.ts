import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type EvalResult, type RecordingResult, removeLockfile, writeLockfile } from '@usyn/sc-core'
import {
  DEFAULT_CONTROL_PORT,
  evalParamsSchema,
  helloSchema,
  PROTOCOL_VERSION,
  postLogParamsSchema,
  recordParamsSchema,
  requestSchema,
  setParamsParamsSchema,
  setVolumeParamsSchema,
} from '@usyn/sc-core/protocol'
import { type WebSocket, WebSocketServer } from 'ws'
import type { AppUiState, IpcEvent } from '../shared/ipc-contract.js'

/** The narrow surface the control server needs — InstrumentHost satisfies it,
 * and tests drive the server with a fake. */
export interface ControlHost {
  getState(): AppUiState
  serverStatus(): unknown
  boot(): Promise<AppUiState>
  eval(code: string, timeoutMs?: number): Promise<EvalResult>
  stopAll(): Promise<void>
  setVolume(db: number): void
  record(seconds: number, name?: string): Promise<RecordingResult>
  postLog(lines: number): string[]
  on(event: 'event', listener: (event: IpcEvent) => void): unknown
}

/**
 * The WS server the MCP connects to — how Claude and the user end up holding
 * the same instrument. Local-only and locked down: binds 127.0.0.1, rejects
 * any upgrade without the lockfile token, and rejects any upgrade carrying an
 * Origin header (a browser tab can open localhost WebSockets; a random web
 * page must not be able to play the synth).
 */
export class ControlServer {
  #wss: WebSocketServer
  #runDir: string
  readonly token: string
  readonly port: number

  private constructor(wss: WebSocketServer, token: string, port: number, runDir: string) {
    this.#wss = wss
    this.token = token
    this.port = port
    this.#runDir = runDir
  }

  /**
   * `port` is the one to try first: the user's instance tries the well-known
   * DEFAULT_CONTROL_PORT and falls back to an ephemeral one; 0 (a hermetic
   * instance) listens ephemeral-only, leaving the well-known port to the user.
   */
  static async start(
    host: ControlHost,
    runDir: string,
    port: number = DEFAULT_CONTROL_PORT,
  ): Promise<ControlServer> {
    const token = randomUUID()
    const verifyClient = (info: { origin?: string; req: IncomingMessage }): boolean => {
      if (info.origin) return false
      return info.req.headers['x-usyn-token'] === token
    }

    const listen = (listenPort: number): Promise<WebSocketServer> =>
      new Promise((resolve, reject) => {
        const wss = new WebSocketServer({ host: '127.0.0.1', port: listenPort, verifyClient })
        wss.once('listening', () => resolve(wss))
        wss.once('error', reject)
      })

    let wss: WebSocketServer
    try {
      wss = await listen(port)
    } catch (err) {
      if (port === 0) throw err
      wss = await listen(0) // the lockfile is the source of truth, not the well-known port
    }
    const bound = (wss.address() as AddressInfo).port

    const server = new ControlServer(wss, token, bound, runDir)
    wss.on('connection', (ws) => server.#onConnection(ws, host))
    host.on('event', (event) => server.#broadcast(event))

    await writeLockfile(runDir, {
      pid: process.pid,
      port: bound,
      token,
      startedAt: new Date().toISOString(),
      version: PROTOCOL_VERSION,
    })
    return server
  }

  async close(): Promise<void> {
    await removeLockfile(this.#runDir)
    for (const client of this.#wss.clients) client.terminate()
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()))
  }

  #onConnection(ws: WebSocket, host: ControlHost): void {
    ws.on('message', async (raw) => {
      let frame: unknown
      try {
        frame = JSON.parse(String(raw))
      } catch {
        return
      }
      if (typeof frame === 'object' && frame !== null && 'type' in frame) {
        // hello — token auth already happened at the upgrade; enforce protocol version here
        const hello = helloSchema.safeParse(frame)
        if (!hello.success || hello.data.version !== PROTOCOL_VERSION) {
          ws.close(1002, `protocol version mismatch (server speaks v${PROTOCOL_VERSION})`)
        }
        return
      }
      const parsed = requestSchema.safeParse(frame)
      if (!parsed.success) {
        // Never drop silently — a hanging client waits its full timeout otherwise.
        const id = (frame as { id?: unknown }).id
        if (typeof id === 'number') {
          ws.send(
            JSON.stringify({
              id,
              error: {
                code: 'EBADREQUEST',
                message: parsed.error.issues[0]?.message ?? 'malformed request',
              },
            }),
          )
        }
        return
      }
      const { id, method, params } = parsed.data
      try {
        const result = await this.#dispatch(host, method, params)
        ws.send(JSON.stringify({ id, result }))
      } catch (err) {
        ws.send(
          JSON.stringify({
            id,
            error: { code: 'EFAILED', message: err instanceof Error ? err.message : String(err) },
          }),
        )
      }
    })
  }

  async #dispatch(host: ControlHost, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'status':
        return { ...host.getState(), server: host.serverStatus() }
      case 'boot':
        return host.boot()
      case 'eval': {
        const { code, timeoutMs } = evalParamsSchema.parse(params)
        return host.eval(code, timeoutMs)
      }
      case 'stopAll':
        await host.stopAll()
        return { stopped: true }
      case 'setVolume': {
        const { db } = setVolumeParamsSchema.parse(params)
        host.setVolume(db)
        return { masterVolumeDb: db }
      }
      case 'record': {
        const { seconds, name } = recordParamsSchema.parse(params)
        return host.record(seconds, name)
      }
      case 'postLog': {
        const { lines } = postLogParamsSchema.parse(params)
        return host.postLog(lines ?? 100)
      }
      case 'getState':
        return host.getState()
      case 'setParams': {
        const { params: values } = setParamsParamsSchema.parse(params)
        for (const [key, value] of Object.entries(values)) {
          if (key === 'masterVolumeDb') {
            host.setVolume(value)
          } else {
            throw new Error(`unknown param '${key}' (Phase 1 params: masterVolumeDb)`)
          }
        }
        return { applied: values }
      }
      default:
        throw new Error(`unknown method ${method}`)
    }
  }

  #broadcast(event: IpcEvent): void {
    const frame = JSON.stringify({
      event: event.kind === 'state' ? 'stateChanged' : event.kind,
      data: event,
    })
    for (const client of this.#wss.clients) {
      if (client.readyState === client.OPEN) client.send(frame)
    }
  }
}
