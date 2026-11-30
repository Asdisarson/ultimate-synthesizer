import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_BUNDLE_DATAGRAM } from '../osc/encode.js'
import { ntpTimetag } from '../osc/timetag.js'
import {
  type DecodedBundle,
  type DecodedMessage,
  type DecodedPacket,
  isDecodedBundle,
  type OscMessage,
} from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import {
  type MeterFrame,
  nSetMessage,
  parseMeter,
  parseQueryTreeReply,
  parseStatusReply,
  ScServer,
  sNewMessage,
} from './sc-server.js'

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

describe('parseQueryTreeReply', () => {
  it('lists the synths under the group, in tree order, with their def names', () => {
    const reply = msg('/g_queryTree.reply', [
      0,
      999990008,
      3,
      1400000004,
      -1,
      'usyn-insert-eq',
      999990010,
      -1,
      'usyn-strip',
      999990011,
      -1,
      'usyn-strip',
    ])
    expect(parseQueryTreeReply(reply)).toEqual([
      { node: 1400000004, def: 'usyn-insert-eq' },
      { node: 999990010, def: 'usyn-strip' },
      { node: 999990011, def: 'usyn-strip' },
    ])
  })

  it('walks into nested groups and answers an empty group with nothing', () => {
    const nested = msg('/g_queryTree.reply', [0, 1, 2, 5, 1, 7, -1, 'a', 8, -1, 'b'])
    expect(parseQueryTreeReply(nested)).toEqual([
      { node: 7, def: 'a' },
      { node: 8, def: 'b' },
    ])
    expect(parseQueryTreeReply(msg('/g_queryTree.reply', [0, 1, 0]))).toEqual([])
  })
})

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

  it("folds the strips' meters into the master's next frame, by id, and drops a stray id (#96)", async () => {
    const frames: MeterFrame[] = []
    const two = new Promise<void>((resolve) => {
      server.on('meter', (frame) => {
        frames.push(frame)
        if (frames.length === 2) resolve()
      })
    })
    const send = (address: string, args: number[]) =>
      scsynth.send({ address, args }, { port: session.port })
    // Before any strip reported: the master's frame alone.
    // Values a float32 carries exactly.
    send('/usyn/meter', [1000, 3, 0.5, 0.25])
    setTimeout(() => {
      send('/usyn/meter/strip', [999_990_011, 1, 0.75, 0.375, 0.875, 0.125])
      send('/usyn/meter/strip', [999_990_099, 64, 0.5, 0.5]) // past MAX_STRIP_METERS: dropped
      send('/usyn/meter/strip', [999_990_098, -1, 0.5, 0.5]) // not an id
      send('/usyn/meter', [1000, 3, 0.625, 0.3125])
    }, 20)
    await two
    expect(frames[0]).toEqual({ peaks: [0.5], rms: [0.25] })
    expect(frames[1]).toEqual({
      peaks: [0.625],
      rms: [0.3125],
      // Strip 0 never reported: silent, so index 1 is FM's.
      strips: [
        { peaks: [], rms: [] },
        { peaks: [0.75, 0.875], rms: [0.375, 0.125] },
      ],
    })
  })

  it("folds the peaks before the master's limiter into the master's next frame: still one event per frame (#183)", async () => {
    const frames: MeterFrame[] = []
    const two = new Promise<void>((resolve) => {
      server.on('meter', (frame) => {
        frames.push(frame)
        if (frames.length === 2) resolve()
      })
    })
    const send = (address: string, args: number[]) =>
      scsynth.send({ address, args }, { port: session.port })
    send('/usyn/meter', [1000, 3, 0.5, 0.25])
    setTimeout(() => {
      // The tap is its own reply, sent before the master's: no event of its own.
      send('/usyn/meter/pre', [1000, 3, 1.5, 0.75, 1.25, 0.5])
      send('/usyn/meter', [1000, 3, 0.75, 0.375])
    }, 20)
    await two
    expect(frames[0]).toEqual({ peaks: [0.5], rms: [0.25] })
    expect(frames[1]).toEqual({ peaks: [0.75], rms: [0.375], prePeaks: [1.5, 1.25] })
    expect(frames).toHaveLength(2)
  })

  it("folds the master's loudness into its next frame, and drops a reading that is not a number (#184)", async () => {
    const frames: MeterFrame[] = []
    const three = new Promise<void>((resolve) => {
      server.on('meter', (frame) => {
        frames.push(frame)
        if (frames.length === 3) resolve()
      })
    })
    const send = (address: string, args: number[]) =>
      scsynth.send({ address, args }, { port: session.port })
    send('/usyn/meter', [1000, 3, 0.5, 0.25])
    setTimeout(() => {
      send('/usyn/meter/loud', [1000, -1, -23.5, -24.25])
      send('/usyn/meter', [1000, 3, 0.5, 0.25])
      send('/usyn/meter/loud', [1000, -1, Number.NaN, -24])
      send('/usyn/meter', [1000, 3, 0.5, 0.25])
    }, 20)
    await three
    expect(frames[0]?.loudness).toBeUndefined()
    expect(frames[1]?.loudness).toEqual({ momentary: -23.5, shortTerm: -24.25 })
    // The bad reading changed nothing: the last good one stands.
    expect(frames[2]?.loudness).toEqual({ momentary: -23.5, shortTerm: -24.25 })
    expect(frames).toHaveLength(3)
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

  it('emits nodeGo for scsynth’s /n_go (a node started) — never for a forged one', async () => {
    const started: number[] = []
    const genuine = new Promise<void>((resolve) => {
      server.on('nodeGo', (nodeId) => {
        started.push(nodeId)
        if (nodeId === 1_500_000_003) resolve()
      })
    })
    stranger.send({ address: '/n_go', args: [1_500_000_002, 1, -1, -1, 0] }, { port: session.port })
    setTimeout(
      () =>
        scsynth.send(
          { address: '/n_go', args: [1_500_000_003, 1, -1, -1, 0] },
          { port: session.port },
        ),
      20,
    )
    await genuine
    expect(started).toEqual([1_500_000_003])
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

describe('ScServer.bufferCommand', () => {
  let session: OscUdpPort
  let scsynth: OscUdpPort
  let stranger: OscUdpPort
  let server: ScServer
  /** Set the moment scsynth sends the genuine reply (after every decoy). */
  let genuineSent: boolean

  beforeEach(async () => {
    session = new OscUdpPort()
    scsynth = new OscUdpPort()
    stranger = new OscUdpPort()
    await Promise.all([session.open(), scsynth.open(), stranger.open()])
    server = new ScServer(session, { host: '127.0.0.1', port: scsynth.port })
    genuineSent = false
  })

  afterEach(async () => {
    server.dispose()
    await Promise.all([session.close(), scsynth.close(), stranger.close()])
  })

  /**
   * scsynth answers `address` with `replies(bufnum)`: every reply but the last
   * is a decoy scsynth sends at once; the last one comes from a stranger at
   * once, and from scsynth 30 ms later.
   */
  function answer(address: string, replies: (bufnum: number) => OscMessage[]): void {
    scsynth.on('message', (packet, rinfo) => {
      if (!('address' in packet) || packet.address !== address) return
      const all = replies(packet.args[0]?.value as number)
      const genuine = all.at(-1) as OscMessage
      for (const decoy of all.slice(0, -1)) scsynth.send(decoy, { port: rinfo.port })
      stranger.send(genuine, { port: session.port })
      setTimeout(() => {
        genuineSent = true
        scsynth.send(genuine, { port: rinfo.port })
      }, 30)
    })
  }

  it('resolves on scsynth’s /done for its own command and bufnum — not another bufnum, command or sender', async () => {
    answer('/b_alloc', (bufnum) => [
      { address: '/done', args: ['/b_alloc', bufnum + 1] },
      { address: '/done', args: ['/b_gen', bufnum] },
      { address: '/done', args: ['/b_alloc', bufnum] },
    ])
    await server.bufferCommand({ address: '/b_alloc', args: [256, 2048, 1] }, 2000)
    expect(genuineSent).toBe(true)
  })

  it('rejects at once on scsynth’s /fail for its bufnum, with the reason (newline trimmed)', async () => {
    answer('/b_alloc', (bufnum) => [
      { address: '/fail', args: ['/b_alloc', 'someone else’s\n', bufnum + 1] },
      { address: '/fail', args: ['/b_gen', 'another command\n', bufnum] },
      { address: '/fail', args: ['/b_alloc', 'out of memory\n', bufnum] },
    ])
    const started = Date.now()
    await expect(
      server.bufferCommand({ address: '/b_alloc', args: [300, 2048, 1] }, 2000),
    ).rejects.toThrow(/^\/b_alloc 300 failed: out of memory$/)
    expect(genuineSent).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('takes a /fail that names no bufnum — scsynth could not parse the command — as its own', async () => {
    answer('/b_gen', () => [
      { address: '/fail', args: ['/b_free', 'not mine'] },
      { address: '/fail', args: ['/b_gen', 'Buffer generator not found'] },
    ])
    await expect(
      server.bufferCommand({ address: '/b_gen', args: [256, 'nonsense', 7, 1] }, 2000),
    ).rejects.toThrow(/^\/b_gen 256 failed: Buffer generator not found$/)
    expect(genuineSent).toBe(true)
  })

  it('rejects when scsynth never answers', async () => {
    await expect(
      server.bufferCommand({ address: '/b_alloc', args: [256, 2048, 1] }, 50),
    ).rejects.toThrow(/\/b_alloc 256.*\/done/)
  })

  it('refuses a command whose first argument is not a bufnum, sending nothing', async () => {
    const seen: string[] = []
    scsynth.on('message', (packet) => {
      if ('address' in packet) seen.push(packet.address)
    })
    await expect(server.bufferCommand({ address: '/b_alloc', args: ['x', 2048] })).rejects.toThrow(
      /bufnum/,
    )
    await expect(server.bufferCommand({ address: '/b_alloc', args: [1.5, 2048] })).rejects.toThrow(
      /bufnum/,
    )
    await expect(server.bufferCommand({ address: '/b_alloc', args: [] })).rejects.toThrow(/bufnum/)
    // A round trip: anything sent before it has arrived by the time it times out.
    await server.sync(100).catch(() => {})
    expect(seen).toEqual(['/sync'])
  })

  it('a disposed server sends nothing and rejects at once', async () => {
    const seen: string[] = []
    scsynth.on('message', (packet) => {
      if ('address' in packet) seen.push(packet.address)
    })
    server.dispose()
    const started = Date.now()
    await expect(
      server.bufferCommand({ address: '/b_alloc', args: [256, 2048, 1] }, 2000),
    ).rejects.toThrow(/disposed/)
    expect(Date.now() - started).toBeLessThan(500)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen).toEqual([])
  })
})

describe('ScServer.bufferInfo', () => {
  let session: OscUdpPort
  let scsynth: OscUdpPort
  let server: ScServer

  beforeEach(async () => {
    session = new OscUdpPort()
    scsynth = new OscUdpPort()
    await Promise.all([session.open(), scsynth.open()])
    server = new ScServer(session, { host: '127.0.0.1', port: scsynth.port })
  })

  afterEach(async () => {
    server.dispose()
    await Promise.all([session.close(), scsynth.close()])
  })

  it('answers /b_query with the /b_info for its bufnum (frames, channels, sample rate)', async () => {
    scsynth.on('message', (packet, rinfo) => {
      if (!('address' in packet) || packet.address !== '/b_query') return
      const bufnum = packet.args[0]?.value as number
      // Another bufnum's info first: it must not settle the query.
      scsynth.send(
        { address: '/b_info', args: [bufnum + 1, 1, 1, { type: 'f', value: 8000 }] },
        { port: rinfo.port },
      )
      scsynth.send(
        { address: '/b_info', args: [bufnum, 188_893, 1, { type: 'f', value: 44_100 }] },
        { port: rinfo.port },
      )
    })
    expect(await server.bufferInfo(300, 2000)).toEqual({
      bufnum: 300,
      frames: 188_893,
      channels: 1,
      sampleRate: 44_100,
    })
  })

  it('rejects a non-integer bufnum, and when scsynth never answers', async () => {
    await expect(server.bufferInfo(1.5)).rejects.toThrow(/bufnum/)
    await expect(server.bufferInfo(300, 50)).rejects.toThrow(/b_info/)
  })
})

describe('ScServer.sendBundle', () => {
  let session: OscUdpPort
  let scsynth: OscUdpPort
  let server: ScServer
  let received: DecodedPacket[]

  beforeEach(async () => {
    session = new OscUdpPort()
    scsynth = new OscUdpPort()
    await Promise.all([session.open(), scsynth.open()])
    server = new ScServer(session, { host: '127.0.0.1', port: scsynth.port })
    received = []
    scsynth.on('message', (packet) => received.push(packet))
  })

  afterEach(async () => {
    server.dispose()
    await Promise.all([session.close(), scsynth.close()])
  })

  async function arrived(count: number): Promise<void> {
    for (let i = 0; i < 100 && received.length < count; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  it('sends the messages as one bundle at the timetag, in order', async () => {
    const timetag = ntpTimetag(1_700_000_000_123.25)
    const messages = [
      sNewMessage('usyn-fm', 1001, 1, 7, { freq: 440 }),
      nSetMessage(1001, { gate: 0 }),
    ]
    expect(server.sendBundle(timetag, messages)).toBe(1)
    await arrived(1)
    expect(received).toHaveLength(1)
    const bundle = received[0] as DecodedBundle
    expect(isDecodedBundle(bundle)).toBe(true)
    expect(bundle.timetag).toBe(timetag)
    expect(bundle.packets.map((p) => (p as DecodedMessage).address)).toEqual(['/s_new', '/n_set'])
    const sNew = bundle.packets[0] as DecodedMessage
    expect(sNew.args.map((a) => a.value)).toEqual(['usyn-fm', 1001, 1, 7, 'freq', 440])
  })

  it('splits a bundle over the 9216-byte ceiling into datagrams that all arrive, same timetag, same order', async () => {
    const timetag = ntpTimetag(1_700_000_000_500)
    const params = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`param${i}`, i + 0.5]))
    const messages = Array.from({ length: 64 }, (_, i) =>
      sNewMessage('usyn-additive', 2000 + i, 1, 7, params),
    )
    const datagrams = server.sendBundle(timetag, messages)
    expect(datagrams).toBeGreaterThan(1)
    await arrived(datagrams)
    expect(received).toHaveLength(datagrams)
    const bundles = received as DecodedBundle[]
    expect(bundles.every((b) => isDecodedBundle(b) && b.timetag === timetag)).toBe(true)
    const ids = bundles.flatMap((b) => b.packets.map((p) => (p as DecodedMessage).args[1]?.value))
    expect(ids).toEqual(messages.map((_, i) => 2000 + i))
    expect(MAX_BUNDLE_DATAGRAM).toBe(9216)
  })

  it('a disposed server sends no bundle', async () => {
    server.dispose()
    expect(server.sendBundle(ntpTimetag(Date.now() + 50), [nSetMessage(1, { gate: 0 })])).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(received).toEqual([])
  })

  it('sNew and nSet send the same messages the builders make', async () => {
    server.sNew('usyn-fm', 1001, 1, 7, { freq: 440, amp: 0.5 })
    server.nSet(1001, { gate: 0 })
    await arrived(2)
    const plain = (m: OscMessage) => ({ address: m.address, args: m.args })
    const decoded = (received as DecodedMessage[]).map((m) => ({
      address: m.address,
      args: m.args.map((a) => a.value),
    }))
    expect(decoded).toEqual([
      plain(sNewMessage('usyn-fm', 1001, 1, 7, { freq: 440, amp: 0.5 })),
      plain(nSetMessage(1001, { gate: 0 })),
    ])
  })
})
