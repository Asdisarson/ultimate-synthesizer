import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getSystemErrorMap, promisify } from 'node:util'
import { analyzeWavFile, type WavAnalysis } from './audio/analyze.js'
import { type AudioDeviceEvent, AudioDeviceMonitor } from './audio/device-monitor.js'
import { defaultOutputName, deviceFailureLine, ScDeviceError } from './audio/devices.js'
import { benchSynthDefs } from './bench/defs.js'
import {
  applyMasterPatch,
  DEFAULT_MASTER_SECTION,
  isDefaultMasterSection,
  type MasterPatch,
  type MasterSection,
  masterPatchSchema,
} from './engines/mix/master.js'
import {
  buildInstallCode,
  engineSynthDefs,
  insertSynthDefs,
  modulationSynthDefs,
  parseInstallReply,
  returnSynthDefs,
  type SynthDefFailure,
} from './engines/synthdefs.js'
import { classLibraryDirFor, findSclang, ugenPluginsDirFor } from './find-sc.js'
import { buildBootstrap, buildSclangConf } from './lang/bootstrap.js'
import { EVAL_REPLY_STATUS, type EvalResult, PendingEvals } from './lang/eval-protocol.js'
import { acceptLangMessage } from './lang/lang-auth.js'
import { PostBuffer } from './lang/post-buffer.js'
import { SclangProcess } from './lang/sclang-process.js'
import { OscDropLog } from './osc/drop-log.js'
import {
  type DecodedMessage,
  isDecodedBundle,
  type OscMessage,
  type TaggedOscArg,
} from './osc/types.js'
import { type OscSender, OscUdpPort } from './osc/udp.js'
import { metronomeSynthDefs } from './perform/metronome-def.js'
import {
  type AudioBusSet,
  type BlockAllocator,
  BufnumAllocator,
  createEffectNodeIdAllocator,
  createNodeIdAllocator,
  type MonotonicAllocator,
} from './server/allocators.js'
import { createSessionBuses } from './server/layout.js'
import {
  defaultPortLeaseDir,
  isUdpPortFree,
  leaseFreeUdpPort,
  leaseUdpPort,
  type PortLease,
} from './server/port-lease.js'
import {
  ADD_TO_HEAD,
  type BufferInfo,
  DEFAULT_GROUP,
  type MeterFrame,
  ScServer,
  type ServerStatus,
  type TreeSynth,
} from './server/sc-server.js'
import { type HeldLock, holdFileLock, lockHolderState } from './util/file-lock.js'
import { TypedEmitter } from './util/typed-emitter.js'

export type SessionState = 'idle' | 'booting' | 'ready' | 'crashed' | 'disposed'

export interface ScSessionOptions {
  readonly sclangPath?: string
  /**
   * Explicit scsynth UDP port; default scans from 57117 (57110 is left for a
   * user-launched SC IDE). Either way the session leases it (port-lease.ts): a
   * port another live session holds is refused.
   */
  readonly scsynthPort?: number
  /**
   * The range a scanned scsynth port (no `scsynthPort`) is leased from.
   * Default 57117..57140. Tests that fake scsynth scan a range of their own,
   * away from SuperCollider's.
   */
  readonly scsynthPortScan?: { readonly start: number; readonly end: number }
  readonly numOutputChannels?: number
  /**
   * Scratch, config and pids files, and sclang's own HOME. scsynth can't touch
   * it. One live session per run dir: the session holds `session.lock` in it
   * for as long as it lives, and another session refuses to boot there.
   */
  readonly runDir?: string
  /**
   * Where sessions record the scsynth ports they hold. Every session that must
   * not collide with another has to share it: the default, one dir per user
   * (`defaultPortLeaseDir`), is right for all of them — the app, headless MCP,
   * hermetic app instances, test runs. Tests that fake scsynth use their own.
   */
  readonly portLeaseDir?: string
  /**
   * The only dir scsynth's file commands reach (`-P`): `recordings/` here, and
   * the sample copies the sampler loads. Anything else in it is writable — any
   * bytes — by any local user, through scsynth's open command port, so it must
   * hold nothing that is read as code or config. Default `<support dir>/audio`.
   */
  readonly audioDir?: string
  /**
   * The one dir scsynth loads UGen plugins from (`-U`, exclusive). Default: the
   * core plugins dir of the SuperCollider install sclang belongs to
   * (`ugenPluginsDirFor`). No Extensions dir or SC_PLUGIN_PATH dir is loaded.
   */
  readonly ugenPluginsDir?: string
  /**
   * Picks sclang's `-u` port, afresh on every (re)boot. Default: the first free
   * port in 57200..57230, never 57120 (findFreeLangPort). A test that plays
   * sclang binds its own socket to port 0 and returns the port it got: held all
   * along, so no other process can take it between the pick and the bind.
   */
  readonly langPort?: () => Promise<number>
  readonly bootTimeoutMs?: number
  /**
   * Where engine state and user presets live (`state.json`, `presets.json` —
   * see EngineStore). The session never reads or writes them: engine state
   * outlives sessions, so the session's owner opens the store before the first
   * boot. This carries the dir beside the session's other paths. Default
   * `defaultStateDir()`, which the app and headless MCP share.
   */
  readonly stateDir?: string
  /**
   * The audio output device scsynth boots on, as macOS names it (#65), or
   * null for macOS's default output, which scsynth follows by its HAL id
   * (lang/bootstrap.ts `buildDeviceBlock`). Either way scsynth's input side
   * is a device without inputs, never the default input — the mic. A pinned
   * device that can't be used fails the boot with ScDeviceError (`missing`,
   * `notSelectable`). Absent (undefined): `USYN_TEST_AUDIO_DEVICE` (TEST RUNS
   * ONLY — the integration setup's device; nothing else may set it), else the
   * default output. Null ignores that variable.
   */
  readonly outputDevice?: string | null
  /**
   * The name of macOS's default output now, asked at each boot on a pinned
   * device only: a Bluetooth headset lists two devices under one name, and
   * scsynth can be pointed at one only through the default output. Default
   * `defaultOutputName` (system_profiler); a failure counts as "not the
   * default". A seam for tests.
   */
  readonly defaultOutputDevice?: () => Promise<string | null>
  /**
   * The waits before each further try when scsynth could not start its audio
   * device (a /usyn/bootfailed while its port is free: it ended before it
   * could bind it): one try per entry after the first. Default 1 s, then 2 s.
   * A seam for tests.
   */
  readonly deviceRetryDelaysMs?: readonly number[]
}

/** Test runs only: the output device a session boots on when none is given (ScSessionOptions.outputDevice). */
export const TEST_AUDIO_DEVICE_ENV = 'USYN_TEST_AUDIO_DEVICE'

export interface RecordingResult {
  readonly path: string
  readonly seconds: number
  readonly analysis: WavAnalysis
}

export interface SynthHandle {
  readonly nodeId: number
  set(params: Record<string, number>): void
  /** Close the gate; the envelope releases and the node frees itself. */
  release(): void
  free(): void
}

export interface RecordOptions {
  readonly seconds: number
  readonly name?: string
  /** Called once the recorder is running (`/usyn/recstarted`) — start the notes to capture here. */
  readonly onStarted?: () => void
}

/** Why the mono check changed (#188): the user switched it, or a recording starting switched it off. */
export type MonoReason = 'user' | 'recording'

export interface ScSessionEvents {
  state: (state: SessionState, detail?: string) => void
  /** The mono check went on or off (#188). */
  masterMono: (on: boolean, reason: MonoReason) => void
  post: (line: string) => void
  status: (status: ServerStatus) => void
  meter: (meter: MeterFrame) => void
  /**
   * The node tree (engine groups + `usyn-master`) is on the server: once per
   * boot, right after `ready`, and again after every CmdPeriod rebuild.
   */
  master: (nodeId: number) => void
  /**
   * A CmdPeriod began (`/usyn/cmdperiod`), just before its `/clearSched`
   * drops every bundle queued in scsynth; `era` is the one its tree rebuild
   * (`master`) will report.
   */
  cmdPeriod: (era: number) => void
  /**
   * scsynth freed a node (`/n_end`) — every node, including each one CmdPeriod
   * frees (with parent −1, so attribute it by id alone). A new scsynth
   * generation sends none for the old one's nodes.
   */
  nodeEnd: (nodeId: number) => void
  /** scsynth started a node (`/n_go`); a `/s_new` it `/fail`ed sends none (and no `/n_end`). */
  nodeGo: (nodeId: number) => void
  /**
   * The audio device stopped running (`stalled`: an actual rate of ~0, or no
   * /status reply for 3 polls in a row) or its nominal rate moved off the
   * boot's (`rateChanged`), while ready (#65; audio/device-monitor.ts).
   */
  audioDevice: (event: AudioDeviceEvent) => void
}

export function defaultAppSupportDir(): string {
  return join(homedir(), 'Library', 'Application Support', 'ultimate-synthesizer')
}

/**
 * Engine state + user presets: the support dir itself, beside settings.json —
 * one place the app and headless MCP both read, so presets follow the user
 * across modes. Never under `run*` (per-mode scratch) or the audio dir (which
 * scsynth's open command port can write).
 */
export function defaultStateDir(): string {
  return defaultAppSupportDir()
}

const SCSYNTH_PORT_SCAN_START = 57117
const SCSYNTH_PORT_SCAN_END = 57140
const SCLANG_PORT_SCAN_START = 57200
const SCLANG_PORT_SCAN_END = 57230
/** sclang's IDE-default UDP port — binding it was the predecessor's fatal bug. */
const SCLANG_DEFAULT_PORT = 57120

const MAX_REBOOT_ATTEMPTS = 3
/**
 * Scanned scsynth ports one boot tries: a port another process took between
 * the lease's probe and scsynth's bind (/usyn/bootfailed) is given up for the
 * next — a few times, never forever.
 */
const SCSYNTH_PORT_ATTEMPTS = 3
/** The waits before the 2nd and 3rd try at a boot whose audio device would not start (#65). */
const DEVICE_RETRY_DELAYS_MS: readonly number[] = [1000, 2000]
/** Building + sending every engine SynthDef; far below the boot timeout, so a hang is reported. */
const INSTALL_EVAL_TIMEOUT_MS = 30_000
const INSTALL_SYNC_TIMEOUT_MS = 10_000
/** How long stopAll waits for ServerTree to rebuild the node tree after CmdPeriod. */
const TREE_REBUILD_TIMEOUT_MS = 10_000
/** scsynth's /status poll; the audio device watch ticks at the same rate. */
const STATUS_POLL_MS = 500

interface PendingRecording {
  resolve: (path: string) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  onStarted?: () => void
}

/** A stopAll waiting for the tree rebuilt in (at least) its CmdPeriod's era. */
interface TreeWaiter {
  readonly era: number
  readonly resolve: () => void
  readonly reject: (err: Error) => void
  readonly timer: NodeJS.Timeout
}

/**
 * One live SuperCollider session: an sclang interpreter (which boots and owns
 * scsynth) plus a direct OSC fast path to that scsynth. sclang eval reaches
 * 100% of SuperCollider; the OSC path keeps knob control off the interpreter.
 *
 * All sclang control is OSC to its own UDP port (SC 3.14 ignores piped stdin);
 * eval code travels via a scratch file, serialized one-at-a-time.
 */
export class ScSession extends TypedEmitter<ScSessionEvents> {
  #state: SessionState = 'idle'
  #udp = new OscUdpPort()
  #proc: SclangProcess | null = null
  #server: ScServer | null = null
  #pendingEvals = new PendingEvals()
  #pendingRecordings = new Map<string, PendingRecording>()
  #postBuffer = new PostBuffer()
  #nodeIds: BlockAllocator = createNodeIdAllocator()
  #masterNodeId: number | null = null
  /** CmdPeriod.era of the newest node tree sclang reported; a fresh sclang starts at 0. */
  #treeEra = 0
  #treeWaiters = new Set<TreeWaiter>()
  #synthDefFailures: readonly SynthDefFailure[] = []
  #resourceDir: string | null = null
  #bufnums = new BufnumAllocator()
  /** Set in the constructor, once the output channel count is known. */
  #buses: AudioBusSet
  /** Effect node ids (inserts #90, returns #91) for the scsynth running now: never reused, a fresh range per scsynth. */
  #effectNodeIds: MonotonicAllocator = createEffectNodeIdAllocator()
  /**
   * This boot's scsynth: recorded once sclang reports starting it and the
   * session has checked it is in sclang's process group (/usyn/scsynthpid),
   * then the one /usyn/ready names. Null until then, and after it died.
   */
  #scsynthPid: number | null = null
  /** When #scsynthPid was adopted: a process started later reuses the pid. */
  #scsynthAdoptedMs = 0
  /** The check of the last /usyn/scsynthpid, in flight; reaping awaits it, so it can't miss its pid. */
  #scsynthReport: Promise<void> = Promise.resolve()
  #masterMono = false
  #desiredVolumeDb = 0
  /** The master section's settings (#89): kept for this session's life, restored on every tree. */
  #masterSection: MasterSection = DEFAULT_MASTER_SECTION
  #rebootAttempts = 0
  #disposed = false
  #evalQueue: Promise<unknown> = Promise.resolve()
  /**
   * Authenticates both directions of sclang OSC. Drawn afresh on every (re)boot,
   * so a token stolen during one boot can't forge the next boot's /usyn/ready.
   * Empty only before the first boot, when no socket listener exists yet.
   */
  #token = ''
  /** The -u port sclang is told to bind; chosen afresh on every (re)boot. */
  #requestedLangPort = 0
  /**
   * The port sclang proved it holds: learned from this boot's token-verified
   * /usyn/ready (sclang silently falls back to -u + 1…9 when -u is taken).
   * Null until then — nothing is sent to sclang, and only /usyn/ready accepted.
   */
  #langPort: number | null = null
  #onReady: ((payload: readonly TaggedOscArg[]) => void) | null = null
  /** sclang's token-verified /usyn/bootfailed: this boot's scsynth ended before it booted. */
  #onBootFailed: (() => void) | null = null
  /** sclang's token-verified /usyn/nodevice: no output device matches this boot's. */
  #onNoDevice: ((reason: string) => void) | null = null
  /** Ends the boot's ready-wait (its timer and callbacks) when the boot ends any other way. */
  #cancelReadyWait: (() => void) | null = null
  /** The output device this boot pinned (ScSessionOptions.outputDevice); null: macOS's default output. */
  #bootDevice: string | null = null
  /** Whether the pinned device was macOS's default output when this boot began. */
  #bootDeviceIsDefault = false
  /** sclang's /usyn/degraded reason for this boot: no donor device, booted on the system defaults. */
  #bootDegraded: string | null = null
  /** What sclang (and the scsynth it runs) printed during this attempt: why it failed. */
  #attemptLines: string[] = []
  readonly #outputDevice: string | null | undefined
  readonly #defaultOutputDevice: () => Promise<string | null>
  readonly #deviceRetryDelaysMs: readonly number[]
  readonly #deviceMonitor = new AudioDeviceMonitor()
  #deviceWatch: NodeJS.Timeout | null = null
  #scsynthPort = 0
  /** This boot's scsynth port, held against every other session until dispose (port-lease.ts). */
  #portLease: PortLease | null = null
  /** `<runDir>/session.lock`: the run dir is this session's, from its first boot until dispose. */
  #runLease: HeldLock | null = null
  #udpWired = false
  /**
   * The pids.json writes, chained so the last one called lands last (each reads
   * the pids when it runs); dispose() awaits it so its rm can't be undone.
   */
  #pidsWrite: Promise<void> = Promise.resolve()
  /**
   * sclang's token-verified /usyn/serverdied landed between this boot's
   * /usyn/ready and ready: #boot() fails instead of reporting ready.
   */
  #scsynthDiedDuringBoot = false

  readonly sclangPath: string
  readonly numOutputChannels: number
  readonly runDir: string
  readonly audioDir: string
  /** `<audioDir>/recordings`: scsynth writes recordings itself, so they live in its dir. */
  readonly recordingsDir: string
  /** scsynth's only UGen plugins dir (`-U`). */
  readonly ugenPluginsDir: string
  readonly bootTimeoutMs: number
  #requestedScsynthPort: number | undefined
  readonly #scsynthScan: { readonly start: number; readonly end: number }
  /** See ScSessionOptions.stateDir — carried, never touched by the session. */
  readonly stateDir: string
  readonly portLeaseDir: string
  readonly #pickLangPort: () => Promise<number>

  private constructor(opts: ScSessionOptions) {
    super()
    // Removed in #37. Ignored, it would leave audioDir at its default — the real
    // support dir — so a caller that still passes it (a test, say) would record
    // there silently. Test files aren't typechecked: for them this is the check.
    if ('recordingsDir' in opts) {
      throw new Error(
        'ScSession: the recordingsDir option was removed; pass audioDir instead (recordings go to <audioDir>/recordings)',
      )
    }
    this.sclangPath = findSclang(opts.sclangPath)
    this.numOutputChannels = opts.numOutputChannels ?? 2
    this.#buses = this.#newBuses()
    this.runDir = opts.runDir ?? join(defaultAppSupportDir(), 'run')
    this.audioDir = opts.audioDir ?? join(defaultAppSupportDir(), 'audio')
    this.recordingsDir = join(this.audioDir, 'recordings')
    this.ugenPluginsDir = opts.ugenPluginsDir ?? ugenPluginsDirFor(this.sclangPath)
    this.bootTimeoutMs = opts.bootTimeoutMs ?? 90_000
    this.#requestedScsynthPort = opts.scsynthPort
    this.#scsynthScan = opts.scsynthPortScan ?? {
      start: SCSYNTH_PORT_SCAN_START,
      end: SCSYNTH_PORT_SCAN_END,
    }
    this.stateDir = opts.stateDir ?? defaultStateDir()
    this.portLeaseDir = opts.portLeaseDir ?? defaultPortLeaseDir()
    this.#pickLangPort =
      opts.langPort ?? (() => findFreeLangPort(SCLANG_PORT_SCAN_START, SCLANG_PORT_SCAN_END))
    this.#outputDevice = opts.outputDevice
    this.#defaultOutputDevice = opts.defaultOutputDevice ?? (() => defaultOutputName())
    this.#deviceRetryDelaysMs = opts.deviceRetryDelaysMs ?? DEVICE_RETRY_DELAYS_MS
  }

  /**
   * Boot a session. `attach` runs synchronously before the boot starts, so its
   * listeners see the very first post line and state change — including the
   * output of a boot that fails (which disposes the session and rejects).
   */
  static async create(
    opts: ScSessionOptions = {},
    attach?: (session: ScSession) => void,
  ): Promise<ScSession> {
    const session = new ScSession(opts)
    attach?.(session)
    try {
      await session.#boot()
    } catch (err) {
      await session.dispose().catch(() => {})
      throw err
    }
    return session
  }

  get state(): SessionState {
    return this.#state
  }

  get scsynthPort(): number {
    return this.#scsynthPort
  }

  get masterVolumeDb(): number {
    return this.#desiredVolumeDb
  }

  /** The master section's EQ and compressor settings (#89). */
  get masterSection(): MasterSection {
    return this.#masterSection
  }

  /** Engine SynthDefs this boot could not install (empty = every engine is playable). */
  get synthDefFailures(): readonly SynthDefFailure[] {
    return this.#synthDefFailures
  }

  /**
   * The bufnums (256–1023) of the scsynth this session runs now — one set per
   * scsynth, shared by every rack that plays on it in turn, so a rack that
   * attaches after another left can't take a buffer still occupied (#19).
   */
  get bufnums(): BufnumAllocator {
    return this.#bufnums
  }

  /**
   * The buses of the scsynth this session runs now (#87): Node's share of the
   * audio and control buses, with each engine's private stereo bus reserved
   * first — the numbers the bootstrap's channel strip nodes read.
   */
  get buses(): AudioBusSet {
    return this.#buses
  }

  /** Effect node ids (inserts, returns) on the scsynth running now, never reused (one range per scsynth). */
  get effectNodeIds(): MonotonicAllocator {
    return this.#effectNodeIds
  }

  /** A fresh bus set for a new scsynth, from the layout this session boots it with. */
  #newBuses(): AudioBusSet {
    return createSessionBuses(this.numOutputChannels)
  }

  /** SuperCollider's resource dir (`Platform.resourceDir`) — `sounds/a11wlk01.wav` lives here. */
  get resourceDir(): string | null {
    return this.#resourceDir
  }

  lastStatus(): ServerStatus | null {
    return this.#server?.lastStatus ?? null
  }

  postLog(lines = 100): string[] {
    return this.#postBuffer.tail(lines)
  }

  /**
   * Evaluate sclang code. The code is written to the session's scratch file
   * and sclang is poked over OSC; the result comes back over OSC. Evals are
   * serialized — the interpreter is single-threaded anyway.
   */
  eval(code: string, timeoutMs = 10_000): Promise<EvalResult> {
    this.#assertReady()
    return this.#queueEval(code, timeoutMs, 'ready')
  }

  /** Queue an eval that runs only if the session is still `during` when its turn comes. */
  #queueEval(code: string, timeoutMs: number, during: SessionState): Promise<EvalResult> {
    const run = this.#evalQueue.then(async (): Promise<EvalResult> => {
      if (this.#state !== during) {
        return { ok: false, error: `session is ${this.#state}`, durationMs: 0 }
      }
      const id = randomUUID()
      await writeFile(this.#evalFilePath(), code, 'utf8')
      // sclang may have exited (taking its port) or dispose() begun during the
      // write — then nothing is sent and nothing is left pending.
      if (this.#disposed || this.#state !== during || this.#langPort === null) {
        const state = this.#disposed ? 'disposed' : this.#state
        return { ok: false, error: `session is ${state}`, durationMs: 0 }
      }
      const promise = this.#pendingEvals.register(id, timeoutMs)
      this.#sendToLang({ address: '/usyn/evalfile', args: [this.#token, id] })
      return promise
    })
    this.#evalQueue = run.catch(() => {})
    return run
  }

  /**
   * CmdPeriod: free all nodes, stop patterns. Resolves once ServerTree has
   * rebuilt the node tree (engine groups + master) for THIS CmdPeriod — its
   * `/usyn/master` carries the era — so a voice can be spawned right away.
   */
  async stopAll(timeoutMs = TREE_REBUILD_TIMEOUT_MS): Promise<void> {
    const result = await this.eval('CmdPeriod.run; CmdPeriod.era')
    if (!result.ok) throw new Error(result.error ?? 'CmdPeriod failed')
    const era = Number(result.result)
    if (!Number.isInteger(era)) throw new Error(`unexpected CmdPeriod.era: ${result.result}`)
    await this.#treeRebuilt(era, timeoutMs)
  }

  /** Whether the mono check is on (#188). Never stored: a new session starts with it off. */
  get masterMono(): boolean {
    return this.#masterMono
  }

  /**
   * The mono check (#188): hear the mix with its side taken out. A listening
   * aid: it is not in the master section, and `record` switches it off, so no
   * recording is ever mono because of it. Emits `masterMono` on a change.
   */
  setMasterMono(on: boolean, reason: MonoReason = 'user'): void {
    if (this.#masterMono === on) return
    this.#masterMono = on
    if (this.#server && this.#masterNodeId !== null) {
      this.#server.nSet(this.#masterNodeId, { mono: on ? 1 : 0 })
    }
    this.emit('masterMono', on, reason)
  }

  setMasterVolume(db: number): void {
    const clamped = Math.max(-90, Math.min(6, db))
    this.#desiredVolumeDb = clamped
    if (this.#server && this.#masterNodeId !== null) {
      this.#server.nSet(this.#masterNodeId, { volumeDb: clamped })
    }
  }

  /**
   * Change the master section (#89): the EQ and the glue compressor ahead of
   * the volume and the limiter. Sent at once to the master node, kept, and
   * sent again to every rebuilt tree. A bad patch throws and changes nothing.
   * Returns the settings now in force.
   */
  setMasterSection(patch: MasterPatch): MasterSection {
    const change = masterPatchSchema.parse(patch)
    this.#masterSection = applyMasterPatch(this.#masterSection, change)
    if (this.#server && this.#masterNodeId !== null && Object.keys(change).length > 0) {
      this.#server.nSet(this.#masterNodeId, { ...change })
    }
    return this.#masterSection
  }

  /** `/s_new` over the direct OSC fast path (scsynth answers with `/n_go`, or a `/fail`). */
  sNew(
    def: string,
    nodeId: number,
    addAction: number,
    targetId: number,
    params: Record<string, number> = {},
  ): void {
    this.#readyServer().sNew(def, nodeId, addAction, targetId, params)
  }

  /** `/n_set` over the direct OSC fast path — on a group, it sets every node inside. */
  nSet(nodeId: number, params: Record<string, number>): void {
    this.#readyServer().nSet(nodeId, params)
  }

  /**
   * An OSC bundle scsynth runs at `timetag` (NTP), over the direct OSC fast
   * path — split into several datagrams at the same timetag past the UDP
   * ceiling. Returns the datagrams sent. The scheduler (perform/scheduler.ts)
   * is the caller; a bundle cannot be recalled.
   */
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    return this.#readyServer().sendBundle(timetag, messages)
  }

  /**
   * An asynchronous buffer command over the direct OSC fast path, bufnum first
   * (`/b_alloc`, `/b_gen`, `/b_free`, …): resolves on scsynth's `/done`,
   * rejects with its reason on a `/fail` — and at once when scsynth goes away.
   */
  async bufferCommand(msg: OscMessage, timeoutMs?: number): Promise<void> {
    await this.#readyServer().bufferCommand(msg, timeoutMs)
  }

  /** `/b_query` one buffer over the direct OSC fast path (0 frames: unallocated or freed). */
  async bufferInfo(bufnum: number, timeoutMs?: number): Promise<BufferInfo> {
    return this.#readyServer().bufferInfo(bufnum, timeoutMs)
  }

  /** `/b_getn` one range of a buffer over the direct OSC fast path, read at one instant. */
  async bufferGetn(
    bufnum: number,
    start: number,
    count: number,
    timeoutMs?: number,
  ): Promise<Float32Array> {
    return this.#readyServer().bufferGetn(bufnum, start, count, timeoutMs)
  }

  /** `/n_free` over the direct OSC fast path. */
  nFree(nodeId: number): void {
    this.#readyServer().nFree(nodeId)
  }

  /** The node tree's `usyn-master` (the last one sclang reported); null while there is none. */
  get masterNodeId(): number | null {
    return this.#masterNodeId
  }

  /** Spawn the built-in test tone over the direct OSC fast path. */
  playTestTone(freq = 440, amp = 0.2): SynthHandle {
    this.#assertReady()
    const server = this.#server
    if (!server) throw new Error('server missing')
    const nodeId = this.#nodeIds.alloc()
    server.sNew('usyn-test-tone', nodeId, ADD_TO_HEAD, DEFAULT_GROUP, { freq, amp })
    return {
      nodeId,
      set: (params) => server.nSet(nodeId, params),
      release: () => {
        server.nSet(nodeId, { gate: 0 })
        this.#nodeIds.freeLater(nodeId, 2000)
      },
      free: () => {
        server.nFree(nodeId)
        this.#nodeIds.free(nodeId)
      },
    }
  }

  /** Record the master output to WAV and analyze it — how a caller "hears" the result. */
  async record(opts: RecordOptions): Promise<RecordingResult> {
    this.#assertReady()
    // What is recorded is the mix, never the mono check of it (#188).
    this.setMasterMono(false, 'recording')
    const seconds = Math.max(0.1, Math.min(60, opts.seconds))
    const safeName = (opts.name ?? `rec-${Date.now()}`).replace(/[^\w.-]/g, '_')
    const path = join(this.recordingsDir, safeName.endsWith('.wav') ? safeName : `${safeName}.wav`)
    const id = randomUUID()

    const recorded = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.#pendingRecordings.delete(id)
          reject(new Error(`recording did not finish within ${seconds + 15}s`))
        },
        (seconds + 15) * 1000,
      )
      this.#pendingRecordings.set(id, { resolve, reject, timer, onStarted: opts.onStarted })
    })

    this.#sendToLang({
      address: '/usyn/record',
      args: [this.#token, id, path, { type: 'f', value: seconds }],
    })
    const finalPath = await recorded
    const analysis = await analyzeWavFile(finalPath)
    return { path: finalPath, seconds, analysis }
  }

  /** The synths under `group` on scsynth's tree right now (`/g_queryTree`). */
  async synthsIn(group: number, timeoutMs?: number): Promise<TreeSynth[]> {
    this.#assertReady()
    const server = this.#server
    if (!server) throw new Error('server missing')
    return server.synthsIn(group, timeoutMs)
  }

  async status(): Promise<ServerStatus> {
    this.#assertReady()
    const server = this.#server
    if (!server) throw new Error('server missing')
    return server.status()
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#server?.dispose()
    this.#stopDeviceWatch()
    this.#pendingEvals.rejectAll('session disposed')
    this.#rejectRecordings(new Error('session disposed'))
    this.#rejectTreeWaiters(new Error('session disposed'))

    const proc = this.#proc
    if (proc && !proc.exited) {
      // Graceful quit only via a port sclang proved it holds; before /usyn/ready
      // (a failed or timed-out boot) the requested port may be someone else's.
      if (this.#langPort !== null) {
        try {
          this.#sendToLang({ address: '/usyn/shutdown', args: [this.#token] })
        } catch {
          /* socket already closed */
        }
        await waitForExit(proc, 3000)
      }
      proc.kill()
    }
    // A boot whose sclang died before ready leaves its scsynth running, outside
    // any group signal's reach (#40); by now the pid may be any process's, so
    // kill it only while it is still that scsynth.
    await this.#killOwnScsynth()
    await this.#udp.close()
    await this.#pidsWrite
    await rm(this.#pidsPath(), { force: true }).catch(() => {})
    // Last: until its processes are gone, the port and the run dir stay this session's.
    await this.#releasePortLease()
    await this.#runLease?.release().catch(() => {})
    this.#runLease = null
    this.#setState('disposed')
    this.removeAllListeners()
  }

  /**
   * SIGKILL this boot's recorded scsynth — once a report still being checked
   * has landed, and only while the pid is still that scsynth (isOurScProcess)
   * — and forget it. It alone: never a process group.
   */
  async #killOwnScsynth(): Promise<void> {
    await this.#scsynthReport
    const pid = this.#scsynthPid
    this.#scsynthPid = null
    if (pid === null || !(await isOurScProcess(pid, 'scsynth', this.#scsynthAdoptedMs))) return
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }

  async #releasePortLease(): Promise<void> {
    const lease = this.#portLease
    this.#portLease = null
    await lease?.release().catch(() => {})
  }

  /**
   * The run dir, for as long as this session lives: one live session per run
   * dir. Two would overwrite each other's scratch, bootstrap and pids files,
   * and each boot's stale-pid reaping would kill the other's sclang and scsynth.
   */
  async #holdRunDir(): Promise<void> {
    if (this.#runLease) return
    const result = await holdFileLock(join(this.runDir, 'session.lock'))
    if (!('held' in result)) {
      const pid = result.heldBy.pid
      const who =
        pid === undefined ? 'one starting up' : pid === process.pid ? 'this process' : `pid ${pid}`
      throw new Error(`run dir ${this.runDir} is in use by another session (${who})`)
    }
    this.#runLease = result.held
    // dispose() may have run meanwhile, with nothing to release yet.
    if (this.#disposed) {
      await this.#runLease.release()
      this.#runLease = null
      throw new Error('session disposed during boot')
    }
  }

  /**
   * This boot's scsynth port, leased (port-lease.ts) — the explicit one, or the
   * first in the scan range from `scanFrom` that no session holds and nothing
   * is bound to. A reboot gives up the last boot's port first: its scsynth may
   * still hold it.
   */
  async #leaseScsynthPort(scanFrom = this.#scsynthScan.start): Promise<void> {
    await this.#releasePortLease()
    const lease =
      this.#requestedScsynthPort === undefined
        ? await leaseFreeUdpPort(scanFrom, this.#scsynthScan.end, this.portLeaseDir)
        : await leaseUdpPort(this.#requestedScsynthPort, this.portLeaseDir)
    this.#portLease = lease
    this.#scsynthPort = lease.port
    if (this.#disposed) {
      await this.#releasePortLease()
      throw new Error('session disposed during boot')
    }
  }

  #assertReady(): void {
    if (this.#state !== 'ready') {
      throw new Error(`session is ${this.#state}, not ready`)
    }
  }

  #readyServer(): ScServer {
    this.#assertReady()
    if (!this.#server) throw new Error('server missing')
    return this.#server
  }

  #setState(state: SessionState, detail?: string): void {
    this.#state = state
    this.emit('state', state, detail)
  }

  #pidsPath(): string {
    return join(this.runDir, 'pids.json')
  }

  #evalFilePath(): string {
    return join(this.runDir, 'eval.scd')
  }

  /** A Node-side line in the post window, alongside sclang's own output. */
  #post(line: string): void {
    this.#postBuffer.push(line)
    this.emit('post', line)
  }

  /** Every message to sclang carries the token, so it only ever goes to the port sclang proved it holds. */
  #sendToLang(msg: OscMessage): void {
    if (this.#langPort === null) throw new Error('sclang has not proved its port yet')
    this.#udp.send(msg, { port: this.#langPort })
  }

  /**
   * This boot's sclang, started on a leased scsynth port, and its /usyn/ready.
   * A /usyn/bootfailed (sclang's token-verified report: its scsynth ended
   * before it booted) is told apart by the kernel's socket table alone, never
   * by what scsynth printed (#65 ship):
   * - its port is held now: another process took it between the lease's probe
   *   and scsynth's bind. A scanned port is given up for the next, on a fresh
   *   sclang — SCSYNTH_PORT_ATTEMPTS ports at most (#40); else the error stands.
   * - its port is free: scsynth ended before it could bind it, which is its
   *   audio device not starting. The same port is tried again after a wait, on
   *   a fresh sclang that lists the devices afresh — 1 + deviceRetryDelaysMs
   *   tries at most, then ScDeviceError `startFailed` (#65).
   * Any other failure is the boot's.
   */
  async #startSclang(): Promise<{ ready: readonly TaggedOscArg[]; proc: SclangProcess }> {
    await this.#leaseScsynthPort()
    let portAttempt = 1
    let deviceAttempt = 1
    for (;;) {
      try {
        return await this.#startSclangOnce()
      } catch (err) {
        if (!(err instanceof ScsynthEndedBeforeBoot)) throw err
        if (!(await isUdpPortFree(this.#scsynthPort))) {
          if (await this.#retryOnNextPort(portAttempt)) {
            portAttempt += 1
            continue
          }
          throw err
        }
        const delay = this.#deviceRetryDelaysMs[deviceAttempt - 1]
        if (delay === undefined || this.#disposed) throw this.#deviceError()
        const said = this.#scsynthSaid()
        await this.#stopBootSclang()
        deviceAttempt += 1
        this.#post(
          `[usyn] scsynth could not start the audio device (${said}). Trying again in ${delay} ms (attempt ${deviceAttempt} of ${this.#deviceRetryDelaysMs.length + 1}).`,
        )
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (this.#disposed) throw this.#deviceError()
      }
    }
  }

  /**
   * What scsynth printed about its device, for the words of a message only
   * (deviceFailureLine): the post stream is display, never a protocol, so
   * nothing waits for it and nothing is decided by it.
   */
  #scsynthSaid(): string {
    return deviceFailureLine(this.#attemptLines) ?? 'it ended before it booted'
  }

  /** The boot's error once its audio device failed to start on every try. */
  #deviceError(): ScDeviceError {
    const tries = this.#deviceRetryDelaysMs.length + 1
    return new ScDeviceError(
      this.#bootDevice,
      'startFailed',
      `scsynth could not start it (${this.#scsynthSaid()}), ${tries} times`,
    )
  }

  /**
   * The device this boot pins (null: macOS's default output), and whether it
   * is the default output now — the one way to use a Bluetooth headset, whose
   * input and output share a name. Default mode asks the OS nothing.
   */
  async #resolveBootDevice(): Promise<{ device: string | null; isDefault: boolean }> {
    const given =
      this.#outputDevice === undefined ? process.env[TEST_AUDIO_DEVICE_ENV] : this.#outputDevice
    if (given === undefined || given === null || given === '') {
      return { device: null, isDefault: false }
    }
    let isDefault = false
    try {
      isDefault = (await this.#defaultOutputDevice()) === given
    } catch {
      // Not known to be the default: a duplicated name then fails as notSelectable.
    }
    return { device: given, isDefault }
  }

  /**
   * After attempt `attempt` ended on a scsynth port something holds now:
   * whether the boot goes on, on the next scanned port — only for a scanned
   * port, while attempts are left. The attempt's sclang is stopped and its
   * port given up first; when no next port can be leased, the boot fails.
   */
  async #retryOnNextPort(attempt: number): Promise<boolean> {
    const port = this.#scsynthPort
    if (this.#requestedScsynthPort !== undefined) return false
    if (attempt >= SCSYNTH_PORT_ATTEMPTS || this.#disposed) return false
    await this.#stopBootSclang()
    if (this.#disposed) return false
    this.#post(
      `[usyn] scsynth could not take UDP port ${port}: another process holds it. Trying the next port (attempt ${attempt + 1} of ${SCSYNTH_PORT_ATTEMPTS}).`,
    )
    try {
      await this.#leaseScsynthPort(port + 1)
    } catch {
      return false
    }
    return true
  }

  /**
   * Stop the sclang of an attempt that failed before /usyn/ready. It went no
   * further, so it is SIGKILLed: it alone, never its process group. Its
   * scsynth has ended — or, when something else answered on its port before
   * it could bind it, it is still starting; then it goes too, by its recorded
   * pid. The next attempt rewrites the run dir's files only once both are gone.
   */
  async #stopBootSclang(): Promise<void> {
    const proc = this.#proc
    this.#proc = null
    if (proc) {
      proc.killAlone()
      await waitForExit(proc, 3000)
    }
    await this.#killOwnScsynth()
  }

  /**
   * One attempt: a fresh token and lang port, the bootstrap for the leased
   * scsynth port, sclang, and its token-verified /usyn/ready.
   */
  async #startSclangOnce(): Promise<{ ready: readonly TaggedOscArg[]; proc: SclangProcess }> {
    this.#token = randomUUID()
    this.#langPort = null
    this.#requestedLangPort = await this.#pickLangPort()
    if (this.#requestedLangPort === SCLANG_DEFAULT_PORT) {
      throw new Error(`sclang must never be told to bind UDP ${SCLANG_DEFAULT_PORT}`)
    }
    if (!this.#udpWired) {
      // Once per session, not per boot — crash-reboots must not stack listeners.
      this.#udpWired = true
      this.#udp.on('message', (packet, from) => {
        if (!isDecodedBundle(packet)) this.#onOscMessage(packet, from)
      })
      // Socket errors, bad datagrams and throwing listeners: posted, never fatal.
      const dropLog = new OscDropLog((line) => this.#post(line))
      this.#udp.on('error', (err) => dropLog.report(err))
    }
    await this.#udp.open()

    const confPath = join(this.runDir, 'sclang_conf.yaml')
    await writeFile(confPath, buildSclangConf(classLibraryDirFor(this.sclangPath)), 'utf8')
    // sclang runs the user's startup.scd and archive.sctxar from HOME at every
    // boot: give it a HOME of its own, emptied each time, so nothing from the
    // user's — or from an earlier boot's — runs. SclangProcess also drops the
    // XDG variables that SuperCollider reads ahead of HOME.
    const sclangHome = join(this.runDir, 'sclang-home')
    await rm(sclangHome, { recursive: true, force: true })
    await mkdir(sclangHome)
    // Asked again on every attempt: a retry after a device that would not start
    // must not reuse what was true before it (a headset may be the default now).
    const { device, isDefault } = await this.#resolveBootDevice()
    this.#bootDevice = device
    this.#bootDeviceIsDefault = isDefault
    const bootstrapPath = join(this.runDir, 'bootstrap.scd')
    await writeFile(
      bootstrapPath,
      buildBootstrap({
        nodePort: this.#udp.port,
        scsynthPort: this.#scsynthPort,
        numOutputChannels: this.numOutputChannels,
        token: this.#token,
        evalFilePath: this.#evalFilePath(),
        restrictedDir: this.audioDir,
        ugenPluginsDir: this.ugenPluginsDir,
        outputDevice: this.#bootDevice,
        outputDeviceIsDefault: this.#bootDeviceIsDefault,
      }),
      'utf8',
    )

    // dispose() may have run during any await above. It found no sclang to stop,
    // so none may start now: a detached sclang nobody owns outlives the app.
    if (this.#disposed) {
      await this.#udp.close()
      throw new Error('session disposed during boot')
    }
    // This attempt's scsynth is not known until sclang reports it. An earlier
    // generation's was reaped already (#killStalePids, #stopBootSclang).
    this.#scsynthPid = null
    const proc = SclangProcess.spawn({
      sclangPath: this.sclangPath,
      confPath,
      bootstrapPath,
      langPort: this.#requestedLangPort,
      cwd: this.runDir,
      home: sclangHome,
    })
    this.#proc = proc
    // On record from the start: if this process dies mid-boot, the next boot
    // in the run dir reaps the sclang it left (#killStalePids).
    this.#writePids().catch(() => {})
    const attemptLines: string[] = []
    this.#attemptLines = attemptLines
    this.#bootDegraded = null
    proc.on('line', (line) => {
      attemptLines.push(line)
      this.#postBuffer.push(line)
      this.emit('post', line)
    })
    // An attempt given up for the next port (#retryOnNextPort) is no longer this session's.
    proc.on('exit', (code) => {
      if (this.#proc === proc) this.#onSclangExit(code)
    })

    // Ready = the bootstrap booted scsynth and sent a token-verified
    // /usyn/ready. An early sclang exit (compile failure, bad config) rejects
    // instead of hanging.
    let ready: readonly TaggedOscArg[]
    try {
      ready = await Promise.race([
        this.#waitForReady(this.bootTimeoutMs),
        new Promise<never>((_, reject) => {
          proc.once('exit', (code, startError) => {
            if (startError) {
              const reason = describeSystemError(startError)
              reject(new Error(`could not start sclang at ${this.sclangPath}: ${reason}.`))
              return
            }
            const recent = this.#postBuffer.tail(15).join('\n')
            reject(
              new Error(`sclang exited (code ${code}) during boot.\nRecent output:\n${recent}`),
            )
          })
        }),
      ])
    } finally {
      // Whichever side won, the wait's timer and callbacks end with the boot.
      this.#cancelReadyWait?.()
    }
    return { ready, proc }
  }

  async #boot(): Promise<void> {
    this.#setState('booting')
    this.#scsynthDiedDuringBoot = false
    await mkdir(this.runDir, { recursive: true })
    await mkdir(this.recordingsDir, { recursive: true })
    await this.#holdRunDir()
    await this.#killStalePids()
    this.#stopDeviceWatch()

    const { ready, proc } = await this.#startSclang()
    const [serverPort, scsynthPid, masterNodeId] = ready.map(numberValue)
    // Never adopt a scsynth this boot didn't start: sclang must report the one
    // it started, alive, on the port this session leased.
    if (serverPort === undefined || serverPort !== this.#scsynthPort) {
      throw new Error(
        `sclang booted scsynth on port ${serverPort}, not its leased ${this.#scsynthPort}`,
      )
    }
    // A pid ≤ 0 is not a process: dispose() would SIGKILL a process group (0) or
    // every process the user owns (-1, sclang's "lost track of it"). A gone pid
    // is nothing of its own either.
    if (scsynthPid === undefined || !isPidAlive(scsynthPid)) {
      throw new Error(`sclang reported no scsynth process of its own (pid ${scsynthPid})`)
    }
    this.#scsynthPid = scsynthPid
    this.#scsynthAdoptedMs = Date.now()
    // A new scsynth holds no buffers: its bufnums start empty, its buses too.
    this.#bufnums = new BufnumAllocator()
    this.#buses = this.#newBuses()
    this.#effectNodeIds = createEffectNodeIdAllocator()
    this.#masterNodeId = masterNodeId ?? null
    this.#treeEra = 0
    const resourceDir = ready[3]?.value
    this.#resourceDir = typeof resourceDir === 'string' ? resourceDir : null

    const server = new ScServer(this.#udp, { host: '127.0.0.1', port: this.#scsynthPort })
    this.#server = server
    server.on('status', (status) => {
      this.emit('status', status)
      if (this.#state === 'ready' && this.#server === server) {
        for (const event of this.#deviceMonitor.status(status)) this.emit('audioDevice', event)
      }
    })
    server.on('meter', (meter) => this.emit('meter', meter))
    server.on('nodeEnd', (nodeId) => this.emit('nodeEnd', nodeId))
    server.on('nodeGo', (nodeId) => this.emit('nodeGo', nodeId))
    let firstStatus: ServerStatus
    try {
      await server.notify()
      firstStatus = await server.status()
    } catch (err) {
      this.#assertScsynthAliveInBoot() // its report disposed the server: name the real cause
      throw err
    }
    server.startPolling(STATUS_POLL_MS)
    this.#synthDefFailures = await this.#installSynthDefs(server)
    // An exit mid-boot doesn't reboot (#onSclangExit) — fail the boot, never report ready.
    if (proc.exited) throw new Error('sclang exited during boot (while installing SynthDefs)')
    // A death here failed the install's /sync, not the boot — so check before listing failures.
    this.#assertScsynthAliveInBoot()
    for (const { def, error } of this.#synthDefFailures) {
      this.#post(`[usyn] SynthDef ${def} failed to install: ${error}`)
    }

    await this.#writePids()
    this.#assertScsynthAliveInBoot()

    this.#rebootAttempts = 0
    this.#startDeviceWatch(server, firstStatus)
    this.#setState('ready')
    if (this.#bootDegraded !== null) {
      this.#post(
        `[usyn] WARNING: audio device degraded: ${this.#bootDegraded}. scsynth booted on the system defaults and may have opened the default input (the mic).`,
      )
      this.emit('audioDevice', { kind: 'degraded', reason: this.#bootDegraded })
    }
    // The boot-time /usyn/master lands before /usyn/ready and is dropped (the
    // port isn't proven yet); ready carries its node id, so announce it here.
    if (this.#masterNodeId !== null) this.#applyMaster(this.#masterNodeId)
  }

  /**
   * Every engine SynthDef, in one eval that `.add`s synchronously, then a Node
   * `/sync` — the barrier for those `/d_recv`s (sc-reply-facts fact 3). A def
   * that fails comes back by name; the boot carries on to ready either way.
   */
  async #installSynthDefs(server: ScServer): Promise<SynthDefFailure[]> {
    // The engines' defs, the inserts' (#90), the returns' (#91) and the Bench's (#231), in one install eval.
    const defs = [
      ...engineSynthDefs(),
      ...insertSynthDefs(),
      ...returnSynthDefs(this.numOutputChannels),
      ...modulationSynthDefs(),
      ...benchSynthDefs(this.numOutputChannels),
      ...metronomeSynthDefs(this.numOutputChannels),
    ]
    if (defs.length === 0) return []
    const names = defs.map((def) => def.name)
    const failAll = (error: string) => names.map((def) => ({ def, error }))
    const result = await this.#queueEval(buildInstallCode(defs), INSTALL_EVAL_TIMEOUT_MS, 'booting')
    if (!result.ok) return failAll(result.error ?? 'install eval failed')
    const failures = parseInstallReply(result.result ?? '', names)
    if (failures.length === names.length) return failures
    try {
      await server.sync(INSTALL_SYNC_TIMEOUT_MS)
    } catch (err) {
      return failAll(`scsynth did not confirm the install: ${errorText(err)}`)
    }
    return failures
  }

  /**
   * Watch this boot's audio device (AudioDeviceMonitor) from its first status:
   * every status, and one tick per poll so polls that go unanswered count.
   */
  #startDeviceWatch(server: ScServer, first: ServerStatus): void {
    this.#stopDeviceWatch()
    this.#deviceMonitor.start(first)
    this.#deviceWatch = setInterval(() => {
      if (this.#state !== 'ready' || this.#server !== server) return
      const event = this.#deviceMonitor.tick()
      if (event) this.emit('audioDevice', event)
    }, STATUS_POLL_MS)
    this.#deviceWatch.unref()
  }

  /** No scsynth to watch: it died, sclang exited, the session crashed, reboots or is disposed. */
  #stopDeviceWatch(): void {
    if (this.#deviceWatch) clearInterval(this.#deviceWatch)
    this.#deviceWatch = null
    this.#deviceMonitor.stop()
  }

  /** A (re)built node tree: track its master, restore the volume and the master section, and announce it. */
  #applyMaster(nodeId: number): void {
    this.#masterNodeId = nodeId
    if (this.#desiredVolumeDb !== 0) {
      this.#server?.nSet(nodeId, { volumeDb: this.#desiredVolumeDb })
    }
    // A rebuilt master starts with the mono check off: put it back if it is on.
    if (this.#masterMono) this.#server?.nSet(nodeId, { mono: 1 })
    // The new master node starts transparent: restore the section unless it is.
    if (!isDefaultMasterSection(this.#masterSection)) {
      this.#server?.nSet(nodeId, { ...this.#masterSection })
    }
    this.emit('master', nodeId)
  }

  /** Resolves once a tree built in CmdPeriod era `era` (or later) has been reported. */
  #treeRebuilt(era: number, timeoutMs: number): Promise<void> {
    if (this.#treeEra >= era) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const waiter: TreeWaiter = {
        era,
        resolve: () => {
          clearTimeout(waiter.timer)
          this.#treeWaiters.delete(waiter)
          resolve()
        },
        reject: (err) => {
          clearTimeout(waiter.timer)
          this.#treeWaiters.delete(waiter)
          reject(err)
        },
        timer: setTimeout(() => {
          waiter.reject(
            new Error(`the node tree was not rebuilt within ${timeoutMs}ms of CmdPeriod`),
          )
        }, timeoutMs),
      }
      this.#treeWaiters.add(waiter)
    })
  }

  #rejectTreeWaiters(err: Error): void {
    for (const waiter of [...this.#treeWaiters]) waiter.reject(err)
  }

  /** sclang's replies. Anything not authenticated as sclang's (lang-auth.ts) is dropped here. */
  #onOscMessage(msg: DecodedMessage, from: OscSender): void {
    const peer = {
      token: this.#token,
      requestedPort: this.#requestedLangPort,
      langPort: this.#langPort,
    }
    if (!acceptLangMessage(msg, from, peer)) return
    // args[0] is the token; every payload follows it.
    const [, ...args] = msg.args
    switch (msg.address) {
      case '/usyn/ready': {
        // The first verified ready of a boot pins sclang's real port. (The
        // boot-time /usyn/master lands just before it and is dropped — ready
        // carries the master node id itself.)
        if (this.#langPort !== null) break
        this.#langPort = from.port
        this.#onReady?.(args)
        break
      }
      case '/usyn/scsynthpid': {
        // Only before ready (lang-auth); ready names the scsynth from then on.
        const pid = args[0]?.value
        if (this.#langPort === null && typeof pid === 'number') {
          const report = this.#recordStartedScsynth(pid)
          this.#scsynthReport = this.#scsynthReport.then(() => report)
        }
        break
      }
      case '/usyn/bootfailed': {
        // Only before ready (lang-auth): once a boot is ready, a scsynth that
        // ends is /usyn/serverdied's to report.
        if (this.#langPort === null) this.#onBootFailed?.()
        break
      }
      case '/usyn/nodevice': {
        // Only before ready (lang-auth): sclang booted nothing.
        if (this.#langPort === null) this.#onNoDevice?.(String(args[1]?.value ?? ''))
        break
      }
      case '/usyn/degraded': {
        // Only before ready (lang-auth): this boot goes on, on the system defaults.
        if (this.#langPort === null) {
          const reason = args[0]?.value
          this.#bootDegraded =
            typeof reason === 'string' && reason !== '' ? reason : 'no donor device'
        }
        break
      }
      case '/usyn/eval': {
        const [id, status, text] = args
        if (typeof id?.value === 'string') {
          const code = typeof status?.value === 'number' ? status.value : EVAL_REPLY_STATUS.error
          this.#pendingEvals.resolve(id.value, code, String(text?.value ?? ''))
        }
        break
      }
      case '/usyn/master': {
        const [nodeId, era] = args
        if (typeof nodeId?.value === 'number') {
          if (typeof era?.value === 'number' && era.value > this.#treeEra) {
            this.#treeEra = era.value
          }
          this.#applyMaster(nodeId.value)
          for (const waiter of [...this.#treeWaiters]) {
            if (this.#treeEra >= waiter.era) waiter.resolve()
          }
        }
        break
      }
      case '/usyn/cmdperiod': {
        const era = args[0]?.value
        if (typeof era === 'number') this.emit('cmdPeriod', era)
        break
      }
      case '/usyn/recstarted': {
        const id = args[0]?.value
        const pending = typeof id === 'string' ? this.#pendingRecordings.get(id) : undefined
        const onStarted = pending?.onStarted
        if (pending && onStarted) {
          pending.onStarted = undefined
          try {
            onStarted()
          } catch (err) {
            this.#post(`[usyn] record onStarted threw: ${errorText(err)}`)
          }
        }
        break
      }
      case '/usyn/recdone': {
        const [id, path] = args
        if (typeof id?.value === 'string') {
          const pending = this.#pendingRecordings.get(id.value)
          if (pending) {
            this.#pendingRecordings.delete(id.value)
            clearTimeout(pending.timer)
            pending.resolve(String(path?.value ?? ''))
          }
        }
        break
      }
      case '/usyn/serverdied': {
        // Authenticated from this boot's /usyn/ready on — including the rest of
        // the boot (notify, status, SynthDef install), which then fails.
        if (!this.#disposed && this.#state !== 'crashed') this.#onServerDied()
        break
      }
      default:
        break
    }
  }

  /**
   * sclang reported the pid of the scsynth it just started (#40): record it at
   * once — in memory, and in pids.json — so that a sclang that dies before
   * /usyn/ready (SIGKILLed, say: no ServerQuit, no group signal reaches its
   * scsynth then) leaves no scsynth nobody will reap. Believed only when `ps`
   * agrees: the pid is in this attempt's sclang's process group — which only
   * that sclang's descendants are in, and which outlives sclang for as long as
   * its scsynth runs — and is not sclang itself. A pid anyone else could name
   * is never recorded. Its binary is not checked here: sclang starts scsynth
   * through `sh -c`, so the report can land while that pid is still /bin/sh,
   * before it execs scsynth. Every kill checks it (isOurScProcess) instead.
   */
  async #recordStartedScsynth(pid: number): Promise<void> {
    const token = this.#token
    const sclangPid = this.#proc?.pid
    if (sclangPid === undefined || pid === sclangPid) return
    const learnedMs = Date.now()
    if ((await processGroupOf(pid)) !== sclangPid) return
    // A later attempt, or ready, has its own scsynth by now.
    if (this.#token !== token || this.#langPort !== null) return
    this.#scsynthPid = pid
    this.#scsynthAdoptedMs = learnedMs
    await this.#writePids().catch(() => {})
  }

  /**
   * The payload (after the token) of this boot's first token-verified
   * /usyn/ready — or a rejection on its /usyn/bootfailed: the scsynth sclang
   * started ended before it booted, and sclang adopted nothing in its place.
   */
  #waitForReady(timeoutMs: number): Promise<readonly TaggedOscArg[]> {
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer)
        this.#onReady = null
        this.#onBootFailed = null
        this.#onNoDevice = null
        this.#cancelReadyWait = null
      }
      this.#cancelReadyWait = settle
      const timer = setTimeout(() => {
        settle()
        reject(new Error(`timed out after ${timeoutMs}ms waiting for /usyn/ready`))
      }, timeoutMs)
      this.#onReady = (payload) => {
        settle()
        resolve(payload)
      }
      // Named from Node's own copy of the name, not sclang's echo of it.
      this.#onNoDevice = (reason) => {
        settle()
        reject(
          reason === 'notSelectable'
            ? new ScDeviceError(
                this.#bootDevice,
                'notSelectable',
                'it shares its name with another device (a Bluetooth headset’s microphone), so scsynth can reach it only as macOS’s default output, and it is not that now; scsynth was not booted',
              )
            : new ScDeviceError(
                this.#bootDevice,
                'missing',
                'no output device matches it, so scsynth was not booted (is it connected and switched on?)',
              ),
        )
      }
      this.#onBootFailed = () => {
        settle()
        const recent = this.#postBuffer.tail(15).join('\n')
        reject(
          new ScsynthEndedBeforeBoot(
            `scsynth could not take UDP port ${this.#scsynthPort}: it ended before it booted ` +
              `(another process holds the port, or scsynth failed to start).\nRecent output:\n${recent}`,
          ),
        )
      }
    })
  }

  /**
   * sclang reported (token-verified) that scsynth is gone while sclang lives
   * on — #5 review note 8. scsynth's port is now free for any local process of
   * any user to bind, so stop trusting it at once: no more /status polls, knob
   * datagrams or reply listeners there, and no request in flight may take a
   * reply from it. The pid is no longer ours to SIGKILL either. 'crashed' is
   * terminal; the owner (app, MCP) replaces the session. sclang keeps its port
   * and token, so dispose() can still quit it gracefully. A report during the
   * boot (after /usyn/ready) fails that boot instead: create() disposes the
   * session, and a crash-reboot ends 'crashed'.
   */
  #onServerDied(): void {
    this.#post('[usyn] scsynth died unexpectedly')
    this.#stopDeviceWatch()
    this.#server?.dispose()
    this.#server = null
    this.#masterNodeId = null
    this.#scsynthPid = null
    this.#rejectRecordings(new Error('scsynth died'))
    this.#writePids().catch(() => {})
    if (this.#state === 'booting') {
      this.#scsynthDiedDuringBoot = true
      return
    }
    this.#setState('crashed', 'scsynth died; boot again to recover')
  }

  #assertScsynthAliveInBoot(): void {
    if (this.#scsynthDiedDuringBoot) {
      throw new Error('scsynth died during boot (sclang reported /usyn/serverdied)')
    }
  }

  #writePids(): Promise<void> {
    const write = this.#pidsWrite.then(() => {
      const pids = { sclang: this.#proc?.pid ?? null, scsynth: this.#scsynthPid }
      return writeFile(this.#pidsPath(), JSON.stringify(pids), 'utf8')
    })
    this.#pidsWrite = write.catch(() => {})
    return write
  }

  #onSclangExit(code: number | null): void {
    this.#stopDeviceWatch()
    this.#pendingEvals.rejectAll(`sclang exited (code ${code})`)
    this.#rejectRecordings(new Error(`sclang exited (code ${code})`))
    this.#rejectTreeWaiters(new Error(`sclang exited (code ${code})`))
    this.#server?.dispose()
    this.#server = null
    this.#proc = null
    this.#masterNodeId = null
    // The port died with sclang; anyone may hold it now.
    this.#langPort = null
    // 'crashed' is terminal: its owner replaces the session, so it must not reboot behind them.
    if (this.#disposed || this.#state === 'booting' || this.#state === 'crashed') return

    if (this.#rebootAttempts < MAX_REBOOT_ATTEMPTS) {
      this.#rebootAttempts += 1
      const delay = 500 * 2 ** (this.#rebootAttempts - 1)
      this.#setState(
        'booting',
        `sclang exited; reboot attempt ${this.#rebootAttempts} in ${delay}ms`,
      )
      const timer = setTimeout(() => {
        if (this.#disposed) return
        this.#boot().catch((err) => {
          this.#setState(
            'crashed',
            `reboot failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      }, delay)
      timer.unref()
    } else {
      this.#setState(
        'crashed',
        `sclang exited (code ${code}) after ${MAX_REBOOT_ATTEMPTS} reboot attempts`,
      )
    }
  }

  #rejectRecordings(err: Error): void {
    for (const [, pending] of this.#pendingRecordings) {
      clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.#pendingRecordings.clear()
  }

  /**
   * SC processes an earlier generation left behind: this session's last
   * sclang and scsynth (a crash-reboot), or those of a session that died in
   * this run dir — no live one can be using it (#holdRunDir). A pid listed is
   * killed only while it still runs that SC binary: pids get reused, and a
   * process this session didn't start is never its to kill.
   */
  async #killStalePids(): Promise<void> {
    await killStalePids(this.#pidsPath())
  }
}

/**
 * SIGKILL what the pids.json at `pidsPath` names — each pid only while it
 * still runs that SC binary and started no later than the file was written
 * (isOurScProcess) — then remove the file. Only for a run dir no live session
 * uses: a session's own boot (#killStalePids), or reapRunDir.
 */
async function killStalePids(pidsPath: string): Promise<void> {
  try {
    const raw = await readFile(pidsPath, 'utf8')
    const writtenMs = (await stat(pidsPath)).mtimeMs
    const pids = JSON.parse(raw) as { sclang?: number | null; scsynth?: number | null }
    for (const role of ['sclang', 'scsynth'] as const) {
      const pid = pids[role]
      if (typeof pid !== 'number') continue
      // Started after pids.json was written → a reused pid (maybe another
      // session's sclang or scsynth), never this run dir's leftover.
      if (!(await isOurScProcess(pid, role, writtenMs))) continue
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* no pids file — nothing stale */
  }
  await rm(pidsPath, { force: true }).catch(() => {})
}

/**
 * Delete the run dir of a session that is provably gone, and say whether it
 * did — for run dirs no session will boot in again (a headless MCP's own,
 * named for its pid, #40). `ownerPid` is the process the dir belongs to, when
 * known. While `ownerPid` is alive the dir is never reaped, whatever its lock
 * says (#40 review): that may be the owner itself, between sessions or before
 * its first. A dir whose owner pid was reused so stays until that pid ends.
 * Otherwise provably gone: the dir's session.lock names a holder that is gone
 * (its pid dead, or reused since — file-lock.ts), or, when it names none (no
 * session ran since, or one quit cleanly), `ownerPid` is dead. A dir a live
 * process may still use is left as it is.
 *
 * Before the dir goes, the dead session's SC goes the way a boot would reap it
 * (killStalePids — only a pid that is still the sclang or scsynth pids.json
 * recorded), so a crashed session's scsynth is not orphaned with its record.
 * Nothing else is ever signalled: not the owner, whatever its pid names now.
 */
export async function reapRunDir(runDir: string, ownerPid?: number): Promise<boolean> {
  if (ownerPid === process.pid) return false
  if (ownerPid !== undefined && isPidAlive(ownerPid)) return false // pid > 1 and alive
  const lockPath = join(runDir, 'session.lock')
  const named = await lockHolderState(lockPath)
  if (named !== null && !named.gone) return false // a live session holds it
  const lockProvesIt = named !== null && (ownerPid === undefined || named.pid === ownerPid)
  const ownerDead = ownerPid !== undefined && !isPidAlive(ownerPid)
  if (!lockProvesIt && !ownerDead) return false
  // Claimed for the reaping: a session that took the dir since keeps it.
  const claim = await holdFileLock(lockPath)
  if (!('held' in claim)) return false
  await killStalePids(join(runDir, 'pids.json'))
  await rm(runDir, { recursive: true, force: true })
  return true
}

/** sclang's token-verified /usyn/bootfailed: the scsynth a boot started ended before it booted. */
class ScsynthEndedBeforeBoot extends Error {}

/** `permission denied (EACCES)` from a system error's errno; its own message otherwise. */
function describeSystemError(err: NodeJS.ErrnoException): string {
  const known = err.errno === undefined ? undefined : getSystemErrorMap().get(err.errno)
  return known ? `${known[1]} (${known[0]})` : err.message
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function numberValue(arg: TaggedOscArg): number | undefined {
  return typeof arg.value === 'number' ? arg.value : undefined
}

/**
 * Whether `pid` names one live process. Pids ≤ 1 never do here: kill(2) reads 0
 * as "my process group" and -1 as "every process I may signal" (so `kill -0`
 * succeeds and a follow-up SIGKILL ends the user's whole session), and 1 is launchd.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function waitForExit(proc: SclangProcess, timeoutMs: number): Promise<void> {
  if (proc.exited) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    proc.on('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * sclang's -u port: a free one in the range, never sclang's IDE default. Not
 * leased — sclang binds it itself and silently takes one of the next nine if
 * it is gone by then, and the session learns the port it really holds from its
 * token-verified /usyn/ready (lang-auth.ts).
 */
async function findFreeLangPort(start: number, end: number): Promise<number> {
  for (let port = start; port <= end; port++) {
    if (port === SCLANG_DEFAULT_PORT) continue
    if (await isUdpPortFree(port)) return port
  }
  throw new Error(`no free UDP port in ${start}..${end}`)
}

const execFileAsync = promisify(execFile)

/**
 * Does live `pid` run SuperCollider's `role` binary? Its executable as `ps -o
 * comm=` names it (argv[0] on macOS, the bare name on Linux) must be `role` or
 * end in `/role`; the arguments never count. False when it can't be told.
 */
async function runsScBinary(pid: number, role: 'sclang' | 'scsynth'): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='])
    const executable = stdout.trim()
    return executable === role || executable.endsWith(`/${role}`)
  } catch {
    return false // ps exits 1 for a pid that is gone
  }
}

/**
 * Whether `pid` is still the SC process we learned of at `learnedAtMs`: alive,
 * running `role`'s binary, and started no later than that. A reused pid — even
 * another session's sclang or scsynth — started after we learned it, so it is
 * never ours to kill. `ps` reports start time to the second, hence the slack.
 */
async function isOurScProcess(
  pid: number,
  role: 'sclang' | 'scsynth',
  learnedAtMs: number,
): Promise<boolean> {
  if (!isPidAlive(pid) || !(await runsScBinary(pid, role))) return false
  const startedMs = await processStartMs(pid)
  return startedMs !== null && startedMs <= learnedAtMs + 1000
}

/** Live `pid`'s process group (`ps -o pgid=`); null when it can't be told. */
async function processGroupOf(pid: number): Promise<number | null> {
  if (!isPidAlive(pid)) return null
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'pgid='])
    const pgid = Number(stdout.trim())
    return Number.isInteger(pgid) && pgid > 1 ? pgid : null
  } catch {
    return null // ps exits 1 for a pid that is gone
  }
}

/**
 * When live `pid` started, in ms since the epoch, to the second: `ps -o
 * lstart=`, read in the C locale and in UTC, so it is one format and no
 * daylight-saving hour or timezone change moves it. One process always reads
 * the same, so this tells the process a pid named from a later one given that
 * pid (#40: lock holders). Null when it can't be told — gone, or unreadable.
 */
export async function processStartMs(pid: number): Promise<number | null> {
  if (!isPidAlive(pid)) return null
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    })
    const startedMs = Date.parse(`${stdout.trim()} GMT`)
    return Number.isFinite(startedMs) ? startedMs : null
  } catch {
    return null // ps exits 1 for a pid that is gone
  }
}
