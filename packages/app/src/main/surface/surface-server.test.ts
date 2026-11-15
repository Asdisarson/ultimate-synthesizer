import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { z } from 'zod'
import type { IpcEvent, SequencedEvent } from '../../shared/ipc-contract.js'
import { SurfaceDevices } from './surface-devices.js'
import { SurfaceRefusal } from './surface-dispatch.js'
import {
  BEAT_MS,
  CLOSE_OFF,
  type PairingRequest,
  SURFACE_COOKIE,
  SurfaceServer,
  type SurfaceServerOptions,
  surfaceContentType,
} from './surface-server.js'

const ADDRESS = '127.0.0.1'
const INDEX = Buffer.from('<!doctype html><title>surface</title>')
const FILES = new Map([
  ['/index.html', { body: INDEX, type: 'text/html; charset=utf-8' }],
  ['/app.js', { body: Buffer.from('console.log(1)'), type: 'text/javascript; charset=utf-8' }],
])

class FakeEvents {
  readonly #listeners = new Set<(event: SequencedEvent) => void>()
  #seq = 0
  subscribe(listener: (event: SequencedEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
  emit(event: IpcEvent): void {
    this.#seq += 1
    for (const listener of this.#listeners) listener({ ...event, seq: this.#seq })
  }
  get count(): number {
    return this.#listeners.size
  }
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

/** A WebSocket whose messages queue from the moment it exists. */
class Client {
  readonly ws: WebSocket
  readonly #queue: unknown[] = []
  readonly #waiting: Array<(value: unknown) => void> = []
  readonly closed: Promise<number>

  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers })
    this.ws.on('message', (data) => {
      const message = JSON.parse(data.toString())
      const waiter = this.#waiting.shift()
      if (waiter) waiter(message)
      else this.#queue.push(message)
    })
    this.closed = new Promise((resolve) => this.ws.once('close', (code) => resolve(code)))
    this.ws.on('error', () => {})
  }

  opened(): Promise<void> {
    return once(this.ws, 'open').then(() => undefined)
  }

  // biome-ignore lint/suspicious/noExplicitAny: a test reads nested fields of an unknown frame
  next(): Promise<any> {
    const queued = this.#queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return new Promise((resolve) => this.#waiting.push(resolve))
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message))
  }

  get queued(): number {
    return this.#queue.length
  }
}

let dir: string
let devices: SurfaceDevices
let events: FakeEvents
let dispatch: ReturnType<typeof vi.fn>
let onPairing: ReturnType<typeof vi.fn>
let onConnections: ReturnType<typeof vi.fn>
let server: SurfaceServer | null
let clients: Client[]
let always = false

const log = vi.fn()

async function startServer(overrides: Partial<SurfaceServerOptions> = {}): Promise<SurfaceServer> {
  server = await SurfaceServer.start({
    address: ADDRESS,
    port: 0,
    hostNames: ['mac.local'],
    files: FILES,
    indexPath: '/index.html',
    dispatch: dispatch as never,
    events,
    devices,
    usbSerial: 'SER1',
    deviceName: 'Test iPad',
    always: () => always,
    onPairing: onPairing as never,
    onConnections: onConnections as never,
    log,
    ...overrides,
  })
  return server
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-surface-server-'))
  devices = SurfaceDevices.open(join(dir, 'surfaces.json'))
  events = new FakeEvents()
  dispatch = vi.fn(async (channel: unknown) => ({ echoed: channel }))
  onPairing = vi.fn()
  onConnections = vi.fn()
  always = false
  server = null
  clients = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  for (const client of clients) client.ws.terminate()
  await server?.close()
  await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function pairingAt(index: number): PairingRequest {
  const request = onPairing.mock.calls.at(index)?.[0] as PairingRequest | null | undefined
  if (!request) throw new Error('no pairing request was reported')
  return request
}

function hostOf(s: SurfaceServer, name = ADDRESS): string {
  return `${name}:${s.port}`
}

function http(
  s: SurfaceServer,
  opts: {
    method?: string
    path?: string
    headers?: Record<string, string>
    body?: string
    setHost?: boolean
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: ADDRESS,
        port: s.port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/',
        setHost: opts.setHost ?? false,
        headers: { Host: hostOf(s), ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(opts.body)
  })
}

function wsHeaders(s: SurfaceServer, extra: Record<string, string> = {}): Record<string, string> {
  return { Host: hostOf(s), Origin: `http://${hostOf(s)}`, ...extra }
}

async function connect(
  s: SurfaceServer,
  extra: Record<string, string> = {},
  path = '/socket',
): Promise<Client> {
  const client = new Client(`ws://${ADDRESS}:${s.port}${path}`, wsHeaders(s, extra))
  clients.push(client)
  await client.opened()
  return client
}

/** What the upgrade is answered with when it is refused. */
function refused(s: SurfaceServer, headers: Record<string, string>, path = '/socket') {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://${ADDRESS}:${s.port}${path}`, { headers })
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0)
      res.resume()
    })
    ws.on('open', () => {
      ws.terminate()
      reject(new Error('the socket opened'))
    })
    ws.on('error', () => resolve(0))
  })
}

/** Runs a whole pairing; returns the cookie and the device. */
async function pair(s: SurfaceServer): Promise<{ cookie: string; id: string }> {
  const client = await connect(s)
  expect((await client.next()).hello).toEqual({ paired: false })
  client.send({ pair: true })
  const { pairing } = await client.next()
  const request = pairingAt(-1)
  expect(request.code).toBe(pairing.code)
  request.approve()
  const { claim } = await client.next()
  const reply = await http(s, {
    method: 'POST',
    path: '/pair/claim',
    headers: { Origin: `http://${hostOf(s)}` },
    body: JSON.stringify({ ticket: claim.ticket }),
  })
  expect(reply.status).toBe(204)
  const cookie = (reply.headers['set-cookie'] as string[])[0]?.split(';')[0] as string
  await client.closed
  const id = devices.list()[0]?.id as string
  return { cookie, id: devices.list().at(-1)?.id ?? id }
}

describe('start', () => {
  it.each(['0.0.0.0', '::', ''])('rejects the wildcard address %j', async (address) => {
    await expect(startServer({ address })).rejects.toThrow(/one address/)
  })

  it('reports its port, url and address', async () => {
    const s = await startServer()
    expect(s.port).toBeGreaterThan(0)
    expect(s.address).toBe(ADDRESS)
    expect(s.url).toBe(`http://mac.local:${s.port}/`)
    expect(s.connections).toBe(0)
  })

  it('rejects, never picking another port, when the port is taken', async () => {
    const s = await startServer()
    await expect(startServer({ port: s.port })).rejects.toThrow(/EADDRINUSE/)
  })
})

describe('http', () => {
  it('serves the index at / with the security headers', async () => {
    const s = await startServer()
    const reply = await http(s)
    expect(reply.status).toBe(200)
    expect(reply.body).toBe(INDEX.toString())
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(reply.headers['x-content-type-options']).toBe('nosniff')
    expect(reply.headers['cache-control']).toBe('no-store')
    expect(reply.headers['referrer-policy']).toBe('no-referrer')
    const csp = String(reply.headers['content-security-policy'])
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain(`ws://${hostOf(s)}`)
    expect(csp).toContain("frame-ancestors 'none'")
  })

  it('serves a file by its exact path with its fixed type', async () => {
    const s = await startServer()
    const reply = await http(s, { path: '/app.js' })
    expect(reply.status).toBe(200)
    expect(reply.body).toBe('console.log(1)')
    expect(reply.headers['content-type']).toBe('text/javascript; charset=utf-8')
  })

  it('answers HEAD without a body', async () => {
    const s = await startServer()
    const reply = await http(s, { method: 'HEAD', path: '/app.js' })
    expect(reply.status).toBe(200)
    expect(reply.body).toBe('')
    expect(reply.headers['content-length']).toBe('14')
  })

  it.each([
    '/nope',
    '/../x',
    '/app.js?x=1',
    '/?x=1',
    '/app.js/',
    '//app.js',
    '/%61pp.js',
    '/APP.JS',
  ])('answers 404 for %s', async (path) => {
    const s = await startServer()
    expect((await http(s, { path })).status).toBe(404)
  })

  it('serves nothing from the disk: an absolute-looking or traversal path is just unknown', async () => {
    const s = await startServer()
    for (const path of ['/etc/passwd', '/../../etc/passwd', '/surfaces.json']) {
      expect((await http(s, { path })).status).toBe(404)
    }
  })

  it('answers 403 for a wrong, foreign, wrong-port or empty Host', async () => {
    const s = await startServer()
    for (const host of [`evil.example:${s.port}`, `${ADDRESS}:${s.port + 1}`, ADDRESS, '']) {
      const reply = await http(s, { headers: { Host: host } })
      expect(reply.status).toBe(403)
      expect(reply.body).toBe('forbidden')
    }
  })

  it('refuses a request with no Host at all', async () => {
    const s = await startServer()
    const reply = await new Promise<number>((resolve) => {
      const req = request({
        host: ADDRESS,
        port: s.port,
        path: '/',
        setHost: false,
        headers: {},
      })
      req.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', () => resolve(0))
      req.end()
    })
    expect([0, 400, 403]).toContain(reply)
  })

  it('answers 403 for a GET whose Origin does not match', async () => {
    const s = await startServer()
    for (const origin of [
      'http://evil.example',
      `http://evil.example:${s.port}`,
      `https://${hostOf(s)}`,
      `http://${ADDRESS}:${s.port + 1}`,
      'null',
    ]) {
      expect((await http(s, { headers: { Origin: origin } })).status).toBe(403)
    }
  })

  it('accepts a GET with the matching Origin or none', async () => {
    const s = await startServer()
    expect((await http(s, { headers: { Origin: `http://${hostOf(s)}` } })).status).toBe(200)
    expect((await http(s)).status).toBe(200)
  })

  it('answers 405 to a POST, PUT or DELETE on a file path', async () => {
    const s = await startServer()
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const reply = await http(s, { method, path: '/app.js' })
      expect(reply.status).toBe(405)
      expect(reply.headers.allow).toBe('GET, HEAD')
    }
  })

  it('serves an allowed host name as Host and Origin, and only that', async () => {
    const s = await startServer()
    const host = hostOf(s, 'mac.local')
    expect((await http(s, { headers: { Host: host } })).status).toBe(200)
    expect((await http(s, { headers: { Host: host, Origin: `http://${host}` } })).status).toBe(200)
    expect((await http(s, { headers: { Host: host, Origin: `http://${hostOf(s)}` } })).status).toBe(
      403,
    )
    expect((await http(s, { headers: { Host: hostOf(s, 'other.local') } })).status).toBe(403)
  })
})

describe('websocket upgrade', () => {
  it('refuses no Origin, a wrong Origin, a wrong path and a wrong Host', async () => {
    const s = await startServer()
    expect(await refused(s, { Host: hostOf(s) })).toBe(403)
    expect(await refused(s, { Host: hostOf(s), Origin: 'http://evil.example' })).toBe(403)
    expect(await refused(s, { Host: hostOf(s), Origin: `http://${ADDRESS}:${s.port + 1}` })).toBe(
      403,
    )
    expect(await refused(s, wsHeaders(s), '/other')).toBe(403)
    expect(await refused(s, wsHeaders(s), '/socket?x=1')).toBe(403)
    expect(
      await refused(s, { Host: `evil.example:${s.port}`, Origin: `http://evil.example:${s.port}` }),
    ).toBe(403)
    expect(s.connections).toBe(0)
  })

  it('accepts an allowed host name', async () => {
    const s = await startServer()
    const host = hostOf(s, 'mac.local')
    const client = await connect(s, { Host: host, Origin: `http://${host}` })
    expect((await client.next()).hello).toEqual({ paired: false })
  })
})

describe('an unpaired socket', () => {
  it('gets hello unpaired, and its calls never reach dispatch or get a reply', async () => {
    const s = await startServer()
    const client = await connect(s)
    expect(await client.next()).toEqual({ hello: { paired: false } })
    client.send({ id: 1, channel: 'sc:getSnapshot', args: [] })
    client.send({ id: 2, channel: 'sc:stopAll', args: [] })
    // The next thing it hears is the answer to this, not to the calls before it.
    client.send({ pair: true })
    expect(await client.next()).toEqual({ pairing: { code: expect.stringMatching(/^\d{4}$/) } })
    expect(dispatch).not.toHaveBeenCalled()
    expect(s.connections).toBe(0)
  })

  it('receives no events', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    events.emit({ kind: 'params', engine: 'fm', params: { a: 1 }, origin: 'ui' } as IpcEvent)
    events.emit({ kind: 'status', status: {} as never })
    client.send({ pair: true })
    expect(Object.keys(await client.next())).toEqual(['pairing'])
  })

  it('ignores binary and malformed messages', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.ws.send(Buffer.from([1, 2, 3]))
    client.ws.send('{not json')
    client.send({ pair: 'true' })
    client.send({ pair: true })
    expect(Object.keys(await client.next())).toEqual(['pairing'])
    expect(onPairing).toHaveBeenCalledOnce()
  })
})

describe('pairing', () => {
  it('pair → a 4-digit code on the socket and in onPairing', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    const { pairing } = await client.next()
    expect(pairing.code).toMatch(/^\d{4}$/)
    expect(onPairing).toHaveBeenCalledOnce()
    expect(pairingAt(0).code).toBe(pairing.code)
    expect(s).toBeDefined()
  })

  it('asking twice on the same socket does not start a second pairing', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    client.send({ pair: true })
    client.send({ pair: true })
    // Use a second socket's busy answer as the ordering marker.
    const other = await connect(s)
    await other.next()
    other.send({ pair: true })
    expect(await other.next()).toEqual({ unpaired: 'busy' })
    expect(onPairing).toHaveBeenCalledOnce()
  })

  it('a second unpaired socket asking meanwhile gets busy and changes nothing', async () => {
    const s = await startServer()
    const first = await connect(s)
    await first.next()
    first.send({ pair: true })
    await first.next()
    const second = await connect(s)
    await second.next()
    second.send({ pair: true })
    expect(await second.next()).toEqual({ unpaired: 'busy' })
    expect(onPairing).toHaveBeenCalledOnce()
    // The first pairing is still the live one.
    const request = onPairing.mock.calls[0]?.[0] as PairingRequest
    request.approve()
    expect(Object.keys(await first.next())).toEqual(['claim'])
  })

  it('approve → the socket gets a claim ticket', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    pairingAt(0).approve()
    const { claim } = await client.next()
    expect(claim.ticket).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(devices.list()).toEqual([])
  })

  it('a ticket claim sets an HttpOnly SameSite=Strict cookie, closes the pairing socket, ends the pairing', async () => {
    always = true
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    pairingAt(0).approve()
    const { claim } = await client.next()
    const reply = await http(s, {
      method: 'POST',
      path: '/pair/claim',
      headers: { Origin: `http://${hostOf(s)}` },
      body: JSON.stringify({ ticket: claim.ticket }),
    })
    expect(reply.status).toBe(204)
    const cookie = (reply.headers['set-cookie'] as string[])[0] as string
    expect(cookie).toMatch(new RegExp(`^${SURFACE_COOKIE}=[A-Za-z0-9_-]+;`))
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).toContain('Path=/')
    expect(cookie).not.toMatch(/Domain=/i)
    expect(await client.closed).toBe(4403)
    expect(onPairing).toHaveBeenLastCalledWith(null)
    expect(devices.list()).toEqual([
      expect.objectContaining({ name: 'Test iPad', usbSerial: 'SER1', always: true }),
    ])
    const token = cookie.split(';')[0]?.split('=')[1]
    expect(devices.verify(token)).not.toBeNull()
  })

  it('a ticket works once', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    pairingAt(0).approve()
    const { claim } = await client.next()
    const claimOnce = () =>
      http(s, {
        method: 'POST',
        path: '/pair/claim',
        headers: { Origin: `http://${hostOf(s)}` },
        body: JSON.stringify({ ticket: claim.ticket }),
      })
    expect((await claimOnce()).status).toBe(204)
    const again = await claimOnce()
    expect(again.status).toBe(403)
    expect(again.headers['set-cookie']).toBeUndefined()
    expect(devices.list()).toHaveLength(1)
  })

  it('a wrong ticket, a claim before approve, a claim without Origin, junk bodies are all 403', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    const claim = (body: string, origin: string | null = `http://${hostOf(s)}`) =>
      http(s, {
        method: 'POST',
        path: '/pair/claim',
        headers: origin === null ? {} : { Origin: origin },
        body,
      })
    // Before approval there is no ticket to match, even a guessed empty or null one.
    for (const body of [
      JSON.stringify({ ticket: 'x' }),
      JSON.stringify({ ticket: '' }),
      JSON.stringify({ ticket: null }),
      JSON.stringify({}),
      'not json',
    ]) {
      expect((await claim(body)).status).toBe(403)
    }
    pairingAt(0).approve()
    const { claim: granted } = await client.next()
    expect((await claim(JSON.stringify({ ticket: 'wrong' }))).status).toBe(403)
    expect((await claim(JSON.stringify({ ticket: [granted.ticket] }))).status).toBe(403)
    expect((await claim(JSON.stringify({ ticket: granted.ticket }), null)).status).toBe(403)
    expect(
      (await claim(JSON.stringify({ ticket: granted.ticket }), 'http://evil.example')).status,
    ).toBe(403)
    expect(
      (
        await http(s, {
          method: 'POST',
          path: '/pair/claim',
          headers: { Host: `evil.example:${s.port}`, Origin: `http://evil.example:${s.port}` },
          body: JSON.stringify({ ticket: granted.ticket }),
        })
      ).status,
    ).toBe(403)
    expect(devices.list()).toEqual([])
    // The right ticket still works afterwards: none of the above spent it.
    expect((await claim(JSON.stringify({ ticket: granted.ticket }))).status).toBe(204)
  })

  it('an oversize claim body is refused', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    pairingAt(0).approve()
    await client.next()
    const result = await http(s, {
      method: 'POST',
      path: '/pair/claim',
      headers: { Origin: `http://${hostOf(s)}` },
      body: JSON.stringify({ ticket: 'x'.repeat(5000) }),
    }).then((r) => r.status)
    expect(result).toBe(413)
    expect(devices.list()).toEqual([])
  })

  it('approving twice keeps the first ticket; a deny after approve revokes it', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    const request = onPairing.mock.calls[0]?.[0] as PairingRequest
    request.approve()
    const { claim } = await client.next()
    request.approve()
    request.deny()
    expect(await client.next()).toEqual({ unpaired: 'denied' })
    const reply = await http(s, {
      method: 'POST',
      path: '/pair/claim',
      headers: { Origin: `http://${hostOf(s)}` },
      body: JSON.stringify({ ticket: claim.ticket }),
    })
    expect(reply.status).toBe(403)
    expect(devices.list()).toEqual([])
  })

  it('deny → unpaired denied, then the socket closes and the pairing ends', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    pairingAt(0).deny()
    expect(await client.next()).toEqual({ unpaired: 'denied' })
    expect(await client.closed).toBe(4403)
    expect(onPairing).toHaveBeenLastCalledWith(null)
    expect(devices.list()).toEqual([])
  })

  it('after a denial another browser may pair', async () => {
    const s = await startServer()
    const first = await connect(s)
    await first.next()
    first.send({ pair: true })
    await first.next()
    pairingAt(0).deny()
    await first.closed
    const second = await connect(s)
    await second.next()
    second.send({ pair: true })
    expect(Object.keys(await second.next())).toEqual(['pairing'])
  })

  it('closing the pairing socket before approval ends the pairing; a later claim fails', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    const request = onPairing.mock.calls[0]?.[0] as PairingRequest
    client.ws.close()
    await client.closed
    await vi.waitFor(() => expect(onPairing).toHaveBeenLastCalledWith(null))
    // Approving a dead pairing is a no-op, and nothing can be claimed.
    request.approve()
    const reply = await http(s, {
      method: 'POST',
      path: '/pair/claim',
      headers: { Origin: `http://${hostOf(s)}` },
      body: JSON.stringify({ ticket: 'anything' }),
    })
    expect(reply.status).toBe(403)
    expect(devices.list()).toEqual([])
  })

  it('a ticket whose socket closed after approval cannot be claimed', async () => {
    const s = await startServer()
    const client = await connect(s)
    await client.next()
    client.send({ pair: true })
    await client.next()
    pairingAt(0).approve()
    const { claim } = await client.next()
    client.ws.close()
    await client.closed
    await vi.waitFor(() => expect(onPairing).toHaveBeenLastCalledWith(null))
    const reply = await http(s, {
      method: 'POST',
      path: '/pair/claim',
      headers: { Origin: `http://${hostOf(s)}` },
      body: JSON.stringify({ ticket: claim.ticket }),
    })
    expect(reply.status).toBe(403)
    expect(devices.list()).toEqual([])
  })

  it('a different unpaired socket cannot use another pairing’s ticket after a new pairing starts', async () => {
    const s = await startServer()
    const first = await connect(s)
    await first.next()
    first.send({ pair: true })
    await first.next()
    pairingAt(0).approve()
    const { claim } = await first.next()
    first.ws.close()
    await first.closed
    await vi.waitFor(() => expect(onPairing).toHaveBeenLastCalledWith(null))
    const second = await connect(s)
    await second.next()
    second.send({ pair: true })
    await second.next()
    const reply = await http(s, {
      method: 'POST',
      path: '/pair/claim',
      headers: { Origin: `http://${hostOf(s)}` },
      body: JSON.stringify({ ticket: claim.ticket }),
    })
    expect(reply.status).toBe(403)
  })
})

describe('a paired socket', () => {
  it('with the cookie gets hello paired, and a call returns its result', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    // With the Mac's name (`mac.local` → `mac`), for the page's Connected note.
    expect(await client.next()).toEqual({ hello: { paired: true, mac: 'mac' } })
    client.send({ id: 7, channel: 'sc:getState', args: [1, 2] })
    expect(await client.next()).toEqual({ id: 7, ok: true, result: { echoed: 'sc:getState' } })
    expect(dispatch).toHaveBeenCalledWith('sc:getState', [1, 2])
  })

  it("a host error's text never reaches the page: it may carry a path on the Mac", async () => {
    dispatch.mockRejectedValueOnce(new Error('read-only: /Users/someone/presets.json'))
    dispatch.mockRejectedValueOnce(z.string().safeParse(7).error)
    const s = await startServer()
    const { cookie } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    client.send({ id: 1, channel: 'sc:engine', args: [] })
    expect(await client.next()).toEqual({ id: 1, ok: false, error: 'failed' })
    client.send({ id: 2, channel: 'sc:mix', args: [] })
    expect(await client.next()).toEqual({ id: 2, ok: false, error: 'invalid arguments' })
  })

  it('a refusal comes back as ok:false with what was refused', async () => {
    dispatch.mockRejectedValueOnce(new SurfaceRefusal('sc:eval'))
    const s = await startServer()
    const { cookie } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    client.send({ id: 3, channel: 'sc:eval', args: [{ code: '1' }] })
    expect(await client.next()).toEqual({
      id: 3,
      ok: false,
      error: 'sc:eval is not available from a control surface',
    })
  })

  it('passes args [] when args is not an array, ignores a call without a numeric id', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    client.send({ id: '1', channel: 'sc:stopAll', args: [] })
    client.send({ channel: 'sc:stopAll' })
    client.ws.send('not json')
    client.ws.send(Buffer.from([0]))
    client.send({ id: 9, channel: 'sc:stopAll', args: 'oops' })
    expect(await client.next()).toMatchObject({ id: 9, ok: true })
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledWith('sc:stopAll', [])
  })

  it('a forged cookie, or a cookie among others, is judged by the cookie alone', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const forged = await connect(s, { Cookie: `${SURFACE_COOKIE}=forged` })
    expect((await forged.next()).hello).toEqual({ paired: false })
    const mixed = await connect(s, { Cookie: `a=b; ${cookie}; c=d` })
    expect((await mixed.next()).hello).toEqual({ paired: true, mac: 'mac' })
    const wrongName = await connect(s, { Cookie: cookie.replace(SURFACE_COOKIE, 'other') })
    expect((await wrongName.next()).hello).toEqual({ paired: false })
  })

  it('events: a params event arrives with its seq, a post event does not, state loses lastEval', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    events.emit({ kind: 'post', line: 'secret' })
    events.emit({ kind: 'params', engine: 'fm', params: { a: 1 }, origin: 'ui' } as IpcEvent)
    const params = await client.next()
    expect(params).toEqual({
      event: { kind: 'params', engine: 'fm', params: { a: 1 }, origin: 'ui', seq: 2 },
    })
    events.emit({
      kind: 'state',
      state: { booted: true, lastEval: { code: 'secret', at: 1 } },
    } as unknown as IpcEvent)
    const state = await client.next()
    expect(state.event.kind).toBe('state')
    expect(state.event.state.lastEval).toBeNull()
    expect(state.event.state.booted).toBe(true)
    expect(state.event.seq).toBe(3)
    // The window-only kinds stay home.
    events.emit({ kind: 'scope', frame: {} } as unknown as IpcEvent)
    events.emit({ kind: 'deviceNotice', deviceNotice: null })
    events.emit({
      kind: 'storage',
      storage: { kind: 'readOnly', detail: '/Users/me/x' },
    } as IpcEvent)
    const storage = await client.next()
    expect(storage.event.kind).toBe('storage')
    expect(storage.event.storage.detail).toBe('')
  })

  it('every paired socket hears an event, and it reports 1 then 0 connections', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const a = await connect(s, { Cookie: cookie })
    await a.next()
    expect(onConnections).toHaveBeenLastCalledWith(1)
    expect(s.connections).toBe(1)
    const b = await connect(s, { Cookie: cookie })
    await b.next()
    expect(onConnections).toHaveBeenLastCalledWith(2)
    events.emit({ kind: 'mix', mix: {} } as unknown as IpcEvent)
    expect((await a.next()).event.kind).toBe('mix')
    expect((await b.next()).event.kind).toBe('mix')
    a.ws.close()
    b.ws.close()
    await Promise.all([a.closed, b.closed])
    await vi.waitFor(() => expect(onConnections).toHaveBeenLastCalledWith(0))
    expect(s.connections).toBe(0)
    expect(onConnections.mock.calls.map((c) => c[0])).toEqual([1, 2, 1, 0])
  })

  it('marks the device seen on connect', async () => {
    const s = await startServer()
    const { cookie, id } = await pair(s)
    const before = devices.list().find((d) => d.id === id)?.lastSeenAt as number
    await new Promise((r) => setTimeout(r, 5))
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    expect(devices.list().find((d) => d.id === id)?.lastSeenAt).toBeGreaterThan(before)
  })

  it('server.forget(deviceId) closes that socket with 4401', async () => {
    const s = await startServer()
    const { cookie, id } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    s.forget('someone-else')
    s.forget(id)
    expect(await client.closed).toBe(4401)
    await vi.waitFor(() => expect(s.connections).toBe(0))
  })

  it('after devices.forget(id) the same cookie gets an unpaired hello', async () => {
    const s = await startServer()
    const { cookie, id } = await pair(s)
    expect(devices.forget(id)).toBe(true)
    const client = await connect(s, { Cookie: cookie })
    expect(await client.next()).toEqual({ hello: { paired: false } })
    client.send({ id: 1, channel: 'sc:stopAll', args: [] })
    client.send({ pair: true })
    expect(Object.keys(await client.next())).toEqual(['pairing'])
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('an oversize message closes the socket instead of reaching dispatch', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const client = await connect(s, { Cookie: cookie })
    await client.next()
    client.send({ id: 1, channel: 'sc:mix', args: ['x'.repeat(70 * 1024)] })
    expect(await client.closed).toBe(1009)
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe('keepalive', () => {
  it('sends every socket a beat, paired or waiting to pair', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const s = await startServer()
      const { cookie } = await pair(s)
      const paired = await connect(s, { Cookie: cookie })
      await paired.next()
      const unpaired = await connect(s)
      await unpaired.next()
      vi.advanceTimersByTime(BEAT_MS)
      expect(await paired.next()).toEqual({ beat: 1 })
      events.emit({ kind: 'mix', mix: {} } as unknown as IpcEvent)
      expect((await paired.next()).event.kind).toBe('mix')
      // The page waiting to pair hears the Mac too: it must not give up mid-pairing.
      expect(await unpaired.next()).toEqual({ beat: 1 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cuts a paired socket that answered no ping since the last beat', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const s = await startServer()
      const { cookie } = await pair(s)
      const paired = await connect(s, { Cookie: cookie })
      await paired.next()
      // A page behind a pulled cable: it never answers.
      paired.ws.pong = () => {}
      paired.ws.removeAllListeners('ping')
      // biome-ignore lint/suspicious/noExplicitAny: reaching ws's own auto-pong switch
      ;(paired.ws as any)._receiver?.removeAllListeners('ping')
      vi.advanceTimersByTime(BEAT_MS)
      vi.advanceTimersByTime(BEAT_MS)
      expect(await paired.closed).toBe(1006)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('close', () => {
  it('closes open sockets, drops a pairing, and gives the port back', async () => {
    const s = await startServer()
    const { cookie } = await pair(s)
    const paired = await connect(s, { Cookie: cookie })
    await paired.next()
    const unpaired = await connect(s)
    await unpaired.next()
    unpaired.send({ pair: true })
    await unpaired.next()
    const port = s.port
    expect(events.count).toBe(1)

    await s.close()
    // The goodbye says why: the page shows "The Mac app is closed".
    expect(await Promise.all([paired.closed, unpaired.closed])).toEqual([CLOSE_OFF, CLOSE_OFF])
    expect(onPairing).toHaveBeenLastCalledWith(null)
    expect(events.count).toBe(0)

    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, ADDRESS, resolve)
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })

  it('is safe to call twice', async () => {
    const s = await startServer()
    await s.close()
    await s.close()
  })

  it('stops hearing events once closed', async () => {
    const s = await startServer()
    await s.close()
    expect(() => events.emit({ kind: 'mix', mix: {} } as unknown as IpcEvent)).not.toThrow()
  })
})

describe('surfaceContentType', () => {
  it('maps known extensions case-insensitively and nothing else', () => {
    expect(surfaceContentType('a.html')).toBe('text/html; charset=utf-8')
    expect(surfaceContentType('a.JS')).toBe('text/javascript; charset=utf-8')
    expect(surfaceContentType('a.woff2')).toBe('font/woff2')
    expect(surfaceContentType('a.exe')).toBeUndefined()
    expect(surfaceContentType('noext')).toBeUndefined()
    expect(surfaceContentType('constructor')).toBeUndefined()
    expect(surfaceContentType('.constructor')).toBeUndefined()
  })
})
