import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { type WebSocket, WebSocketServer } from 'ws'
import { ZodError } from 'zod'
import type { SequencedEvent } from '../../shared/ipc-contract.js'
import { projectEvent } from '../../shared/surface-policy.js'
import type { SurfaceDeviceInfo, SurfaceDevices } from './surface-devices.js'
import { type SurfaceDispatch, SurfaceRefusal } from './surface-dispatch.js'

/** The surface's one port: a stable origin for the cookie and the bookmark. Never ephemeral. */
export const SURFACE_PORT = 47111
/** The cookie that says which remembered browser this is. */
export const SURFACE_COOKIE = 'usyn_surface'
/** The page's socket. */
export const SURFACE_SOCKET_PATH = '/socket'
/** Where a pairing ends: the one request that sets the cookie. */
export const SURFACE_CLAIM_PATH = '/pair/claim'

/** How long a pairing waits for "They match" on the Mac, a ticket for its claim, an unpaired socket for anything. */
export const PAIRING_TIMEOUT_MS = 60_000
/** Above this much unsent data a socket's meter frames are dropped (the latest wins). */
export const METER_DROP_BYTES = 64 * 1024
/** Above this much it is closed: the page reconnects and mirrors again from a snapshot. */
export const BACKLOG_CLOSE_BYTES = 1024 * 1024
/** The largest request a page may send: a mix or mod set is a few KiB. */
const MAX_MESSAGE_BYTES = 64 * 1024
const MAX_CLAIM_BYTES = 1024
const MAX_CONNECTIONS = 32
/** Browsers the Mac does not know yet: one pairs, a few more may wait to be told "busy". */
const MAX_UNPAIRED = 8
const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60

/**
 * Close codes. The page (`renderer/src/surface/surface-link.ts`) reads CLOSE_OFF and
 * keeps its own copy of it, of the two paths and of BEAT_MS: `surface-link.test.ts`
 * holds the copies equal.
 */
export const CLOSE_FORGOTTEN = 4401
export const CLOSE_BACKLOG = 4408
export const CLOSE_PAIRING_OVER = 4403
/** The Mac turned the surface off (the app quit): the page says so. */
export const CLOSE_OFF = 4410

/** How often a connected page hears from the Mac; a page that hears nothing for three of these looks again. */
export const BEAT_MS = 2000
/** How long `close` waits for its goodbye to reach the pages before cutting them. */
const GOODBYE_MS = 500

/** One file the surface serves: the bytes and a fixed content type. */
export interface SurfaceFile {
  readonly body: Buffer
  readonly type: string
}

/** A browser asking to be remembered: the Mac's notice shows the code and answers. */
export interface PairingRequest {
  /** Four digits, shown on both screens. */
  readonly code: string
  /** "They match": the browser is remembered and connects. */
  approve(): void
  deny(): void
}

export interface SurfaceServerOptions {
  /** The one IPv4 address to listen on: the cable's. Never `0.0.0.0`. */
  readonly address: string
  readonly port?: number
  /** Names the page may be opened by besides the address: the Mac's `.local` name. */
  readonly hostNames: readonly string[]
  /** Exact path → file, enumerated once; nothing is read from disk per request. */
  readonly files: ReadonlyMap<string, SurfaceFile>
  /** The page a bare `/` answers with. */
  readonly indexPath: string
  readonly dispatch: SurfaceDispatch
  readonly events: { subscribe(listener: (event: SequencedEvent) => void): () => void }
  readonly devices: SurfaceDevices
  /** The plugged-in iPad, for the record a pairing creates. */
  readonly usbSerial: string | null
  readonly deviceName: string
  /** "Always for this iPad", as the notice's checkbox stands when a pairing is approved. */
  readonly always: () => boolean
  /** A pairing started (the request) or ended (null). */
  readonly onPairing: (request: PairingRequest | null) => void
  /** How many remembered browsers are connected now. */
  readonly onConnections?: (count: number) => void
  readonly log?: (line: string) => void
}

interface Pending {
  readonly socket: WebSocket
  readonly code: string
  /** Set once the Mac approved: the page claims its cookie with it, once. */
  ticket: string | null
  readonly timer: NodeJS.Timeout
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return null
}

/**
 * The control surface's own server (#98): the instrument's page and its socket,
 * for a wired iPad. Separate from `ControlServer`, which stays the MCP's
 * (127.0.0.1, header token, any `Origin` refused).
 *
 * - It listens on one address, the cable's, and only while the surface is on:
 *   off is no listener, not a listener that refuses.
 * - Every request's `Host` must be the address or an allowed name, with the
 *   port; an `Origin`, when sent, must be that same origin, and the socket and
 *   the claim require one. That stops other sites' pages and DNS rebinding.
 * - A browser is known by an HttpOnly cookie whose hash is on file
 *   (`SurfaceDevices`). An unknown one gets a pairing-only socket: no snapshot,
 *   no events, one request ("pair") that puts a 4-digit code on both screens.
 * - A remembered browser's calls go through `SurfaceDispatch` (the policy),
 *   and it hears only what `projectEvent` lets cross.
 * Plain http and ws: the link is a cable between two of the user's machines.
 */
export class SurfaceServer {
  readonly #opts: SurfaceServerOptions
  /** The port asked for; after `start`, the one bound (the same, unless a test asked for 0). */
  #port: number
  readonly #http: Server
  readonly #wss: WebSocketServer
  /** Remembered browsers' sockets, with the device each belongs to. */
  readonly #sockets = new Map<WebSocket, string>()
  readonly #unpaired = new Set<WebSocket>()
  #pending: Pending | null = null
  #unsubscribe: (() => void) | null = null
  #beat: NodeJS.Timeout | null = null
  /** The sockets that answered the last ping. */
  readonly #alive = new WeakSet<WebSocket>()
  #closed = false

  private constructor(opts: SurfaceServerOptions) {
    this.#opts = opts
    this.#port = opts.port ?? SURFACE_PORT
    this.#http = createServer((req, res) => this.#onRequest(req, res))
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES })
    this.#http.on('upgrade', (req, socket, head) => this.#onUpgrade(req, socket, head))
    // A browser that never finishes its headers must not hold a connection open.
    this.#http.headersTimeout = 10_000
    this.#http.requestTimeout = 10_000
    // One iPad, a few sockets and asset requests: nothing needs more.
    this.#http.maxConnections = MAX_CONNECTIONS
  }

  /** Listen on the cable's address. Rejects when the port is taken: never another port. */
  static async start(opts: SurfaceServerOptions): Promise<SurfaceServer> {
    if (opts.address === '0.0.0.0' || opts.address === '::' || opts.address === '') {
      throw new Error('the surface server listens on one address, never all of them')
    }
    const server = new SurfaceServer(opts)
    await new Promise<void>((resolve, reject) => {
      server.#http.once('error', reject)
      server.#http.listen(server.#port, opts.address, () => {
        server.#http.off('error', reject)
        // From here on a server error (no descriptors left on accept) is logged, never thrown.
        server.#http.on('error', (err) => server.#log(`the surface server: ${err.message}`))
        server.#port = (server.#http.address() as AddressInfo).port
        resolve()
      })
    })
    server.#unsubscribe = opts.events.subscribe((event) => server.#broadcast(event))
    // A keepalive, both ways: a pulled cable closes nothing, so the page counts
    // these frames, and a page that stopped answering pings is cut here.
    server.#beat = setInterval(() => server.#onBeat(), BEAT_MS)
    server.#beat.unref()
    server.#log(`the control surface is on at http://${opts.address}:${server.#port}`)
    return server
  }

  get address(): string {
    return this.#opts.address
  }

  get port(): number {
    return this.#port
  }

  /** The address to bookmark on the iPad: the first allowed name, else the IP. */
  get url(): string {
    return `http://${this.#opts.hostNames[0] ?? this.#opts.address}:${this.#port}/`
  }

  get connections(): number {
    return this.#sockets.size
  }

  /** A device was forgotten in Settings: its sockets close at once. */
  forget(deviceId: string): void {
    for (const [socket, id] of this.#sockets) {
      if (id === deviceId) socket.close(CLOSE_FORGOTTEN, 'forgotten')
    }
  }

  /** Off: every socket closed, the pairing dropped, the port given back. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#unsubscribe?.()
    this.#endPairing()
    if (this.#beat) clearInterval(this.#beat)
    const sockets = [...this.#sockets.keys(), ...this.#unpaired]
    // Say why first, so the pages show "The Mac app is closed" and not "Looking for the Mac".
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            const cut = setTimeout(() => {
              socket.terminate()
              resolve()
            }, GOODBYE_MS)
            socket.once('close', () => {
              clearTimeout(cut)
              resolve()
            })
            socket.close(CLOSE_OFF, 'off')
          }),
      ),
    )
    this.#wss.close()
    this.#http.closeAllConnections()
    await new Promise<void>((resolve) => this.#http.close(() => resolve()))
    this.#log('the control surface is off')
  }

  /**
   * What a failed call tells the page. A refusal says what was refused; a bad
   * request says so; anything else is the host's own error, whose text may
   * carry a path on the Mac, so it goes to the log and the page hears "failed".
   */
  #errorText(channel: unknown, err: unknown): string {
    if (err instanceof SurfaceRefusal) {
      // A remembered page asking for what it may not have is worth a line (never its arguments).
      this.#log(`refused a surface call: ${err.message}`)
      return err.message
    }
    if (err instanceof ZodError) return 'invalid arguments'
    this.#log(
      `a surface call failed (${String(channel)}): ${err instanceof Error ? err.message : err}`,
    )
    return 'failed'
  }

  #onBeat(): void {
    for (const socket of this.#sockets.keys()) {
      if (!this.#alive.has(socket)) {
        socket.terminate()
        continue
      }
      this.#alive.delete(socket)
      socket.ping()
      this.#send(socket, { beat: 1 })
    }
    // A page waiting for "They match" hears the Mac too, or it would give up mid-pairing.
    for (const socket of this.#unpaired) this.#send(socket, { beat: 1 })
  }

  #log(line: string): void {
    ;(this.#opts.log ?? console.error)(`[usyn] ${line}`)
  }

  /** `borg` from `borg.local`; null when the Mac has no local name. */
  #macName(): string | null {
    return this.#opts.hostNames[0]?.replace(/\.local$/, '') ?? null
  }

  /** The `host:port` values a request may name. */
  #allowedHosts(): string[] {
    return [this.#opts.address, ...this.#opts.hostNames].map(
      (host) => `${host.toLowerCase()}:${this.#port}`,
    )
  }

  /**
   * The request's own origin when it may be served, else null. `Host` must be
   * an allowed `host:port`; the connection must have arrived on our address;
   * an `Origin` must be `http://` + that same host, and is required where
   * `needOrigin` (the socket, the claim: a browser always sends it there).
   */
  #originOf(req: IncomingMessage, needOrigin: boolean): string | null {
    if (req.socket.localAddress !== this.#opts.address) return null
    const host = req.headers.host?.toLowerCase()
    if (!host || !this.#allowedHosts().includes(host)) return null
    const origin = req.headers.origin
    if (origin === undefined) return needOrigin ? null : `http://${host}`
    return origin.toLowerCase() === `http://${host}` ? `http://${host}` : null
  }

  #securityHeaders(origin: string): Record<string, string> {
    const ws = origin.replace(/^http:/, 'ws:')
    return {
      // `ws:` is listed by name: 'self' does not cover it in every browser.
      'Content-Security-Policy': `default-src 'self'; connect-src 'self' ${ws}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    }
  }

  #onRequest(req: IncomingMessage, res: ServerResponse): void {
    const isClaim = req.method === 'POST' && req.url === SURFACE_CLAIM_PATH
    const origin = this.#closed ? null : this.#originOf(req, isClaim)
    if (!origin) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden')
      return
    }
    if (isClaim) {
      this.#onClaim(req, res, origin)
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    // The exact path only: no query, no decoding, no joining with a directory.
    const path = req.url === '/' ? this.#opts.indexPath : req.url
    const file = path ? this.#opts.files.get(path) : undefined
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found')
      return
    }
    res.writeHead(200, {
      ...this.#securityHeaders(origin),
      'Content-Type': file.type,
      'Content-Length': file.body.length,
    })
    res.end(req.method === 'HEAD' ? undefined : file.body)
  }

  /** The end of a pairing: the approved page trades its ticket for the cookie. */
  #onClaim(req: IncomingMessage, res: ServerResponse, origin: string): void {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      if (size > MAX_CLAIM_BYTES) return
      size += chunk.length
      if (size <= MAX_CLAIM_BYTES) chunks.push(chunk)
      // Too large: answered at once, and the rest is not read.
      else
        res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' }).end('too large')
    })
    req.on('end', () => {
      if (size > MAX_CLAIM_BYTES) return
      let ticket: unknown
      try {
        ticket = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ticket?: unknown }).ticket
      } catch {
        ticket = undefined
      }
      const pending = this.#pending
      if (
        typeof ticket !== 'string' ||
        !pending?.ticket ||
        !sameText(ticket, pending.ticket) ||
        pending.socket.readyState !== pending.socket.OPEN
      ) {
        res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden')
        return
      }
      // Single use: the pairing is over before the cookie is written.
      this.#endPairing()
      const { device, token, replaced } = this.#opts.devices.add({
        name: this.#opts.deviceName,
        usbSerial: this.#opts.usbSerial,
        always: this.#opts.always(),
      })
      this.#log(`paired '${device.name}' as a control surface`)
      // The record this one replaced (the same iPad, an older cookie) opens nothing now.
      for (const id of replaced) this.forget(id)
      res.writeHead(204, {
        ...this.#securityHeaders(origin),
        // Host-only (no Domain). Not `Secure`: the link is plain http.
        'Set-Cookie': `${SURFACE_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}`,
      })
      res.end()
      // The page reconnects with the cookie; its pairing socket is done.
      pending.socket.close(CLOSE_PAIRING_OVER, 'paired')
    })
  }

  #onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Node hands the raw socket over with no error listener: a reset must not throw in main.
    socket.on('error', () => socket.destroy())
    if (this.#closed || req.url !== SURFACE_SOCKET_PATH || !this.#originOf(req, true)) {
      this.#log(
        `refused a socket from ${req.socket.remoteAddress ?? 'an unknown address'} (path, Host or Origin)`,
      )
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const device = this.#opts.devices.verify(cookieValue(req.headers.cookie, SURFACE_COOKIE))
    if (!device && this.#unpaired.size >= MAX_UNPAIRED) {
      this.#log('too many browsers are waiting to pair; one more was turned away')
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      if (device) this.#onDevice(ws, device)
      else this.#onUnpaired(ws)
    })
  }

  #send(socket: WebSocket, message: unknown): void {
    if (socket.readyState !== socket.OPEN) return
    // A page that asks and never reads is cut before its answers pile up in main.
    if (socket.bufferedAmount > BACKLOG_CLOSE_BYTES) {
      this.#log('a surface stopped reading; its socket is closed and it will connect again')
      socket.close(CLOSE_BACKLOG, 'backlog')
      return
    }
    try {
      socket.send(JSON.stringify(message))
    } catch (err) {
      this.#log(`could not send to a surface: ${err instanceof Error ? err.message : err}`)
      socket.terminate()
    }
  }

  /** A remembered browser: calls through the policy, and the events it may hear. */
  #onDevice(socket: WebSocket, device: SurfaceDeviceInfo): void {
    this.#sockets.set(socket, device.id)
    this.#alive.add(socket)
    socket.on('pong', () => this.#alive.add(socket))
    this.#opts.devices.seen(device.id)
    this.#log(`'${device.name}' connected as a control surface`)
    this.#opts.onConnections?.(this.#sockets.size)
    // The Mac's name, for the page's "Connected to …" note.
    this.#send(socket, { hello: { paired: true, mac: this.#macName() } })
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      let id: unknown
      let channel: unknown
      let args: unknown
      try {
        ;({ id, channel, args } = JSON.parse(data.toString()) as Record<string, unknown>)
      } catch {
        return
      }
      if (typeof id !== 'number') return
      this.#opts.dispatch(channel, Array.isArray(args) ? args : []).then(
        (result) => this.#send(socket, { id, ok: true, result }),
        (err: unknown) =>
          this.#send(socket, { id, ok: false, error: this.#errorText(channel, err) }),
      )
    })
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      this.#sockets.delete(socket)
      this.#log(`'${device.name}' disconnected`)
      this.#opts.onConnections?.(this.#sockets.size)
    })
  }

  /**
   * A browser without a remembered cookie: it may ask to pair, and nothing
   * else. No snapshot, no events, and gone after PAIRING_TIMEOUT_MS.
   */
  #onUnpaired(socket: WebSocket): void {
    this.#unpaired.add(socket)
    const idle = setTimeout(() => socket.close(CLOSE_PAIRING_OVER, 'timeout'), PAIRING_TIMEOUT_MS)
    this.#send(socket, { hello: { paired: false } })
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      let pair: unknown
      try {
        ;({ pair } = JSON.parse(data.toString()) as Record<string, unknown>)
      } catch {
        return
      }
      if (pair !== true || this.#pending?.socket === socket) return
      // One pairing at a time: a second asker is told so, and changes nothing.
      if (this.#pending) {
        this.#send(socket, { unpaired: 'busy' })
        return
      }
      // The pairing's own deadline takes over from here.
      clearTimeout(idle)
      this.#startPairing(socket)
    })
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(idle)
      this.#unpaired.delete(socket)
      if (this.#pending?.socket === socket) this.#endPairing()
    })
  }

  #startPairing(socket: WebSocket): void {
    if (this.#closed) return
    const code = String(randomInt(0, 10_000)).padStart(4, '0')
    const pending: Pending = {
      socket,
      code,
      ticket: null,
      timer: setTimeout(() => {
        if (this.#pending !== pending) return
        this.#log('a pairing was not answered in time; denied')
        this.#deny(pending)
      }, PAIRING_TIMEOUT_MS),
    }
    this.#pending = pending
    // The code itself stays off the log: it is on the two screens, nowhere else.
    this.#log('a browser asks to pair as a control surface')
    this.#send(socket, { pairing: { code } })
    this.#opts.onPairing({
      code,
      approve: () => {
        if (this.#pending !== pending || pending.ticket) return
        pending.ticket = randomBytes(32).toString('base64url')
        this.#log('the pairing was approved on the Mac')
        this.#send(socket, { claim: { ticket: pending.ticket } })
      },
      deny: () => {
        if (this.#pending !== pending) return
        this.#log('the pairing was denied on the Mac')
        this.#deny(pending)
      },
    })
  }

  #deny(pending: Pending): void {
    this.#send(pending.socket, { unpaired: 'denied' })
    pending.socket.close(CLOSE_PAIRING_OVER, 'denied')
    this.#endPairing()
  }

  #endPairing(): void {
    const pending = this.#pending
    if (!pending) return
    clearTimeout(pending.timer)
    this.#pending = null
    this.#opts.onPairing(null)
  }

  #broadcast(event: SequencedEvent): void {
    if (this.#sockets.size === 0) return
    const projected = projectEvent(event)
    if (!projected) return
    const frame = JSON.stringify({ event: projected })
    for (const socket of this.#sockets.keys()) {
      if (socket.readyState !== socket.OPEN) continue
      const backlog = socket.bufferedAmount
      // A state-bearing event is never dropped: past the cap the socket closes,
      // and the page mirrors again from a snapshot.
      if (backlog > BACKLOG_CLOSE_BYTES) {
        this.#log('a surface stopped reading; its socket is closed and it will connect again')
        socket.close(CLOSE_BACKLOG, 'backlog')
      } else if (event.kind === 'meter' && backlog > METER_DROP_BYTES) continue
      else socket.send(frame)
    }
  }
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
}

/** The fixed content type for a file name; undefined for one the surface does not serve. */
export function surfaceContentType(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? undefined : CONTENT_TYPES[name.slice(dot).toLowerCase()]
}
