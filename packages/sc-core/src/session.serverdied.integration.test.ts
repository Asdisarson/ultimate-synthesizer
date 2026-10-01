import { createSocket, type Socket } from 'node:dgram'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decodePacket } from './osc/decode.js'
import { encodePacket } from './osc/encode.js'
import { isDecodedBundle, type OscMessage } from './osc/types.js'
import { isPidAlive, ScSession } from './session.js'

/**
 * Real SuperCollider: scsynth dies under a live sclang (#5 review note 8).
 * Its own session, because it kills scsynth, which every test in
 * session.integration.test.ts needs. Gated behind SC_INTEGRATION=1.
 */

let dir: string
let session: ScSession
let sclangPid: number
let scsynthPid: number

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-serverdied-'))
  session = await ScSession.create({
    runDir: join(dir, 'run'),
    recordingsDir: join(dir, 'recordings'),
  })
  const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8'))
  sclangPid = pids.sclang
  scsynthPid = pids.scsynth
})

afterAll(async () => {
  // dispose() quits sclang, and scsynth too if a test failed before killing it.
  // (No pid-based kill here: a dead scsynth's pid may already be someone else's.)
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

function bindLoopback(port: number): Promise<Socket> {
  const socket = createSocket('udp4')
  return new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(port, '127.0.0.1', () => resolve(socket))
  })
}

function sendFrom(socket: Socket, msg: OscMessage, port: number): Promise<void> {
  return new Promise((resolve) =>
    socket.send(encodePacket(msg), port, '127.0.0.1', () => resolve()),
  )
}

describe('ScSession when scsynth dies under a live sclang', () => {
  it('goes crashed on sclang’s /usyn/serverdied and stops trusting the freed scsynth port', async () => {
    expect(session.state).toBe('ready')
    expect(scsynthPid).toBeGreaterThan(0)
    const bootstrap = await readFile(join(dir, 'run', 'bootstrap.scd'), 'utf8')
    const nodePort = Number(/var nodeAddr = NetAddr\("127\.0\.0\.1", (\d+)\);/.exec(bootstrap)?.[1])
    const scsynthPort = session.scsynthPort

    const crashed = new Promise<string | undefined>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no crashed state within 10 s')), 10_000)
      session.on('state', (state, detail) => {
        if (state !== 'crashed') return
        clearTimeout(timer)
        resolve(detail)
      })
    })
    // A voice handle taken while scsynth lived (quiet: amp 0.05) keeps the old server object.
    const handle = session.playTestTone(440, 0.05)
    const killedAt = performance.now()
    process.kill(scsynthPid, 'SIGKILL')
    expect(await crashed).toMatch(/scsynth died/)
    // sclang's unixCmd exit action runs ServerQuit at once (4.7 ms on SC 3.14.1) —
    // the window in which Node still trusted the dead scsynth's port.
    expect(performance.now() - killedAt).toBeLessThan(2000)
    expect(session.postLog(50)).toContainEqual(expect.stringMatching(/scsynth died unexpectedly/))

    // Whoever binds the freed port now is not scsynth to Node.
    const squatter = await bindLoopback(scsynthPort)
    const toSquatter: string[] = []
    squatter.on('message', (data) => {
      const packet = decodePacket(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      if (!isDecodedBundle(packet)) toSquatter.push(packet.address)
    })
    const statuses: number[] = []
    const meters: number[] = []
    session.on('status', (status) => statuses.push(status.numSynths))
    session.on('meter', (meter) => meters.push(meter.peaks[0] ?? 0))
    try {
      await sendFrom(
        squatter,
        { address: '/status.reply', args: [1, 0, 4242, 0, 0, 0, 0, 48000, 48000] },
        nodePort,
      )
      await sendFrom(squatter, { address: '/usyn/meter', args: [1000, 3, 0.99, 0.9] }, nodePort)
      session.setMasterVolume(-6)
      handle.set({ freq: 880 })
      handle.release()
      handle.free()
      // Longer than one 500 ms /status poll interval.
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(toSquatter).toEqual([])
      expect(statuses).toEqual([])
      expect(meters).toEqual([])
      expect(session.lastStatus()).toBeNull()
      expect(session.state).toBe('crashed')
      expect(isPidAlive(sclangPid)).toBe(true)
    } finally {
      session.setMasterVolume(0)
      await new Promise<void>((resolve) => squatter.close(() => resolve()))
    }
  })

  it('disposes the crashed session leaving no SC processes behind', async () => {
    await session.dispose()
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(isPidAlive(sclangPid)).toBe(false)
    expect(isPidAlive(scsynthPid)).toBe(false)
  })
})
