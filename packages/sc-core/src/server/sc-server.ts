import { splitBundle } from '../osc/encode.js'
import {
  type DecodedMessage,
  type DecodedPacket,
  isDecodedBundle,
  numericArgs,
  type OscMessage,
} from '../osc/types.js'
import type { OscSender, OscUdpPort } from '../osc/udp.js'
import { TypedEmitter } from '../util/typed-emitter.js'

export interface ServerStatus {
  readonly numUGens: number
  readonly numSynths: number
  readonly numGroups: number
  readonly numSynthDefs: number
  readonly avgCpu: number
  readonly peakCpu: number
  readonly sampleRate: number
  readonly actualSampleRate: number
}

/** scsynth's `/b_info` for one buffer; an unallocated or freed buffer reports 0 frames. */
export interface BufferInfo {
  readonly bufnum: number
  readonly frames: number
  readonly channels: number
  readonly sampleRate: number
}

export interface ChannelMeter {
  /** Per-channel linear peak values. */
  readonly peaks: number[]
  /** Per-channel linear RMS values. */
  readonly rms: number[]
}

/**
 * The master's meter, with the strips' (#96): one per engine in rail order,
 * then the reverb and the delay return (`RETURN_METER_IDS`), each post-fader
 * and stereo. Absent until a strip reported; a slot no strip has reported yet
 * reads silent.
 */
export interface MeterFrame extends ChannelMeter {
  readonly strips?: readonly ChannelMeter[]
  /**
   * The master's per-channel linear peaks before its limiter (#183): over the
   * limiter's ceiling, the limiter is working. Absent until the tap reported.
   */
  readonly prePeaks?: readonly number[]
  /** The master's loudness after its limiter (#184). Absent until it reported. */
  readonly loudness?: Loudness
}

/**
 * K-weighted loudness of what is heard (ITU-R BS.1770's filters and channel
 * sum), in dB: over the last 400 ms (momentary) and the last 3 s (short-term).
 * Silence reads `LOUDNESS_FLOOR`.
 */
export interface Loudness {
  readonly momentary: number
  readonly shortTerm: number
}

/** What silence reads: the def holds the mean square at 1e-10 (−100 dB), less BS.1770's 0.691. */
export const LOUDNESS_FLOOR = -100.691

/** The master's SendPeakRMS reply and the strips' (their replyID is the strip's meter id). */
export const METER_ADDRESS = '/usyn/meter'
export const STRIP_METER_ADDRESS = '/usyn/meter/strip'
/** The master's tap before its limiter (#183): sent just before the master's own reply, folded into it. */
export const PRE_LIMITER_METER_ADDRESS = '/usyn/meter/pre'
/** The master's loudness (#184): a SendReply of [momentary, shortTerm], folded into the master's frame too. */
export const LOUDNESS_METER_ADDRESS = '/usyn/meter/loud'
/** More strips than a tree has: a forged or stray id past this is dropped. */
const MAX_STRIP_METERS = 32
const SILENT_METER: ChannelMeter = { peaks: [], rms: [] }

/** Parse a /status.reply message: [1, nUGens, nSynths, nGroups, nDefs, avgCpu, peakCpu, nomSR, actSR]. */
export function parseStatusReply(msg: DecodedMessage): ServerStatus {
  const n = numericArgs(msg)
  return {
    numUGens: n[1] ?? 0,
    numSynths: n[2] ?? 0,
    numGroups: n[3] ?? 0,
    numSynthDefs: n[4] ?? 0,
    avgCpu: n[5] ?? 0,
    peakCpu: n[6] ?? 0,
    sampleRate: n[7] ?? 0,
    actualSampleRate: n[8] ?? 0,
  }
}

/** A synth on scsynth's node tree: its node id and SynthDef name. */
export interface TreeSynth {
  readonly node: number
  readonly def: string
}

/**
 * Parse a `/g_queryTree.reply` asked without controls — [0, group, nChildren,
 * then per node: id, nChildren (−1: a synth, followed by its def name)],
 * depth first — into the synths under the group, in tree order.
 */
export function parseQueryTreeReply(msg: DecodedMessage): TreeSynth[] {
  const args = msg.args.map((arg) => arg.value)
  const synths: TreeSynth[] = []
  for (let i = 3; i + 1 < args.length; ) {
    if (args[i + 1] === -1) {
      synths.push({ node: Number(args[i]), def: String(args[i + 2]) })
      i += 3
    } else {
      i += 2 // a group: its children follow, flattened
    }
  }
  return synths
}

/** Parse a SendPeakRMS reply: [nodeId, replyId, peak, rms, peak, rms, ...]. */
export function parseMeter(msg: DecodedMessage): MeterFrame {
  const values = numericArgs(msg).slice(2)
  const peaks: number[] = []
  const rms: number[] = []
  for (let i = 0; i + 1 < values.length; i += 2) {
    peaks.push(values[i] as number)
    rms.push(values[i + 1] as number)
  }
  return { peaks, rms }
}

/** `/s_new def nodeId addAction target [name value …]` — the one encoding, immediate or bundled. */
export function sNewMessage(
  def: string,
  nodeId: number,
  addAction: number,
  targetId: number,
  params: Readonly<Record<string, number>> = {},
): OscMessage {
  const args: (string | number)[] = [def, nodeId, addAction, targetId]
  for (const [key, value] of Object.entries(params)) args.push(key, value)
  return { address: '/s_new', args }
}

/** `/n_set nodeId [name value …]` — the one encoding, immediate or bundled. */
export function nSetMessage(nodeId: number, params: Readonly<Record<string, number>>): OscMessage {
  const args: (string | number)[] = [nodeId]
  for (const [key, value] of Object.entries(params)) args.push(key, value)
  return { address: '/n_set', args }
}

/** `/n_map`: `control` of `nodeId` reads control bus `bus` (−1 unmaps it) (#92). */
export function nMapMessage(nodeId: number, control: string, bus: number): OscMessage {
  return { address: '/n_map', args: [nodeId, control, bus] }
}

export const ADD_TO_HEAD = 0
export const ADD_TO_TAIL = 1
/** `/s_new` add action: right before the target node, in its group. */
export const ADD_BEFORE = 2
/** `/s_new` add action: right after the target node, in its group. */
export const ADD_AFTER = 3
/** The default group sclang creates inside the root node; sources belong here. */
export const DEFAULT_GROUP = 1

interface ScServerEvents {
  status: (status: ServerStatus) => void
  meter: (meter: MeterFrame) => void
  /** `/n_end`: a node ended and was freed (needs `/notify 1`). After CmdPeriod its parent is −1. */
  nodeEnd: (nodeId: number) => void
  /** `/n_go`: a node was created and started (needs `/notify 1`); a `/s_new` that failed sends none. */
  nodeGo: (nodeId: number) => void
}

/**
 * The direct-OSC fast path to scsynth: no interpreter in the loop, so a knob
 * twist is a single UDP datagram. Structural/compositional work goes through
 * sclang eval instead (see ScSession.eval).
 *
 * The session socket is reachable by any local process, so every listener here
 * takes a packet only from the scsynth address it targets: a stranger's own
 * socket can't pose as scsynth for status, meters (SendPeakRMS replies come
 * from scsynth, not sclang), node notifications or request replies. That
 * authenticates the sender, not the content — scsynth takes commands from any
 * local process, so a stranger can make the real scsynth send meters or a
 * /status.reply of its own numbers (a SendReply synth; README, Security notes).
 * Once scsynth dies its port is anyone's: the session disposes this object on
 * sclang's /usyn/serverdied, which also fails every request still in flight.
 */
export class ScServer extends TypedEmitter<ScServerEvents> {
  #pollTimer: NodeJS.Timeout | null = null
  #lastStatus: ServerStatus | null = null
  #nextSyncId = 1
  /** The tail of the `/g_queryTree` queue (`synthsIn`). */
  #treeQueries: Promise<unknown> = Promise.resolve()
  #notificationListener: (packet: DecodedPacket, from: OscSender) => void
  /** Fails a request in flight; dispose() calls every one. */
  #inFlight = new Set<(err: Error) => void>()
  #disposed = false
  /** The strips' latest meters by id, folded into the master's next frame (#96). */
  readonly #stripMeters: ChannelMeter[] = []
  /** The latest peaks before the master's limiter, folded into the master's next frame (#183). */
  #prePeaks: number[] | null = null
  /** The latest loudness figures, folded into the master's next frame (#184). */
  #loudness: Loudness | null = null

  constructor(
    private readonly udp: OscUdpPort,
    private readonly target: { host: string; port: number },
  ) {
    super()
    this.#notificationListener = (packet, from) => {
      if (isDecodedBundle(packet) || !this.#fromServer(from)) return
      if (packet.address === METER_ADDRESS) {
        // One meter event per frame: the strips and the tap before the limiter ride in the master's.
        const frame: MeterFrame = {
          ...parseMeter(packet),
          ...(this.#stripMeters.length > 0 ? { strips: [...this.#stripMeters] } : {}),
          ...(this.#prePeaks ? { prePeaks: this.#prePeaks } : {}),
          ...(this.#loudness ? { loudness: this.#loudness } : {}),
        }
        this.emit('meter', frame)
      } else if (packet.address === PRE_LIMITER_METER_ADDRESS) {
        this.#prePeaks = parseMeter(packet).peaks
      } else if (packet.address === LOUDNESS_METER_ADDRESS) {
        // [nodeId, replyId, momentary, shortTerm]; a reading that is not a number is dropped.
        const [momentary, shortTerm] = numericArgs(packet).slice(2)
        if (Number.isFinite(momentary) && Number.isFinite(shortTerm)) {
          this.#loudness = { momentary: momentary as number, shortTerm: shortTerm as number }
        }
      } else if (packet.address === STRIP_METER_ADDRESS) {
        const id = packet.args[1]?.value
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id >= MAX_STRIP_METERS) {
          return
        }
        while (this.#stripMeters.length <= id) this.#stripMeters.push(SILENT_METER)
        this.#stripMeters[id] = parseMeter(packet)
      } else if (packet.address === '/n_end' || packet.address === '/n_go') {
        const nodeId = packet.args[0]?.value
        if (typeof nodeId !== 'number') return
        this.emit(packet.address === '/n_end' ? 'nodeEnd' : 'nodeGo', nodeId)
      }
    }
    udp.on('message', this.#notificationListener)
  }

  /** Unsubscribe from the shared socket, stop polling, fail every request in
   * flight and send nothing more — MUST be called when a server generation
   * dies, or reboots stack duplicate listeners per crash and a dead scsynth's
   * port stays trusted. Handles captured earlier (SynthHandle, ParamCoalescer)
   * keep this object; after dispose their datagrams are dropped here. */
  dispose(): void {
    this.#disposed = true
    this.stopPolling()
    this.udp.off('message', this.#notificationListener)
    for (const fail of [...this.#inFlight]) fail(new Error('scsynth connection disposed'))
    this.removeAllListeners()
  }

  /** Fire-and-forget; dropped once disposed (the old port may be anyone's). */
  send(msg: OscMessage): void {
    if (this.#disposed) return
    this.udp.send(msg, this.target)
  }

  /**
   * Send `messages` as an OSC bundle that scsynth runs at `timetag` (NTP; a
   * past one runs at the next block). Over MAX_BUNDLE_DATAGRAM it goes out as
   * several datagrams split at message boundaries, all at the same timetag —
   * scsynth runs equal timetags in arrival order. Returns the datagrams sent
   * (0 once disposed). Fire-and-forget: a scheduled bundle cannot be recalled.
   */
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    if (this.#disposed) return 0
    const bundles = splitBundle(timetag, messages)
    for (const bundle of bundles) this.udp.send(bundle, this.target)
    return bundles.length
  }

  /** Send a message and await the reply at `replyAddress` (optionally filtered). */
  request(
    msg: OscMessage,
    replyAddress: string,
    timeoutMs = 3000,
    match?: (reply: DecodedMessage) => boolean,
  ): Promise<DecodedMessage> {
    return this.#exchange(
      msg,
      timeoutMs,
      `no ${replyAddress} reply within ${timeoutMs}ms`,
      (reply) => (reply.address === replyAddress && (!match || match(reply)) ? { reply } : null),
    )
  }

  /**
   * An asynchronous buffer command, bufnum first (`/b_alloc`, `/b_gen`,
   * `/b_free`, …): resolves on scsynth's `/done [address, bufnum]`, and
   * rejects at once on its `/fail [address, reason, bufnum]` — or on a `/fail`
   * for `address` that names no bufnum, which is how scsynth refuses a command
   * it can't parse (e.g. an unknown `/b_gen` generator). `/done` and `/fail`
   * go only to the sender, so only this socket's commands can match.
   */
  async bufferCommand(msg: OscMessage, timeoutMs = 10_000): Promise<void> {
    const bufnum = msg.args[0]
    if (typeof bufnum !== 'number' || !Number.isInteger(bufnum)) {
      throw new Error(`${msg.address}: the first argument must be a bufnum`)
    }
    const command = `${msg.address} ${bufnum}`
    await this.#exchange(msg, timeoutMs, `${command}: no /done within ${timeoutMs}ms`, (reply) => {
      const [address, second, third] = reply.args.map((arg) => arg.value)
      if (address !== msg.address) return null
      if (reply.address === '/done' && second === bufnum) return { reply }
      if (reply.address === '/fail' && (third === undefined || third === bufnum)) {
        return { error: new Error(`${command} failed: ${String(second ?? '').trimEnd()}`) }
      }
      return null
    })
  }

  /** `/b_query` one buffer: scsynth's `/b_info [bufnum, frames, channels, sampleRate]` for it. */
  async bufferInfo(bufnum: number, timeoutMs = 3000): Promise<BufferInfo> {
    if (!Number.isInteger(bufnum)) throw new Error(`/b_query: ${bufnum} is not a bufnum`)
    const reply = await this.request(
      { address: '/b_query', args: [bufnum] },
      '/b_info',
      timeoutMs,
      (r) => r.args[0]?.value === bufnum,
    )
    const [, frames = 0, channels = 0, sampleRate = 0] = numericArgs(reply)
    return { bufnum, frames, channels, sampleRate }
  }

  /**
   * `/b_getn` one range of a buffer: scsynth answers `/b_setn [bufnum, start,
   * count, samples…]` between two blocks, so the range is read at one instant.
   * scsynth sends it in one datagram (4096 floats measured fine on macOS).
   */
  async bufferGetn(
    bufnum: number,
    start: number,
    count: number,
    timeoutMs = 3000,
  ): Promise<Float32Array> {
    if (![bufnum, start, count].every(Number.isInteger) || count < 1) {
      throw new Error(`/b_getn: bad range ${bufnum} ${start} ${count}`)
    }
    const reply = await this.request(
      { address: '/b_getn', args: [bufnum, start, count] },
      '/b_setn',
      timeoutMs,
      (r) => r.args[0]?.value === bufnum && r.args[1]?.value === start,
    )
    const args = reply.args
    const got = args[2]?.value
    if (got !== count || args.length !== count + 3) {
      throw new Error(`/b_getn ${bufnum}: asked for ${count} samples, got ${String(got)}`)
    }
    const samples = new Float32Array(count)
    for (let i = 0; i < count; i++) {
      const value = args[i + 3]?.value
      samples[i] = typeof value === 'number' ? value : Number.NaN
    }
    return samples
  }

  /**
   * Send `msg` and settle on the first packet from scsynth that `settle` maps
   * to a reply or an error (null = not ours, keep listening).
   */
  #exchange(
    msg: OscMessage,
    timeoutMs: number,
    timeoutMessage: string,
    settle: (packet: DecodedMessage) => { reply: DecodedMessage } | { error: Error } | null,
  ): Promise<DecodedMessage> {
    if (this.#disposed) return Promise.reject(new Error('scsynth connection disposed'))
    return new Promise((resolve, reject) => {
      const onMessage = (packet: DecodedPacket, from: OscSender) => {
        if (isDecodedBundle(packet) || !this.#fromServer(from)) return
        const outcome = settle(packet)
        if (!outcome) return
        cleanup()
        if ('error' in outcome) reject(outcome.error)
        else resolve(outcome.reply)
      }
      const fail = (err: Error) => {
        cleanup()
        reject(err)
      }
      const timer = setTimeout(() => fail(new Error(timeoutMessage)), timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        this.udp.off('message', onMessage)
        this.#inFlight.delete(fail)
      }
      this.#inFlight.add(fail)
      this.udp.on('message', onMessage)
      this.send(msg)
    })
  }

  /** Register with scsynth so async replies (meters, node notifications) reach this socket. */
  async notify(): Promise<void> {
    await this.request(
      { address: '/notify', args: [1] },
      '/done',
      3000,
      (reply) => reply.args[0]?.value === '/notify',
    )
  }

  /**
   * `/sync` → `/synced`: resolves once scsynth has completed every asynchronous
   * command it received before this one — from any client, including a
   * `/d_recv` sclang sent before an eval reply (sc-reply-facts fact 3).
   */
  async sync(timeoutMs = 5000): Promise<void> {
    const id = this.#nextSyncId++
    await this.request(
      { address: '/sync', args: [id] },
      '/synced',
      timeoutMs,
      (reply) => reply.args[0]?.value === id,
    )
  }

  async status(timeoutMs = 3000): Promise<ServerStatus> {
    const reply = await this.request({ address: '/status', args: [] }, '/status.reply', timeoutMs)
    const status = parseStatusReply(reply)
    this.#lastStatus = status
    return status
  }

  /**
   * The synths under `group`, in tree order, from `/g_queryTree` (no controls).
   * One query at a time: the reply names only its group, so two queries for
   * one group in flight together would both take the first reply.
   */
  synthsIn(group: number, timeoutMs = 3000): Promise<TreeSynth[]> {
    const query = this.#treeQueries.then(async () => {
      const reply = await this.request(
        { address: '/g_queryTree', args: [group, 0] },
        '/g_queryTree.reply',
        timeoutMs,
        (r) => r.args[1]?.value === group,
      )
      return parseQueryTreeReply(reply)
    })
    this.#treeQueries = query.catch(() => {})
    return query
  }

  get lastStatus(): ServerStatus | null {
    return this.#lastStatus
  }

  sNew(
    def: string,
    nodeId: number,
    addAction: number,
    targetId: number,
    params: Record<string, number> = {},
  ): void {
    this.send(sNewMessage(def, nodeId, addAction, targetId, params))
  }

  nSet(nodeId: number, params: Record<string, number>): void {
    this.send(nSetMessage(nodeId, params))
  }

  nFree(nodeId: number): void {
    this.send({ address: '/n_free', args: [nodeId] })
  }

  startPolling(intervalMs = 500): void {
    if (this.#pollTimer || this.#disposed) return
    this.#pollTimer = setInterval(() => {
      this.status(intervalMs).then(
        (status) => this.emit('status', status),
        () => {
          /* transient timeout while the server is loaded — the watchdog is the session's job */
        },
      )
    }, intervalMs)
    this.#pollTimer.unref()
  }

  stopPolling(): void {
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer)
      this.#pollTimer = null
    }
  }

  #fromServer(from: OscSender): boolean {
    return from.address === this.target.host && from.port === this.target.port
  }
}
