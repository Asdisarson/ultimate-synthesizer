import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { TypedEmitter } from '../util/typed-emitter.js'
import { decodePacket } from './decode.js'
import { encodePacket } from './encode.js'
import { type DecodedPacket, isDecodedBundle, type OscPacket } from './types.js'

/** Who sent a datagram — the part of dgram's RemoteInfo that authentication checks. */
export type OscSender = Pick<RemoteInfo, 'address' | 'port'>

interface OscUdpEvents {
  message: (packet: DecodedPacket, rinfo: RemoteInfo) => void
  /** Socket errors, undecodable datagrams (OscDecodeError) and throwing message listeners. */
  error: (err: Error) => void
}

/** A datagram that is not valid OSC. Dropped, never fatal; `rinfo` says who sent it. */
export class OscDecodeError extends Error {
  constructor(
    readonly rinfo: RemoteInfo,
    cause: unknown,
  ) {
    super(`undecodable OSC packet from ${rinfo.address}:${rinfo.port}: ${errorMessage(cause)}`, {
      cause,
    })
    this.name = 'OscDecodeError'
  }
}

/**
 * The single UDP socket a session owns. Always bound to an EPHEMERAL local
 * port on loopback — never a well-known port (the predecessor bound 57120,
 * sclang's own default port, and could never have coexisted with sclang).
 *
 * Nothing that arrives on the socket can throw out of it: anything thrown in a
 * dgram callback is an uncaught exception that kills the Electron main process
 * or the MCP server. Bad datagrams, throwing listeners and socket errors all
 * go to 'error' — and are dropped if nobody subscribes.
 */
export class OscUdpPort extends TypedEmitter<OscUdpEvents> {
  #socket: Socket | null = null
  #port = 0

  async open(): Promise<void> {
    if (this.#socket) return
    const socket = createSocket('udp4')
    this.#socket = socket
    socket.on('message', (data, rinfo) => {
      let packet: DecodedPacket
      try {
        packet = decodePacket(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      } catch (err) {
        this.#report(new OscDecodeError(rinfo, err))
        return
      }
      this.#dispatch(packet, rinfo)
    })
    socket.on('error', (err) => this.#report(err))
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject)
        socket.bind(0, '127.0.0.1', () => {
          socket.off('error', reject)
          this.#port = socket.address().port
          resolve()
        })
      })
    } catch (err) {
      // A failed bind leaves no half-open port: a retry binds afresh.
      this.#socket = null
      this.#port = 0
      await new Promise<void>((resolve) => {
        try {
          socket.close(() => resolve())
        } catch {
          resolve()
        }
      })
      throw err
    }
  }

  get port(): number {
    if (this.#port === 0) throw new Error('socket not open')
    return this.#port
  }

  send(packet: OscPacket, to: { host?: string; port: number }): void {
    if (!this.#socket) throw new Error('socket not open')
    const encoded = encodePacket(packet)
    this.#socket.send(encoded, to.port, to.host ?? '127.0.0.1')
  }

  async close(): Promise<void> {
    const socket = this.#socket
    if (!socket) return
    this.#socket = null
    this.#port = 0
    await new Promise<void>((resolve) => socket.close(() => resolve()))
  }

  /**
   * Each listener in its own try/catch: one that throws can't starve the rest.
   * The catch must not throw itself, so it only touches strings fixed before
   * any listener ran (listeners share `packet` and may mutate it) and the
   * total errorMessage().
   */
  #dispatch(packet: DecodedPacket, rinfo: RemoteInfo): void {
    const what = isDecodedBundle(packet) ? 'a bundle' : packet.address
    for (const listener of this.listeners('message')) {
      try {
        listener(packet, rinfo)
      } catch (err) {
        this.#report(new Error(`listener threw on ${what}: ${errorMessage(err)}`, { cause: err }))
      }
    }
  }

  #report(err: Error): void {
    // Node throws an 'error' emit nobody listens to — from a socket callback, fatally.
    if (this.listenerCount('error') === 0) return
    try {
      this.emit('error', err)
    } catch {
      /* an error listener threw; nowhere left to report it */
    }
  }
}

/**
 * Total: never throws, whatever was thrown. A listener can throw a value whose
 * every description throws again (null prototype, throwing `message` getter,
 * Proxy traps), and this runs inside catch blocks on the dgram callback.
 */
function errorMessage(err: unknown): string {
  try {
    return err instanceof Error ? String(err.message) : String(err)
  } catch {
    return '<unprintable thrown value>'
  }
}
