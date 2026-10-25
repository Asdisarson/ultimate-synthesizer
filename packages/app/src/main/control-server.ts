import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type EngineResult,
  type EvalResult,
  type RecordingResult,
  removeLockfile,
  writeLockfile,
} from '@usyn/sc-core'
import {
  type ClockSettingsPatch,
  type ClockState,
  type EngineId,
  splitEngineParams,
} from '@usyn/sc-core/engines'
import {
  type ClockStatus,
  clockParamsSchema,
  clockStatus,
  DEFAULT_CONTROL_PORT,
  evalParamsSchema,
  helloSchema,
  type PerformSet,
  type PerformState,
  PROTOCOL_VERSION,
  performParamsSchema,
  postLogParamsSchema,
  recordParamsSchema,
  requestSchema,
  setParamsParamsSchema,
  setVolumeParamsSchema,
} from '@usyn/sc-core/protocol'
import { type WebSocket, WebSocketServer } from 'ws'
import { ZodError } from 'zod'
import type { AppUiState, CommandOrigin, IpcEvent } from '../shared/ipc-contract.js'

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
  /** One engine command, untrusted — the host's rack validates it. Ours are all `mcp`. */
  engine(cmd: unknown, origin: CommandOrigin): Promise<EngineResult>
  /** An engine's (default: the active one's) performance block and the transpose (50.7). */
  perform(engine?: EngineId): PerformState
  /** Patch a block and set the transpose; the host checks the set whole again. */
  setPerform(set: Omit<PerformSet, 'action'>): PerformState
  clockStatus(): ClockStatus
  setClock(patch: ClockSettingsPatch): ClockState
  tapClock(): ClockState
  on(event: 'event', listener: (event: IpcEvent) => void): unknown
}

/**
 * The host events WS clients receive. An allowlist, not a denylist: the 20 Hz
 * meter stream stays in the app (it would flood the MCP), and so does any kind
 * added later until it is listed here.
 */
const BROADCAST_KINDS: ReadonlySet<IpcEvent['kind']> = new Set([
  'post',
  'status',
  'state',
  'engine',
  'voices',
  // The active engine's performance block and transpose, on change (50.9). The
  // clock's beat events stay in the app (46.7): the MCP reads the clock on demand.
  'perform',
])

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
    // Set by a bad hello. The socket is closing, but frames already on the wire
    // still arrive — none of them may run.
    let rejected = false
    // The sources this client pressed live notes on (#58, `synth_note`): a client
    // that goes away sends no note-off, so they are released then (stuck-note safety).
    const noteSources = new Set<string>()
    ws.on('close', () => {
      for (const source of noteSources) {
        host.engine({ op: 'releaseSource', source }, 'mcp').catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err)
          console.error(`[usyn] could not release a gone WS client's '${source}' notes: ${reason}`)
        })
      }
      noteSources.clear()
    })
    ws.on('message', async (raw) => {
      if (rejected) return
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
          rejected = true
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
      const source = method === 'engine' ? noteOnSource(params) : null
      if (source !== null) noteSources.add(source)
      try {
        const result = await this.#dispatch(host, method, params)
        ws.send(JSON.stringify({ id, result }))
      } catch (err) {
        // Bad params on a known method are a bad request too, named like a malformed frame's.
        const error =
          err instanceof ZodError
            ? { code: 'EBADREQUEST', message: err.issues[0]?.message ?? 'malformed request' }
            : { code: 'EFAILED', message: err instanceof Error ? err.message : String(err) }
        ws.send(JSON.stringify({ id, error }))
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
        return this.#setParams(host, values)
      }
      case 'engine':
        return host.engine(withMcpPedal(params), 'mcp')
      case 'perform': {
        const request = performParamsSchema.parse(params)
        if (request.action === 'get') return host.perform(request.engine)
        const { action: _set, ...set } = request
        return host.setPerform(set)
      }
      case 'clock': {
        const request = clockParamsSchema.parse(params)
        if (request.action === 'get') return host.clockStatus()
        if (request.action === 'tap') return clockStatus(host.tapClock())
        const { action: _set, ...patch } = request
        return clockStatus(host.setClock(patch))
      }
      default:
        throw new Error(`unknown method ${method}`)
    }
  }

  /**
   * `masterVolumeDb` plus namespaced engine params (`fm.index`, D7). Every key
   * is validated before anything is applied — one bad key changes nothing —
   * and engine params go through the engine command, so the UI mirrors them
   * exactly as it mirrors its own knobs. Answers with what was stored (clamped).
   */
  async #setParams(
    host: ControlHost,
    values: Record<string, number>,
  ): Promise<{ applied: Record<string, number> }> {
    const { masterVolumeDb, ...engineValues } = values
    const byEngine = splitEngineParams(engineValues)
    const applied: Record<string, number> = {}
    if (masterVolumeDb !== undefined) {
      host.setVolume(masterVolumeDb)
      applied.masterVolumeDb = host.getState().masterVolumeDb
    }
    for (const [engine, engineParams] of Object.entries(byEngine) as [
      EngineId,
      Record<string, number>,
    ][]) {
      const { state } = await host.engine({ op: 'setParams', engine, params: engineParams }, 'mcp')
      for (const [id, value] of Object.entries(engineParams)) {
        applied[`${engine}.${id}`] = state.params[engine][id] ?? value
      }
    }
    return { applied }
  }

  #broadcast(event: IpcEvent): void {
    if (!BROADCAST_KINDS.has(event.kind)) return
    const frame = JSON.stringify({
      event: event.kind === 'state' ? 'stateChanged' : event.kind,
      data: event,
    })
    for (const client of this.#wss.clients) {
      if (client.readyState === client.OPEN) client.send(frame)
    }
  }
}

/** The source of a `noteOn` engine command (recorded before the host runs it), else null. */
function noteOnSource(params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const cmd = params as { op?: unknown; source?: unknown }
  return cmd.op === 'noteOn' && typeof cmd.source === 'string' ? cmd.source : null
}

/**
 * A WS client's `sustain` that names no source works the `mcp` pedal (#29):
 * else it would share the default pedal, which a MIDI pedal-up could lift.
 * Anything else goes to the rack as sent; the rack validates it.
 */
function withMcpPedal(params: unknown): unknown {
  if (typeof params !== 'object' || params === null) return params
  const cmd = params as { op?: unknown; source?: unknown }
  if (cmd.op !== 'sustain' || cmd.source !== undefined) return params
  return { ...cmd, source: 'mcp' }
}
