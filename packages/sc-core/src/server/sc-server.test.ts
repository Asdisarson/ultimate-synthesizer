import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DecodedMessage, OscMessage } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { type MeterFrame, parseMeter, parseStatusReply, ScServer } from './sc-server.js'

function msg(address: string, values: (number | string)[]): DecodedMessage {
  return {
    address,
    args: values.map((value) =>
      typeof value === 'string'
        ? { type: 's' as const, value }
        : Number.isInteger(value)
          ? { type: 'i' as const, value }
          : { type: 'f' as const, value },
    ),
  }
}

describe('parseStatusReply', () => {
  it('maps the /status.reply argument order', () => {
    const status = parseStatusReply(
      msg('/status.reply', [1, 268, 3, 2, 5, 0.12, 0.45, 44100, 44099.9]),
    )
    expect(status).toEqual({
      numUGens: 268,
      numSynths: 3,
      numGroups: 2,
      numSynthDefs: 5,
      avgCpu: 0.12,
      peakCpu: 0.45,
      sampleRate: 44100,
      actualSampleRate: 44099.9,
    })
  })
})

describe('parseMeter', () => {
  it('splits SendPeakRMS pairs into per-channel peak and rms', () => {
    const meter = parseMeter(msg('/usyn/meter', [1001, 3, 0.8, 0.4, 0.7, 0.3]))
    expect(meter.peaks).toEqual([0.8, 0.7])
    expect(meter.rms).toEqual([0.4, 0.3])
  })

  it('handles mono and empty frames without throwing', () => {
    expect(parseMeter(msg('/usyn/meter', [1001, 3, 0.5, 0.2]))).toEqual({
      peaks: [0.5],
      rms: [0.2],
    })
    expect(parseMeter(msg('/usyn/meter', [1001, 3]))).toEqual({ peaks: [], rms: [] })
  })
})

/**
 * Real loopback sockets, no SC: `scsynth` is the server's target, `stranger`
 * is any other local process. Each case sends the forgery FIRST, then the
 * genuine packet — a filter-less ScServer would take the forgery.
 */
describe('ScServer accepts packets only from the scsynth port', () => {
  let session: OscUdpPort
  let scsynth: OscUdpPort
  let stranger: OscUdpPort
  let server: ScServer

  beforeEach(async () => {
    session = new OscUdpPort()
    scsynth = new OscUdpPort()
    stranger = new OscUdpPort()
    await Promise.all([session.open(), scsynth.open(), stranger.open()])
    server = new ScServer(session, { host: '127.0.0.1', port: scsynth.port })
  })

  afterEach(async () => {
    server.dispose()
    await Promise.all([session.close(), scsynth.close(), stranger.close()])
  })

  const statusReply = (numUGens: number): OscMessage => ({
    address: '/status.reply',
    args: [1, numUGens, 3, 2, 5, 0.1, 0.2, 48000, 48000.5],
  })

  it('ignores a forged /status.reply from a stranger port', async () => {
    scsynth.on('message', (packet, rinfo) => {
      if (!('address' in packet) || packet.address !== '/status') return
      stranger.send(statusReply(666), { port: session.port })
      // A beat later, so the forgery is first in line on the session socket.
      setTimeout(() => scsynth.send(statusReply(7), { port: rinfo.port }), 20)
    })
    const status = await server.status()
    expect(status.numUGens).toBe(7)
    expect(server.lastStatus?.numUGens).toBe(7)
  })

  it('ignores a forged /usyn/meter from a stranger port', async () => {
    const frames: MeterFrame[] = []
    const genuine = new Promise<void>((resolve) => {
      server.on('meter', (frame) => {
        frames.push(frame)
        if (frame.peaks[0] === 0.25) resolve()
      })
    })
    stranger.send({ address: '/usyn/meter', args: [1000, 3, 0.99, 0.9] }, { port: session.port })
    setTimeout(
      () =>
        scsynth.send(
          { address: '/usyn/meter', args: [1000, 3, 0.25, 0.125] },
          { port: session.port },
        ),
      20,
    )
    await genuine
    expect(frames).toEqual([{ peaks: [0.25], rms: [0.125] }])
  })

  it('dispose() fails a pending request at once, so a later reply from the old port is never taken', async () => {
    // After scsynth dies its port is free for anyone; a request in flight must
    // not resolve with whatever arrives from there.
    let polled: () => void = () => {}
    const reached = new Promise<void>((resolve) => {
      polled = resolve
    })
    scsynth.on('message', (packet) => {
      if ('address' in packet && packet.address === '/status') polled()
    })
    const pending = server.status(2000)
    await reached
    server.dispose()
    scsynth.send(statusReply(4242), { port: session.port })
    await expect(pending).rejects.toThrow(/disposed/)
    expect(server.lastStatus).toBeNull()
  })

  it('a disposed server sends nothing to the old port: no knobs, frees, polls or requests', async () => {
    // A SynthHandle (or ParamCoalescer) captured before scsynth died still holds
    // this object; whoever binds the freed port must hear none of it.
    const reachedOldPort: string[] = []
    scsynth.on('message', (packet) => {
      if ('address' in packet) reachedOldPort.push(packet.address)
    })
    server.dispose()

    server.sNew('usyn-test-tone', 1000, 0, 1, { freq: 440 })
    server.nSet(1000, { freq: 880 })
    server.nFree(1000)
    server.startPolling(20)
    const started = Date.now()
    await expect(server.status(2000)).rejects.toThrow(/disposed/)
    expect(Date.now() - started).toBeLessThan(500) // at once, not at the 2 s timeout
    await new Promise((resolve) => setTimeout(resolve, 150)) // several poll intervals

    expect(reachedOldPort).toEqual([])
  })

  it('emits nodeEnd for scsynth’s /n_end — never for a forged one from a stranger port', async () => {
    const ended: number[] = []
    const genuine = new Promise<void>((resolve) => {
      server.on('nodeEnd', (nodeId) => {
        ended.push(nodeId)
        if (nodeId === 1_500_000_001) resolve()
      })
    })
    // A forged /n_end would free a voice slot (and its ownership) that is still sounding.
    stranger.send(
      { address: '/n_end', args: [1_500_000_000, -1, -1, -1, 0] },
      { port: session.port },
    )
    setTimeout(
      () =>
        scsynth.send(
          { address: '/n_end', args: [1_500_000_001, -1, -1, -1, 0] },
          { port: session.port },
        ),
      20,
    )
    await genuine
    expect(ended).toEqual([1_500_000_001])
  })
})

describe('ScServer.sync', () => {
  let session: OscUdpPort
  let scsynth: OscUdpPort
  let stranger: OscUdpPort
  let server: ScServer

  beforeEach(async () => {
    session = new OscUdpPort()
    scsynth = new OscUdpPort()
    stranger = new OscUdpPort()
    await Promise.all([session.open(), scsynth.open(), stranger.open()])
    server = new ScServer(session, { host: '127.0.0.1', port: scsynth.port })
  })

  afterEach(async () => {
    server.dispose()
    await Promise.all([session.close(), scsynth.close(), stranger.close()])
  })

  it('resolves on the /synced that echoes its own id — not a stranger’s or another id', async () => {
    const ids: number[] = []
    let answered = false
    scsynth.on('message', (packet, rinfo) => {
      if (!('address' in packet) || packet.address !== '/sync') return
      const id = packet.args[0]?.value as number
      ids.push(id)
      // A forged /synced with the right id, and scsynth's reply to someone else's /sync, first.
      stranger.send({ address: '/synced', args: [id] }, { port: session.port })
      scsynth.send({ address: '/synced', args: [id + 1] }, { port: rinfo.port })
      setTimeout(() => {
        answered = true
        scsynth.send({ address: '/synced', args: [id] }, { port: rinfo.port })
      }, 30)
    })
    await server.sync()
    expect(answered).toBe(true)
    answered = false
    await server.sync()
    expect(answered).toBe(true)
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('rejects when scsynth never answers', async () => {
    await expect(server.sync(50)).rejects.toThrow(/\/synced/)
  })
})
