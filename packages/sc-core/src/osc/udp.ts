import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { TypedEmitter } from '../util/typed-emitter.js'
import { decodePacket } from './decode.js'
import { encodePacket } from './encode.js'
import type { DecodedPacket, OscPacket } from './types.js'

interface OscUdpEvents {
  message: (packet: DecodedPacket, rinfo: RemoteInfo) => void
  error: (err: Error) => void
}

/**
 * The single UDP socket a session owns. Always bound to an EPHEMERAL local
 * port on loopback — never a well-known port (the predecessor bound 57120,
 * sclang's own default port, and could never have coexisted with sclang).
 */
export class OscUdpPort extends TypedEmitter<OscUdpEvents> {
  #socket: Socket | null = null
  #port = 0

  async open(): Promise<void> {
    if (this.#socket) return
    const socket = createSocket('udp4')
    this.#socket = socket
    socket.on('message', (data, rinfo) => {
      try {
        this.emit(
          'message',
          decodePacket(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
          rinfo,
        )
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)))
      }
    })
    socket.on('error', (err) => this.emit('error', err))
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.bind(0, '127.0.0.1', () => {
        socket.off('error', reject)
        this.#port = socket.address().port
        resolve()
      })
    })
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
}
