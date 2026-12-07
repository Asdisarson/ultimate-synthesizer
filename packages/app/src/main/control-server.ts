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
  isPedalOp,
  PEDAL_OPS,
  type PedalOp,
  splitEngineParams,
} from '@usyn/sc-core/engines'
import {
  type BenchCommand,
  type BenchResult,
  benchCommandSchema,
  type ClockStatus,
  clockParamsSchema,
  clockStatus,
  DEFAULT_CONTROL_PORT,
  evalParamsSchema,
  helloSchema,
  type MixParams,
  type MixState,
  type ModParams,
  type ModState,
  mixParamsSchema,
  modParamsSchema,
  type PerformSet,
  type PerformState,
  PROTOCOL_VERSION,
  performParamsSchema,
  postLogParamsSchema,
  recordParamsSchema,
  requestSchema,
  type SeqParams,
  type SeqState,
  seqParamsSchema,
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
  /** The mix request (#95), checked here; the host's rack checks it whole again. */
  mix(request: MixParams): MixState
  /** The modulation request (#95), likewise. */
  mod(request: ModParams): ModState
  /** The sequencer request (#136), checked here; the rack checks it whole again. */
  seq(request: SeqParams): Promise<SeqState>
  /** One Bench command (#233), checked here; the Bench checks ids and ranges. */
  bench(command: BenchCommand): Promise<BenchResult>
  on(event: 'event', listener: (event: IpcEvent) => void): unknown
}

/**
 * The engine ops only the window may send, the hardware setup's: MIDI learn and the
 * controllers it reads (#93, 75.8), and the velocity curve MIDI notes play through (#168).
 */
const HARDWARE_ONLY_OPS: ReadonlySet<string> = new Set(['cc', 'learn', 'unlearn', 'velocityCurve'])

/**
 * The host events WS clients receive. An allowlist, not a denylist: the 20 Hz
 * meter stream stays in the app (it would flood the MCP), and so does any kind
 * added later until it is listed here.
 */
/** The largest frame a client may send: an eval's code is the biggest, far under this. */
const MAX_MESSAGE_BYTES = 1024 * 1024

const BROADCAST_KINDS: ReadonlySet<IpcEvent['kind']> = new Set([
  'post',
  'status',
  'state',
  'engine',
  'voices',
  // The active engine's performance block and transpose, on change (50.9). The
  // clock's beat events stay in the app (46.7): the MCP reads the clock on demand.
  'perform',
  // The mix and the modulation, each on change (#95).
  'mix',
  'mod',
  // The sequencer's transport and pattern, on change; never a step or a beat (#136).
  'seq',
  // The Bench's patch, on change (#233).
  'bench',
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
        const wss = new WebSocketServer({
          host: '127.0.0.1',
          port: listenPort,
          verifyClient,
          maxPayload: MAX_MESSAGE_BYTES,
        })
        wss.once('listening', () => {
          wss.off('error', reject)
          // From here on a server error is logged, never thrown in main.
          wss.on('error', (err) => console.error(`[usyn] the control server: ${err.message}`))
          resolve(wss)
        })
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
    // What this client pressed (#58, #62): a client that goes away sends no
    // note-off, so its keys still held are released then, one note-off each,
    // and a pedal it left down goes up — never a whole source, which another
    // client (every MCP server plays as `mcp`) or the user may hold too.
    const pressed = new PressedByClient()
    // A bad frame (not UTF-8, over the size cap) is an 'error' on the socket: with no
    // listener it would throw in main. The socket goes; its 'close' releases its notes.
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      for (const cmd of pressed.releases()) {
        host.engine(cmd, 'mcp').catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err)
          console.error(
            `[usyn] could not release a gone WS client's '${cmd.source}' ${cmd.op}: ${reason}`,
          )
        })
      }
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
        const id = (frame as { id?: unknown } | null)?.id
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
      const { id, method } = parsed.data
      const params = method === 'engine' ? withMcpPedal(parsed.data.params) : parsed.data.params
      // Recorded before the host runs it: a close while it runs still releases it.
      const settle = method === 'engine' ? pressed.sending(params) : null
      try {
        const result = await this.#dispatch(host, method, params)
        settle?.(true)
        ws.send(JSON.stringify({ id, result }))
      } catch (err) {
        settle?.(false)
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
      case 'engine': {
        // MIDI learn belongs to the hardware (75.8): the window alone arms a knob,
        // drops a mapping or feeds a controller in. Not over this channel.
        const op = (params as { op?: unknown } | null | undefined)?.op
        if (typeof op === 'string' && HARDWARE_ONLY_OPS.has(op)) {
          throw new Error(
            `engine op '${op}' is the window's alone (MIDI learn and the velocity curve are not exposed here)`,
          )
        }
        return host.engine(params, 'mcp')
      }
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
      case 'mix':
        return host.mix(mixParamsSchema.parse(params))
      case 'mod':
        return host.mod(modParamsSchema.parse(params))
      case 'seq':
        return host.seq(seqParamsSchema.parse(params))
      case 'bench':
        return host.bench(benchCommandSchema.parse(params))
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
    // The live pattern is the window's; the MCP reads one on demand with `synth_seq` (#136).
    let data = event
    if (event.kind === 'seq') {
      const { pattern: _pattern, ...sequencer } = event.sequencer
      data = { ...event, sequencer }
    }
    const frame = JSON.stringify({
      event: event.kind === 'state' ? 'stateChanged' : event.kind,
      data,
    })
    for (const client of this.#wss.clients) {
      if (client.readyState === client.OPEN) client.send(frame)
    }
  }
}

type ReleaseCommand =
  | { readonly op: 'noteOff'; readonly note: number; readonly source: string }
  | { readonly op: 'pad'; readonly degree: number; readonly on: false; readonly source: string }
  | { readonly op: PedalOp; readonly on: false; readonly source: string }

/**
 * One WS client's keys and chord pads (#164) still held and pedals still down,
 * from the engine commands it sent (#62). A note-on or pedal-down counts from when it is sent
 * (a close while it runs still lets it go) and is forgotten if the host
 * refuses it; a note-off, pedal-up or releaseSource counts once it succeeded,
 * and allNotesOff forgets everything.
 */
class PressedByClient {
  /** `note|source` → the key. */
  readonly #keys = new Map<string, { readonly note: number; readonly source: string }>()
  /** `degree|source` → the pad. */
  readonly #pads = new Map<string, { readonly degree: number; readonly source: string }>()
  readonly #pedals: Record<PedalOp, Set<string>> = {
    sustain: new Set(),
    sostenuto: new Set(),
    soft: new Set(),
  }

  /** `params` is about to run: returns what to do once it has (true = it succeeded). */
  sending(params: unknown): (ok: boolean) => void {
    const cmd = engineCommand(params)
    if (cmd === null) return () => {}
    const { op, note, degree, on, source } = cmd
    if (op === 'noteOn' && typeof note === 'number' && typeof source === 'string') {
      const id = `${note}|${source}`
      if (this.#keys.has(id)) return () => {}
      this.#keys.set(id, { note, source })
      return (ok) => {
        if (!ok) this.#keys.delete(id)
      }
    }
    if (op === 'pad' && on === true && typeof degree === 'number' && typeof source === 'string') {
      const id = `${degree}|${source}`
      if (this.#pads.has(id)) return () => {}
      this.#pads.set(id, { degree, source })
      return (ok) => {
        if (!ok) this.#pads.delete(id)
      }
    }
    if (isPedalOp(op) && on === true && typeof source === 'string') {
      const pedals = this.#pedals[op]
      if (pedals.has(source)) return () => {}
      pedals.add(source)
      return (ok) => {
        if (!ok) pedals.delete(source)
      }
    }
    return (ok) => {
      if (!ok) return
      if (op === 'noteOff' && typeof note === 'number' && typeof source === 'string') {
        this.#keys.delete(`${note}|${source}`)
      } else if (op === 'pad' && on === false && typeof source === 'string') {
        this.#pads.delete(`${degree}|${source}`)
      } else if (isPedalOp(op) && on === false && typeof source === 'string') {
        this.#pedals[op].delete(source)
      } else if (op === 'releaseSource' && typeof source === 'string') {
        for (const [id, key] of this.#keys) if (key.source === source) this.#keys.delete(id)
        for (const [id, pad] of this.#pads) if (pad.source === source) this.#pads.delete(id)
        for (const pedal of PEDAL_OPS) this.#pedals[pedal].delete(source)
      } else if (op === 'allNotesOff') {
        this.#keys.clear()
        this.#pads.clear()
        for (const pedal of PEDAL_OPS) this.#pedals[pedal].clear()
      }
    }
  }

  /** What lets go of it all — note-offs first, then the pads, then the pedals — and forget it. */
  releases(): ReleaseCommand[] {
    const commands: ReleaseCommand[] = [
      ...[...this.#keys.values()].map(
        ({ note, source }): ReleaseCommand => ({ op: 'noteOff', note, source }),
      ),
      ...[...this.#pads.values()].map(
        ({ degree, source }): ReleaseCommand => ({ op: 'pad', degree, on: false, source }),
      ),
      ...PEDAL_OPS.flatMap((op) =>
        [...this.#pedals[op]].map((source): ReleaseCommand => ({ op, on: false, source })),
      ),
    ]
    this.#keys.clear()
    this.#pads.clear()
    for (const op of PEDAL_OPS) this.#pedals[op].clear()
    return commands
  }
}

/** An engine command's fields, unvalidated (the rack validates it), or null if it is not an object. */
function engineCommand(
  params: unknown,
): { op?: unknown; note?: unknown; degree?: unknown; on?: unknown; source?: unknown } | null {
  return typeof params === 'object' && params !== null ? params : null
}

/**
 * A WS client's pedal (`sustain`, and since #169 `sostenuto` and `soft`) that
 * names no source works the `mcp` pedal (#29): else it would share the
 * default pedal, which a MIDI pedal-up could lift. Anything else goes to the
 * rack as sent; the rack validates it.
 */
function withMcpPedal(params: unknown): unknown {
  if (typeof params !== 'object' || params === null) return params
  const cmd = params as { op?: unknown; source?: unknown }
  if (!isPedalOp(cmd.op) || cmd.source !== undefined) return params
  return { ...cmd, source: 'mcp' }
}
