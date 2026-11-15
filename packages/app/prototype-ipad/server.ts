/**
 * PROTOTYPE (wayfinder #101), throwaway: never merged, no security work.
 *
 * Serves the renderer built for a plain browser (`prototype-ipad/dist`) and
 * stands in for main: the app's real InstrumentHost over a silent fake
 * session, so every knob, preset, mix and modulation change behaves as in the
 * app, with no SuperCollider and no connection to the real instrument.
 *
 *   GET  /         the page
 *   GET  /events   the host's events (SSE), numbered like the IPC channel
 *   POST /invoke   { channel, args }: the IPC contract, minus what an iPad may not reach
 *
 * It listens on the USB cable's link-local address only (169.254.x.x on the
 * iPad's interface) plus 127.0.0.1 for a check from the Mac, and follows that
 * address when a re-plug changes it.
 */
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BufnumAllocator,
  createEffectNodeIdAllocator,
  createSessionBuses,
  type ScSessionEvents,
  type SessionState,
  TypedEmitter,
} from '@usyn/sc-core'
import { ENGINES } from '@usyn/sc-core/engines'
import {
  type CreateSession,
  type HostSession,
  InstrumentHost,
} from '../src/main/instrument-host.js'
import type { AppSettings, IpcEvent } from '../src/shared/ipc-contract.js'

const PORT = 4747
// Run from the bundle in dist/server/ (see proto:ipad).
const DIST = join(dirname(fileURLToPath(import.meta.url)), '..')

/** A session that is "ready" and swallows everything: no scsynth behind it. */
class SilentSession extends TypedEmitter<ScSessionEvents> {
  state: SessionState = 'idle'
  scsynthPort = 0
  synthDefFailures = []
  masterNodeId = 4242
  audioDir = '/nonexistent/usyn-proto-audio'
  resourceDir = null
  readonly bufnums = new BufnumAllocator()
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = createEffectNodeIdAllocator()
  lastStatus = () => null
  eval = async () => ({ ok: true as const, result: '', durationMs: 0 })
  stopAll = async () => {}
  setMasterVolume = () => {}
  setMasterSection = (patch: unknown) => patch
  record = async () => {
    throw new Error('prototype: no recording')
  }
  dispose = async () => this.setState('disposed')
  synthsIn = async () => []
  sNew = (_def: string, id: number) => queueMicrotask(() => this.emit('nodeGo', id))
  nSet = () => {}
  nFree = () => {}
  sendBundle = () => 1
  bufferGetn = async (_bufnum: number, _start: number, count: number) => new Float32Array(count)
  bufferCommand = async () => {}
  bufferInfo = async (bufnum: number) => ({ bufnum, frames: 0, channels: 1, sampleRate: 44_100 })
  setState(state: SessionState): void {
    this.state = state
    this.emit('state', state)
  }
}

const session = new SilentSession()
const createSession: CreateSession = async (attach) => {
  const fake = session as unknown as HostSession
  attach(fake)
  session.setState('booting')
  session.setState('ready')
  return fake
}

const host = new InstrumentHost({ createSession })
const settings: AppSettings = {
  version: 1,
  autoBoot: true,
  midiInput: null,
  qwertyOctave: 4,
  audioOutput: null,
}

// ---- events -----------------------------------------------------------------

let seq = 0
const streams = new Set<ServerResponse>()
host.on('event', (event: IpcEvent) => {
  seq += 1
  const data = `data: ${JSON.stringify({ ...event, seq })}\n\n`
  for (const stream of streams) stream.write(data)
})

// Meters that move, so the page looks alive: a slow swell per strip, no sound behind it.
const STRIPS = ENGINES.length + 2
setInterval(() => {
  if (session.state !== 'ready') return
  const t = Date.now() / 1000
  const level = (i: number) => {
    const swell = 0.5 + 0.5 * Math.sin(t * (0.6 + i * 0.13) + i)
    const rms = (i === 0 ? 0.25 : 0.04) * swell * (0.9 + 0.1 * Math.random())
    return { peaks: [rms * 1.6, rms * 1.5], rms: [rms, rms * 0.95] }
  }
  const strips = Array.from({ length: STRIPS }, (_, i) => level(i))
  session.emit('meter', { ...level(0), strips } as never)
}, 50)

// ---- the IPC contract over HTTP ---------------------------------------------

/** What the iPad may not reach (map #98): answered with a refusal, as the build will. */
const MAC_ONLY = new Set([
  'sc:boot',
  'sc:quit',
  'sc:eval',
  'sc:record',
  'sc:postLog',
  'sc:setSettings',
  'sc:pickSample',
  'sc:listAudioOutputs',
  'sc:useDefaultOutputOnce',
  'sc:clockHandshake',
  'sc:clockFollow',
])

async function invoke(channel: string, args: unknown[]): Promise<unknown> {
  if (MAC_ONLY.has(channel)) throw new Error(`${channel} is only on the Mac`)
  const [a, b] = args
  switch (channel) {
    case 'sc:getSnapshot':
      return { seq, ...host.snapshot(200) }
    case 'sc:getState':
      return host.getState()
    case 'sc:getSettings':
      return settings
    case 'sc:stopAll':
      return host.stopAll()
    case 'sc:setVolume':
      return host.setVolume(Number(a))
    case 'sc:engine':
      return host.engine(a, b === 'midi' ? 'midi' : 'ui')
    case 'sc:scope':
      return null // no scope on the iPad (simpler than the Mac): nothing to watch
    case 'sc:setClock':
      return host.setClock(a as never)
    case 'sc:setArp':
      return host.setArp(a as never)
    case 'sc:perform': {
      const request = a as { action: string; engine?: never }
      if (request.action === 'get') return host.perform(request.engine)
      const { action: _set, ...set } = request
      return host.setPerform(set as never)
    }
    case 'sc:mix':
      return host.mix(a as never)
    case 'sc:mod':
      return host.mod(a as never)
    case 'sc:tapClock':
      return host.tapClock()
    case 'sc:dismissDeviceNotice':
      return host.dismissDeviceNotice()
    default:
      throw new Error(`unknown channel ${channel}`)
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x')
  if (url.pathname === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    res.write(': hello\n\n')
    streams.add(res)
    req.on('close', () => streams.delete(res))
    return
  }
  if (url.pathname === '/invoke' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('content-type', 'application/json')
    try {
      const { channel, args } = JSON.parse(body) as { channel: string; args: unknown[] }
      const result = await invoke(channel, args ?? [])
      res.end(JSON.stringify({ ok: true, result: result ?? null }))
    } catch (err) {
      res.end(
        JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      )
    }
    return
  }
  const path = normalize(url.pathname === '/' ? '/index.html' : url.pathname)
  if (path.includes('..')) {
    res.writeHead(400).end()
    return
  }
  try {
    const file = await readFile(join(DIST, path))
    res.writeHead(200, {
      'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(file)
  } catch {
    res.writeHead(404).end('not found')
  }
}

// ---- listening: the cable's address, followed across re-plugs -------------------

function cableAddress(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && address.address.startsWith('169.254.'))
        return address.address
    }
  }
  return null
}

function listen(address: string): Server {
  const server = createServer((req, res) => void handle(req, res))
  server.on('error', (err) => console.error(`[proto] ${address}: ${err.message}`))
  server.listen(PORT, address, () =>
    console.error(`[proto] listening on http://${address}:${PORT}`),
  )
  return server
}

await host.boot()
listen('127.0.0.1')
let cable: { address: string; server: Server } | null = null
const follow = () => {
  const address = cableAddress()
  if (address === (cable?.address ?? null)) return
  if (cable) {
    console.error(`[proto] the cable's address ${cable.address} is gone`)
    cable.server.closeAllConnections()
    cable.server.close()
    cable = null
  }
  if (address) cable = { address, server: listen(address) }
  else console.error('[proto] no cable address yet (about 19 s after plug-in)')
}
follow()
setInterval(follow, 1000)

const stop = () => {
  console.error('[proto] stopping')
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
