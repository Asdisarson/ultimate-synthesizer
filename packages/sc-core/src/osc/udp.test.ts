import { createSocket, type RemoteInfo, Socket } from 'node:dgram'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodePacket } from './encode.js'
import type { DecodedMessage, DecodedPacket } from './types.js'
import { OscDecodeError, OscUdpPort } from './udp.js'

/**
 * Real loopback sockets, no SC: a stranger socket fires datagrams at an open
 * OscUdpPort. A crash here surfaces as a Vitest "Unhandled Error" (exit 1),
 * which is exactly the failure these tests exist to prevent.
 */

let port: OscUdpPort
let sender: Socket
let senderPort: number

beforeEach(async () => {
  port = new OscUdpPort()
  await port.open()
  sender = createSocket('udp4')
  await new Promise<void>((resolve) => sender.bind(0, '127.0.0.1', resolve))
  senderPort = sender.address().port
})

afterEach(async () => {
  await port.close()
  await new Promise<void>((resolve) => sender.close(() => resolve()))
})

function fire(bytes: Uint8Array): void {
  sender.send(bytes, port.port, '127.0.0.1')
}

/** No NUL anywhere: the address string never terminates. */
const UNTERMINATED = new TextEncoder().encode('definitely not OSC')
/** '/x' + ',i' with the int32 payload missing: the reader runs off the end. */
const TRUNCATED_INT = new Uint8Array([0x2f, 0x78, 0, 0, 0x2c, 0x69, 0, 0])

/** Resolve with the next value `register` produces, or reject after `ms`. */
function within<T>(ms: number, register: (resolve: (value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`nothing within ${ms}ms`)), ms)
    register((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

function nextMessage(address: string): Promise<DecodedMessage> {
  return within(2000, (resolve) => {
    const onMessage = (packet: DecodedPacket) => {
      if ('address' in packet && packet.address === address) {
        port.off('message', onMessage)
        resolve(packet)
      }
    }
    port.on('message', onMessage)
  })
}

describe('OscUdpPort receive path', () => {
  it('delivers a valid datagram that follows garbage, with no error subscriber', async () => {
    const delivered = nextMessage('/ok')
    fire(UNTERMINATED)
    fire(TRUNCATED_INT)
    fire(encodePacket({ address: '/ok', args: [1] }))
    const msg = await delivered
    expect(msg.args).toEqual([{ type: 'i', value: 1 }])
  })

  it('reports each undecodable datagram as an OscDecodeError carrying the sender', async () => {
    const errors: Error[] = []
    port.on('error', (err) => errors.push(err))
    const delivered = nextMessage('/ok')
    fire(UNTERMINATED)
    fire(TRUNCATED_INT)
    fire(encodePacket({ address: '/ok', args: [] }))
    await delivered

    expect(errors).toHaveLength(2)
    for (const err of errors) {
      expect(err).toBeInstanceOf(OscDecodeError)
      const { rinfo } = err as OscDecodeError
      expect(rinfo.address).toBe('127.0.0.1')
      expect(rinfo.port).toBe(senderPort)
    }
    expect((errors[0] as OscDecodeError).rinfo.size).toBe(UNTERMINATED.byteLength)
    expect((errors[1] as OscDecodeError).rinfo.size).toBe(TRUNCATED_INT.byteLength)
  })

  it('isolates a throwing listener: later listeners still run, the throw is reported', async () => {
    const errors: Error[] = []
    port.on('error', (err) => errors.push(err))
    port.on('message', () => {
      throw new Error('listener boom')
    })
    const seen = within<[DecodedPacket, RemoteInfo]>(2000, (resolve) => {
      port.on('message', (packet, rinfo) => resolve([packet, rinfo]))
    })
    fire(encodePacket({ address: '/still/here', args: [] }))

    const [packet, rinfo] = await seen
    expect(packet).toEqual({ address: '/still/here', args: [] })
    expect(rinfo.port).toBe(senderPort)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('/still/here')
    expect(errors[0]?.cause).toEqual(new Error('listener boom'))
  })

  it('survives a throwing listener with no error subscriber', async () => {
    port.on('message', () => {
      throw new Error('listener boom')
    })
    const delivered = nextMessage('/second')
    fire(encodePacket({ address: '/first', args: [] }))
    fire(encodePacket({ address: '/second', args: [] }))
    expect((await delivered).address).toBe('/second')
  })

  /**
   * Thrown values that can't be turned into a string. Describing any of them
   * naively (instanceof, .message, String(), a template literal) throws again,
   * inside the catch, out of the dgram callback. A factory per case, so each
   * test throws its own object; the label keeps Vitest from formatting it.
   */
  const UNPRINTABLE: { label: string; make: () => unknown }[] = [
    { label: 'a null-prototype object', make: () => Object.create(null) },
    {
      label: 'an Error whose message getter throws',
      make: () =>
        Object.defineProperty(new Error(), 'message', {
          get() {
            throw new Error('no message for you')
          },
        }),
    },
    {
      label: 'an Error whose message is a null-prototype object',
      make: () => Object.assign(new Error(), { message: Object.create(null) }),
    },
    {
      label: 'a Proxy whose getPrototypeOf trap throws',
      make: () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error('no prototype for you')
            },
          },
        ),
    },
  ]

  it.each(UNPRINTABLE)('isolates a listener that throws $label', async ({ make }) => {
    const thrown = make()
    const errors: Error[] = []
    port.on('error', (err) => errors.push(err))
    port.on('message', () => {
      throw thrown
    })
    const seen = within<DecodedPacket>(2000, (resolve) => {
      port.on('message', (packet) => resolve(packet))
    })
    fire(encodePacket({ address: '/still/here', args: [] }))

    expect(await seen).toEqual({ address: '/still/here', args: [] })
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('/still/here')
    // toBe, not toEqual: a deep comparison would poke the hostile value.
    expect(errors[0]?.cause).toBe(thrown)
  })

  it('survives a listener throwing an unprintable value with no error subscriber', async () => {
    port.on('message', () => {
      throw Object.create(null)
    })
    const delivered = nextMessage('/second')
    fire(encodePacket({ address: '/first', args: [] }))
    fire(encodePacket({ address: '/second', args: [] }))
    expect((await delivered).address).toBe('/second')
  })

  it('survives a throwing error listener', async () => {
    port.on('error', () => {
      throw new Error('error-listener boom')
    })
    const delivered = nextMessage('/ok')
    fire(UNTERMINATED)
    fire(encodePacket({ address: '/ok', args: [] }))
    expect((await delivered).address).toBe('/ok')
  })

  it('still dispatches to the next listener when one removes itself mid-dispatch', async () => {
    const order: string[] = []
    const selfRemoving = () => {
      order.push('self-removing')
      port.off('message', selfRemoving)
    }
    port.on('message', selfRemoving)
    const seen = within<void>(2000, (resolve) => {
      port.on('message', () => {
        order.push('next')
        resolve()
      })
    })
    fire(encodePacket({ address: '/once', args: [] }))
    await seen
    expect(order).toEqual(['self-removing', 'next'])
  })

  it('fires a once listener exactly once', async () => {
    let calls = 0
    port.once('message', () => {
      calls += 1
    })
    const delivered = nextMessage('/b')
    fire(encodePacket({ address: '/a', args: [] }))
    fire(encodePacket({ address: '/b', args: [] }))
    await delivered
    expect(calls).toBe(1)
  })
})

/**
 * The second crash path: an 'error' the dgram socket itself emits (a failed
 * address lookup on a callback-less send, ICMP errors, …) — fatal if nothing
 * handles it. The error is emitted directly on the port's own dgram socket,
 * captured as it binds: deterministic, no network or DNS. No SC needed.
 */
describe('OscUdpPort socket errors', () => {
  let socket: Socket

  beforeEach(async () => {
    // Reopen the port with bind() watched (called through) to capture the socket it owns.
    await port.close()
    const bind = vi.spyOn(Socket.prototype, 'bind')
    try {
      await port.open()
      socket = bind.mock.contexts[0] as Socket
    } finally {
      bind.mockRestore()
    }
    expect(socket.address().port).toBe(port.port)
  })

  it('reports a socket-level error to error subscribers and keeps receiving', async () => {
    const errors: Error[] = []
    port.on('error', (err) => errors.push(err))
    const boom = new Error('getaddrinfo ENOTFOUND somewhere')
    socket.emit('error', boom)
    expect(errors).toEqual([boom])
    expect(errors[0]).toBe(boom)

    const delivered = nextMessage('/ok')
    fire(encodePacket({ address: '/ok', args: [] }))
    expect((await delivered).address).toBe('/ok')
  })

  it('survives a socket-level error with no error subscriber', async () => {
    expect(() => socket.emit('error', new Error('boom'))).not.toThrow()

    const delivered = nextMessage('/ok')
    fire(encodePacket({ address: '/ok', args: [] }))
    expect((await delivered).address).toBe('/ok')
  })
})

describe('OscUdpPort.open after a failed bind', () => {
  it('closes the socket and binds afresh on the next open', async () => {
    const fresh = new OscUdpPort()
    const bind = vi.spyOn(Socket.prototype, 'bind').mockImplementationOnce(function (this: Socket) {
      queueMicrotask(() => this.emit('error', new Error('EADDRNOTAVAIL')))
      return this
    })
    await expect(fresh.open()).rejects.toThrow('EADDRNOTAVAIL')
    bind.mockRestore()
    expect(() => fresh.port).toThrow('socket not open')
    await fresh.open()
    expect(fresh.port).toBeGreaterThan(0)
    await fresh.close()
  })
})
