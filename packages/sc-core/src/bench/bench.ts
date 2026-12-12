import { isAbsolute } from 'node:path'
import { ENGINE_IDS, type EngineId } from '../engines/catalog.js'
import { retireNodes } from '../engines/effect-nodes.js'
import type { RackPort } from '../engines/rack.js'
import { defaultSamplePath, importSample } from '../engines/samples.js'
import type { OscMessage } from '../osc/types.js'
import { wallClockMs } from '../perform/scheduler.js'
import type { BufnumAllocator, BusAllocator } from '../server/allocators.js'
import { BENCH_GROUP } from '../server/layout.js'
import {
  ADD_AFTER,
  ADD_BEFORE,
  ADD_TO_HEAD,
  ADD_TO_TAIL,
  nMapMessage,
  nSetMessage,
  sNewMessage,
} from '../server/sc-server.js'
import type { SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import {
  BENCH_BASE_DEF,
  BENCH_OUT_DEF,
  BENCH_REC_DEF,
  benchDefName,
  DEFAULT_MORPH_SECONDS,
  LEVELS_FRAMES,
} from './defs.js'
import {
  BENCH_MODULES,
  BENCH_RECORD_MAX_SECONDS,
  BENCH_RECORD_MIN_SECONDS,
  clampParam,
  defaultParams,
  type ModulatorType,
  type ModuleType,
  moduleSpec,
  type ProcessorType,
  paramSpec,
} from './modules.js'
import {
  type BenchPatch,
  DEPTH_MAX,
  DEPTH_MIN,
  emptySnapshots,
  LEVEL_MAX,
  MAX_CONNECTIONS,
  MAX_MODULATORS,
  MAX_PROCESSORS,
  normalizePatch,
  PATCH_VERSION,
} from './patch.js'
import { closesLoop, connectionNodeCount, MAX_CONNECTION_NODES } from './routing.js'
import { randomized, recalled, SNAPSHOT_SLOTS } from './snapshots.js'

/**
 * The Bench (map #231): a second instrument beside the rack. A serial chain of
 * processors on a stereo bus of its own, modulators whose connections move a
 * processor's params, eight snapshots a processor with recall, morph and a
 * roll. Everything on the server is Node-owned and lives in BENCH_GROUP:
 *
 *   BENCH 999_990_060
 *   ├─ usyn-bench-base     one per modulated param: writes the param's own value to its control bus
 *   ├─ usyn-bench-<mod>    one per connection, right after its param's base: adds its motion
 *   │                      (a connection onto a modulator's param: one per node that modulator
 *   │                      runs as, each with a base of its own, #238)
 *   ├─ …
 *   ├─ usyn-bench-<proc>   the chain, in order: each reads the Bench's bus and replaces it
 *   ├─ …
 *   └─ usyn-bench-out      last: adds the bus to the mix (bus 0)
 *
 * The rules are the rack's: node ids from `effectNodeIds` only, buses and
 * bufnums from the session's allocators only, a mapped control is never
 * `/n_set` (a modulated param's value goes to its base node), a node and its
 * `/n_map`s travel in one bundle. A CmdPeriod frees every node: the whole
 * patch is spawned again on the rebuilt tree (`master`), on the same buses
 * and with the same buffers; a new scsynth gets new ones.
 */

export type BenchPort = Pick<
  RackPort,
  | 'state'
  | 'masterNodeId'
  | 'on'
  | 'off'
  | 'sNew'
  | 'nSet'
  | 'nFree'
  | 'sendBundle'
  | 'bufferCommand'
  | 'bufferGetn'
  | 'bufferInfo'
  | 'audioDir'
  | 'resourceDir'
  | 'bufnums'
  | 'buses'
  | 'effectNodeIds'
  | 'synthsIn'
  | 'synthDefFailures'
>

/** How long a removed processor's bypass fade gets before its node is freed: a schedule, like the inserts'. */
export const BENCH_FREE_AFTER_MS = 60
/** How long after a removed node's scheduled free its buffer is freed. */
const BUFFER_FREE_MARGIN_MS = 40
const IMMEDIATELY = 1n
const BUFFER_TIMEOUT_MS = 60_000
/** The rate a recording's buffer is first made at; scsynth's own is asked for right after. */
const RECORD_RATE_GUESS = 48_000
/** How long past its length a recorder may take to end before the recording is given up. */
const RECORD_MARGIN_MS = 5000

export interface BenchEvents {
  /** The patch changed (a module, a param, a connection, a snapshot, the level). */
  change: (patch: BenchPatch) => void
}

export interface BenchLevels {
  readonly peak: readonly [number, number]
  readonly rms: readonly [number, number]
}

interface Processor {
  id: string
  type: ProcessorType
  params: Record<string, number>
  bypass: boolean
  snapshots: (Record<string, number> | null)[]
  locks: string[]
  sample?: string | null
}
interface Modulator {
  id: string
  type: ModulatorType
  params: Record<string, number>
}
interface Connection {
  id: string
  from: string
  to: { module: string; param: string }
  depth: number
}

interface ParamBus {
  readonly bus: number
  readonly base: number
}

/**
 * One node a connection runs as (#238). A connection onto a processor's param
 * runs as one; a connection onto a modulator's param runs once for every node
 * that modulator runs as, each moving that node's own control.
 */
interface Running {
  /** The connection's id, or `<connection>><owner>` for one that moves another connection's node. */
  readonly id: string
  readonly connection: Connection
  readonly node: number
  /** What it moves: a processor's id, or the id of the running connection node. */
  readonly owner: string
}

/** What a connection node writes onto: one param of a processor's node or of another connection's. */
interface Sink {
  readonly owner: string
  readonly type: ModuleType
  readonly params: Readonly<Record<string, number>>
  readonly node: number | undefined
}

const paramKey = (module: string, param: string): string => `${module}.${param}`
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class Bench extends TypedEmitter<BenchEvents> {
  #processors: Processor[] = []
  #modulators: Modulator[] = []
  #connections: Connection[] = []
  #level = 1
  #nextId = 1

  #port: BenchPort | null = null
  /**
   * Every node id of ours before the last CmdPeriod is below this one: a node of ours still
   * on the rebuilt tree is a stray (`#freeStrays`). Kept for the next rebuild too, and
   * dropped with the scsynth it was taken on.
   */
  #strayBefore: number | null = null
  /** The `usyn-master` of the tree our nodes are on; null while there is none. */
  #tree: number | null = null
  /** Bumped whenever the scsynth we knew is gone or we leave it: stale async work stops. */
  #epoch = 0
  /** The bus set our buses came from: a new scsynth has a new one. */
  #busSet: BenchPort['buses'] | null = null
  #control: BusAllocator | null = null
  #bufnums: BufnumAllocator | null = null
  #bus: number | null = null
  #outNode: number | null = null
  readonly #nodes = new Map<string, number>()
  readonly #buffers = new Map<string, number>()
  /** The sound file each player's buffer was loaded from (null: the bundled sample). */
  readonly #loadedSample = new Map<string, string | null>()
  readonly #paramBuses = new Map<string, ParamBus>()
  /** Every connection node, by its `Running.id`. A param's bus is keyed by its owner and the param. */
  readonly #running = new Map<string, Running>()
  readonly #morphTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #pending = new Set<Promise<void>>()
  /** Processors whose buffer is on its way, with the epoch the load began in: one load each. */
  readonly #loading = new Map<Processor, number>()
  /** One sample change at a time: the next waits for the one before it. */
  #sampleWork: Promise<void> = Promise.resolve()
  /** The players a recorder is running for. */
  readonly #recording = new Set<string>()
  /** Why the last buffer load failed; null when it did not (or scsynth changed meanwhile). */
  #loadError: string | null = null
  readonly #now: () => number

  constructor(opts: { readonly now?: () => number } = {}) {
    super()
    this.#now = opts.now ?? wallClockMs
  }

  // ---- the patch

  patch(): BenchPatch {
    return {
      version: PATCH_VERSION,
      level: this.#level,
      processors: this.#processors.map((p) => ({
        id: p.id,
        type: p.type,
        params: { ...p.params },
        bypass: p.bypass,
        snapshots: p.snapshots.map((slot) => (slot ? { ...slot } : null)),
        locks: [...p.locks],
        ...(p.sample !== undefined ? { sample: p.sample } : {}),
      })),
      modulators: this.#modulators.map((m) => ({
        id: m.id,
        type: m.type,
        params: { ...m.params },
      })),
      connections: this.#connections.map((c) => ({
        id: c.id,
        from: c.from,
        to: { ...c.to },
        depth: c.depth,
      })),
    }
  }

  /** Replace the whole patch (read tolerantly: what cannot be placed is dropped). */
  load(raw: unknown): BenchPatch {
    const patch = normalizePatch(raw)
    this.#freeNodes()
    this.#freeBuffers()
    this.#processors = patch.processors.map((p) => ({
      id: p.id,
      type: p.type,
      params: { ...p.params },
      bypass: p.bypass,
      snapshots: p.snapshots.map((slot) => (slot ? { ...slot } : null)),
      locks: [...p.locks],
      ...(p.sample !== undefined ? { sample: p.sample } : {}),
    }))
    this.#modulators = patch.modulators.map((m) => ({ ...m, params: { ...m.params } }))
    this.#connections = patch.connections.map((c) => ({ ...c, to: { ...c.to } }))
    this.#level = patch.level
    const live = this.#live()
    if (live) this.#spawnAll(live)
    return this.#changed()
  }

  /** Add a module: a processor at `at` in the chain (default: the end), or a modulator. Returns its id. */
  add(
    type: ModuleType,
    opts: { readonly at?: number; readonly params?: Readonly<Record<string, number>> } = {},
  ): string {
    const spec = moduleSpec(type)
    const params = { ...defaultParams(type), ...this.#checked(type, opts.params ?? {}) }
    if (spec.kind === 'modulator') {
      if (this.#modulators.length >= MAX_MODULATORS) {
        throw new Error(`the Bench holds at most ${MAX_MODULATORS} modulators`)
      }
      const id = this.#newId('m')
      this.#modulators.push({ id, type: type as ModulatorType, params })
      this.#changed()
      return id
    }
    if (this.#processors.length >= MAX_PROCESSORS) {
      throw new Error(`the Bench's chain holds at most ${MAX_PROCESSORS} processors`)
    }
    const at = this.#index(opts.at ?? this.#processors.length, this.#processors.length)
    const processor: Processor = {
      id: this.#newId('p'),
      type: type as ProcessorType,
      params,
      bypass: false,
      snapshots: emptySnapshots(),
      locks: [],
      ...(spec.buffer === 'sample' ? { sample: null } : {}),
    }
    this.#processors.splice(at, 0, processor)
    const live = this.#live()
    if (live) this.#spawnProcessor(live, processor)
    this.#changed()
    return processor.id
  }

  /** Remove a module and every connection from or to it. */
  remove(id: string): void {
    const live = this.#live()
    const gone = this.#connections.filter((c) => c.from === id || c.to.module === id)
    for (const connection of gone) this.#dropConnection(live, connection)
    const modulator = this.#modulators.findIndex((m) => m.id === id)
    if (modulator !== -1) {
      this.#modulators.splice(modulator, 1)
      this.#changed()
      return
    }
    const processor = this.#processor(id)
    this.#processors.splice(this.#processors.indexOf(processor), 1)
    this.#loadedSample.delete(id)
    this.#clearMorphTimer(id)
    const node = this.#nodes.get(id)
    this.#nodes.delete(id)
    if (live && node !== undefined) {
      retireNodes(live, [node], {
        control: 'bypass',
        value: 1,
        afterMs: BENCH_FREE_AFTER_MS,
        now: this.#now(),
      })
      // Its buffer goes once the node that reads it is gone: a schedule, as the free is.
      const bufnum = this.#buffers.get(id)
      this.#buffers.delete(id)
      if (bufnum !== undefined) {
        const bufnums = this.#bufnums
        const buses = live.buses
        this.#track(
          new Promise<void>((resolve) => {
            setTimeout(resolve, BENCH_FREE_AFTER_MS + BUFFER_FREE_MARGIN_MS).unref?.()
          }).then(() => {
            // Only on the scsynth the buffer was made on: a new one reuses the bufnum.
            if (live.state === 'ready' && live.buses === buses) {
              this.#releaseBufnum(live, bufnum, bufnums)
            }
          }),
        )
      }
    }
    this.#freeBuffer(id)
    this.#changed()
  }

  /** Move a processor to `index` in the chain. */
  move(id: string, index: number): void {
    const processor = this.#processor(id)
    const at = this.#index(index, this.#processors.length - 1)
    this.#processors.splice(this.#processors.indexOf(processor), 1)
    this.#processors.splice(at, 0, processor)
    const live = this.#live()
    const node = this.#nodes.get(id)
    const before = this.#nodeAfter(processor)
    if (live && node !== undefined && before !== null) {
      live.sendBundle(IMMEDIATELY, [{ address: '/n_before', args: [node, before] }])
    }
    this.#changed()
  }

  /** Set params of a processor or a modulator; all are checked before any moves. */
  set(id: string, params: Readonly<Record<string, number>>): void {
    const modulator = this.#modulators.find((m) => m.id === id)
    if (modulator) {
      const checked = this.#checked(modulator.type, params)
      Object.assign(modulator.params, checked)
      const live = this.#live()
      if (live) {
        // Every node it runs as; a param another modulator moves takes the value at its base.
        const messages: OscMessage[] = []
        for (const running of this.#runningFrom(id)) {
          const direct: Record<string, number> = {}
          for (const [param, value] of Object.entries(checked)) {
            const mapped = this.#paramBuses.get(paramKey(running.id, param))
            if (mapped) messages.push(nSetMessage(mapped.base, { value }))
            else direct[param] = value
          }
          if (Object.keys(direct).length > 0) messages.push(nSetMessage(running.node, direct))
        }
        if (messages.length > 0) live.sendBundle(IMMEDIATELY, messages)
      }
      this.#changed()
      return
    }
    const processor = this.#processor(id)
    this.#apply(processor, this.#checked(processor.type, params), 0)
    this.#changed()
  }

  bypass(id: string, on: boolean): void {
    const processor = this.#processor(id)
    processor.bypass = on
    const node = this.#nodes.get(id)
    const live = this.#live()
    if (live && node !== undefined) live.nSet(node, { bypass: on ? 1 : 0 })
    this.#changed()
  }

  /** The Bench's level into the mix, 0..2. */
  setLevel(level: number): void {
    if (typeof level !== 'number' || !Number.isFinite(level)) {
      throw new Error('level must be a finite number')
    }
    this.#level = Math.min(LEVEL_MAX, Math.max(0, level))
    const live = this.#live()
    if (live && this.#outNode !== null) live.nSet(this.#outNode, { level: this.#level })
    this.#changed()
  }

  // ---- connections

  /**
   * Connect a modulator to a param of a processor or of another modulator
   * (#238): `depth` of the param's range (−2..2). A modulator may be connected
   * to the same param more than once; every connection moves on its own, and
   * they add up. Onto a modulator, the connection moves each of that
   * modulator's own connections on its own. A loop is refused.
   */
  connect(
    from: string,
    to: { readonly module: string; readonly param: string },
    depth = 1,
  ): string {
    const modulator = this.#modulators.find((m) => m.id === from)
    if (!modulator) throw new Error(`no modulator ${from}`)
    const moved = this.#modulators.find((m) => m.id === to.module)
    paramSpec((moved ?? this.#processor(to.module)).type, to.param)
    if (this.#connections.length >= MAX_CONNECTIONS) {
      throw new Error(`the Bench holds at most ${MAX_CONNECTIONS} connections`)
    }
    if (moved && closesLoop(this.#connections, from, moved.id)) {
      throw new Error(
        from === moved.id
          ? `${from} cannot move its own ${to.param}`
          : `${moved.id} already moves ${from}: connecting ${from} to it would close a loop`,
      )
    }
    const isModulator = (id: string) => this.#modulators.some((m) => m.id === id)
    if (
      connectionNodeCount([...this.#connections, { from, to }], isModulator) > MAX_CONNECTION_NODES
    ) {
      throw new Error(
        `the Bench's connections run as at most ${MAX_CONNECTION_NODES} nodes together; this one would pass it`,
      )
    }
    const connection: Connection = {
      id: this.#newId('c'),
      from,
      to: { module: to.module, param: to.param },
      depth: this.#depth(depth),
    }
    this.#connections.push(connection)
    const live = this.#live()
    if (live) this.#spawnConnection(live, connection)
    this.#changed()
    return connection.id
  }

  disconnect(id: string): void {
    this.#dropConnection(this.#live(), this.#connection(id))
    this.#changed()
  }

  setDepth(id: string, depth: number): void {
    const connection = this.#connection(id)
    connection.depth = this.#depth(depth)
    const live = this.#live()
    if (live) {
      for (const running of this.#running.values()) {
        if (running.connection === connection) live.nSet(running.node, { depth: connection.depth })
      }
    }
    this.#changed()
  }

  /** Fire a Peak by hand (every connection of it draws its own chance), or start a player's one-shot. */
  trigger(id: string): void {
    const player = this.#processors.find((p) => p.id === id)
    if (player) {
      if (!BENCH_MODULES[player.type].trigger) throw new Error(`${player.type} has no trigger`)
      const node = this.#nodes.get(id)
      if (node !== undefined) this.#live()?.nSet(node, { t_trig: 1 })
      return
    }
    const modulator = this.#modulators.find((m) => m.id === id)
    if (!modulator) throw new Error(`no modulator ${id}`)
    if (modulator.type !== 'peak') throw new Error(`${modulator.type} has no trigger`)
    const live = this.#live()
    if (!live) return
    for (const running of this.#runningFrom(id)) live.nSet(running.node, { t_trig: 1 })
  }

  // ---- snapshots

  /** Keep the processor's params in `slot` (0..7). */
  store(id: string, slot: number): void {
    const processor = this.#processor(id)
    processor.snapshots[this.#slot(slot)] = { ...processor.params }
    this.#changed()
  }

  /** Put `slot`'s values back, gliding over `morphSeconds`; locked params stay. */
  recall(id: string, slot: number, morphSeconds = 0): void {
    const processor = this.#processor(id)
    const snapshot = processor.snapshots[this.#slot(slot)]
    if (!snapshot) throw new Error(`${id} has nothing in snapshot ${slot}`)
    const next = recalled(processor.type, processor.params, snapshot, processor.locks)
    this.#apply(processor, next, this.#morph(morphSeconds))
    this.#changed()
  }

  /** Throw new values for every param that is neither locked nor a level. */
  randomize(
    id: string,
    opts: {
      readonly amount?: number
      readonly morphSeconds?: number
      readonly rng?: () => number
    } = {},
  ): void {
    const processor = this.#processor(id)
    const next = randomized(
      processor.type,
      processor.params,
      processor.locks,
      opts.rng,
      opts.amount,
    )
    this.#apply(processor, next, this.#morph(opts.morphSeconds ?? 0))
    this.#changed()
  }

  /** A locked param is left alone by recalls and rolls. */
  lock(id: string, param: string, on: boolean): void {
    const processor = this.#processor(id)
    paramSpec(processor.type, param)
    processor.locks = processor.locks.filter((lock) => lock !== param)
    if (on) processor.locks.push(param)
    this.#changed()
  }

  // ---- buffers

  /** The player's sound file: an absolute path, or null for SuperCollider's bundled sample. */
  async setSample(id: string, path: string | null): Promise<void> {
    const processor = this.#processor(id)
    if (BENCH_MODULES[processor.type].buffer !== 'sample') {
      throw new Error(`${processor.type} plays no sample`)
    }
    if (path !== null && (typeof path !== 'string' || !isAbsolute(path))) {
      throw new Error('a sample path must be absolute')
    }
    processor.sample = path
    this.#changed()
    const work = this.#sampleWork.then(() => this.#swapSample(processor, path))
    this.#sampleWork = work.catch(() => {})
    return work
  }

  /**
   * Load `path` for the processor; a file scsynth cannot read puts back the name of the file
   * that is playing and rejects. Each swap loads its own path, whatever a later call has
   * written to `processor.sample` since.
   */
  async #swapSample(processor: Processor, path: string | null): Promise<void> {
    const id = processor.id
    // A load already on its way lands first, or it would put its buffer over this one.
    await this.settled()
    const live = this.#live()
    if (!live || !this.#processors.includes(processor)) return
    const old = this.#buffers.get(id)
    this.#loadError = null
    const bufnum = await this.#loadBuffer(live, processor, path)
    if (bufnum === null) {
      const reason = this.#loadError
      if (reason === null) return
      // A later call has named its own file since: it puts back what it needs itself.
      if (processor.sample === path) {
        processor.sample = this.#loadedSample.get(id) ?? null
        this.#changed()
      }
      throw new Error(reason)
    }
    const node = this.#nodes.get(id)
    if (node !== undefined) live.nSet(node, { buf: bufnum })
    else this.#spawnProcessor(live, processor)
    if (old !== undefined) this.#releaseBufnum(live, old)
  }

  /**
   * Record `seconds` into a player (#242): what reaches it on the Bench's bus, or one engine's
   * bus. The recording takes the place of the player's sound once it is whole, and lives as
   * long as this scsynth: the patch keeps the sound file's name, not the recording.
   */
  async record(id: string, seconds: number, source: 'bench' | EngineId = 'bench'): Promise<void> {
    const processor = this.#processor(id)
    if (BENCH_MODULES[processor.type].buffer !== 'sample') {
      throw new Error(`${processor.type} records nothing`)
    }
    if (!(seconds >= BENCH_RECORD_MIN_SECONDS && seconds <= BENCH_RECORD_MAX_SECONDS)) {
      throw new Error(
        `a recording is ${BENCH_RECORD_MIN_SECONDS} to ${BENCH_RECORD_MAX_SECONDS} seconds long`,
      )
    }
    if (this.#recording.has(id)) throw new Error(`${id} is recording already`)
    this.#recording.add(id)
    // One change of a player's sound at a time: a file picked meanwhile waits, and lands after.
    const work = this.#sampleWork
      .then(() => this.#recordNow(processor, seconds, source))
      .finally(() => this.#recording.delete(id))
    this.#sampleWork = work.catch(() => {})
    return work
  }

  async #recordNow(
    processor: Processor,
    seconds: number,
    source: 'bench' | EngineId,
  ): Promise<void> {
    const id = processor.id
    // Its own buffer first: the recorder goes right before the player's node.
    await this.settled()
    const live = this.#live()
    const bufnums = this.#bufnums
    if (!live || !bufnums || this.#bus === null || !this.#nodes.has(id)) {
      throw new Error(`${id} is not running: nothing to record`)
    }
    if (live.synthDefFailures.some((f) => f.def === BENCH_REC_DEF)) {
      throw new Error('this scsynth has no recorder')
    }
    const bus = source === 'bench' ? this.#bus : live.buses.engineBuses[ENGINE_IDS.indexOf(source)]
    if (bus === undefined) throw new Error(`no engine ${source}`)
    const epoch = this.#epoch
    const buses = live.buses
    const cut = () => new Error('the recording was cut short')
    const bufnum = bufnums.alloc(1)
    let node: number | null = null
    try {
      // A buffer takes scsynth's own rate, which only scsynth can tell: made at a guess, asked,
      // made again if the guess was off.
      await live.bufferCommand(
        { address: '/b_alloc', args: [bufnum, Math.round(seconds * RECORD_RATE_GUESS), 1] },
        BUFFER_TIMEOUT_MS,
      )
      const { sampleRate } = await live.bufferInfo(bufnum)
      if (sampleRate > 0 && sampleRate !== RECORD_RATE_GUESS) {
        await live.bufferCommand(
          { address: '/b_alloc', args: [bufnum, Math.round(seconds * sampleRate), 1] },
          BUFFER_TIMEOUT_MS,
        )
      }
      const target = this.#nodes.get(id)
      if (this.#live() !== live || epoch !== this.#epoch || target === undefined) throw cut()
      const tree = this.#tree
      const recorder = live.effectNodeIds.alloc()
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => done(new Error('the recorder never finished')),
          seconds * 1000 + RECORD_MARGIN_MS,
        )
        const done = (err?: Error) => {
          clearTimeout(timer)
          live.off('nodeEnd', onEnd)
          if (err) reject(err)
          else resolve()
        }
        // The recorder frees itself at the buffer's end; a CmdPeriod frees it sooner (no tree by then).
        const onEnd = (ended: number) => {
          if (ended !== recorder) return
          node = null
          done(this.#tree === tree && epoch === this.#epoch ? undefined : cut())
        }
        live.on('nodeEnd', onEnd)
        try {
          live.sNew(BENCH_REC_DEF, recorder, ADD_BEFORE, target, { bus, buf: bufnum })
          node = recorder
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)))
        }
      })
      if (!this.#processors.includes(processor) || this.#live() !== live) throw cut()
    } catch (err) {
      // On the scsynth it was made on, whatever became of the Bench meanwhile (a detach, a new
      // patch): a recorder still running goes first, then its buffer.
      // A new scsynth hands the same bufnum to someone else: leave it alone.
      if (live.state === 'ready' && live.buses === buses) {
        if (node !== null && this.#tree !== null && epoch === this.#epoch) live.nFree(node)
        this.#releaseBufnum(live, bufnum, bufnums)
      }
      throw err
    }
    const old = this.#buffers.get(id)
    this.#buffers.set(id, bufnum)
    const player = this.#nodes.get(id)
    if (player !== undefined) live.nSet(player, { buf: bufnum })
    if (old !== undefined) this.#releaseBufnum(live, old, bufnums)
  }

  /** What a visualizer hears at its point of the chain. */
  async levels(id: string): Promise<BenchLevels> {
    const processor = this.#processor(id)
    if (BENCH_MODULES[processor.type].buffer !== 'levels') {
      throw new Error(`${processor.type} reports no levels`)
    }
    const live = this.#live()
    const bufnum = this.#buffers.get(id)
    if (!live || bufnum === undefined || !this.#nodes.has(id)) {
      throw new Error(`${id} is not running`)
    }
    const values = await live.bufferGetn(bufnum, 0, LEVELS_FRAMES)
    return {
      peak: [values[0] ?? 0, values[1] ?? 0],
      rms: [values[2] ?? 0, values[3] ?? 0],
    }
  }

  /** Resolves once every buffer a module waits for is loaded (or has failed) and its node is spawned. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending])
  }

  // ---- lifecycle

  attach(port: BenchPort): void {
    if (this.#port) this.detach()
    this.#port = port
    port.on('state', this.#onState)
    port.on('master', this.#onMaster)
    port.on('cmdPeriod', this.#onCmdPeriod)
    if (port.state === 'ready' && port.masterNodeId !== null) this.#onMaster(port.masterNodeId)
  }

  /** Leave the session: on a running scsynth, free every node, buffer and bus we hold. */
  detach(): void {
    const port = this.#port
    if (!port) return
    port.off('state', this.#onState)
    port.off('master', this.#onMaster)
    port.off('cmdPeriod', this.#onCmdPeriod)
    this.#freeNodes()
    this.#freeBuffers()
    this.#forget()
    this.#port = null
  }

  #onState = (state: SessionState): void => {
    if (state !== 'ready') this.#forget()
    else if (this.#port && this.#port.masterNodeId !== null) this.#onMaster(this.#port.masterNodeId)
  }

  /** The tree was (re)built: at boot and after every CmdPeriod. Our nodes are not on it yet. */
  #onMaster = (nodeId: number): void => {
    const port = this.#port
    if (port?.state !== 'ready' || nodeId === this.#tree) return
    this.#tree = nodeId
    this.#spawnAll(port)
    void this.#freeStrays(port)
  }

  /**
   * After a CmdPeriod's rebuild: free any of our nodes from before it that is still in
   * BENCH_GROUP (the rack's #97, `#freeStrays`). A `/s_new` we sent just before we heard of
   * the CmdPeriod can reach scsynth after sclang rebuilt the tree: it lands there, we have
   * forgotten it, and the respawn builds the module again, so it would process the Bench's
   * bus twice. Effect node ids only grow, so every id below the bound taken when the
   * CmdPeriod began belongs to a node that should be gone, and the respawn's own are above
   * it. The query goes out on the socket the stray used, after it, so its reply sees it.
   * Known limit: a query that times out is not asked again; a stray stays until the next
   * CmdPeriod.
   */
  async #freeStrays(port: BenchPort): Promise<void> {
    const before = this.#strayBefore
    if (before === null) return
    const epoch = this.#epoch
    const tree = this.#tree
    try {
      const synths = await port.synthsIn(BENCH_GROUP)
      if (this.#port !== port || this.#epoch !== epoch || this.#tree !== tree) return
      for (const { node, def } of synths) {
        if (node < port.effectNodeIds.start || node >= before) continue
        console.error(`[usyn] CmdPeriod: freed a stray ${def} (node ${node}) on the rebuilt tree`)
        port.nFree(node)
      }
    } catch (err) {
      console.error(
        `[usyn] CmdPeriod: could not check the rebuilt tree for stray Bench nodes: ${errorText(err)}`,
      )
    }
  }

  /** A CmdPeriod frees every node; buses and buffers stay. Nothing is sent until the rebuilt tree. */
  #onCmdPeriod = (): void => {
    this.#tree = null
    this.#forgetNodes()
    // The bases went with the rest: every param is unmapped, and a connection
    // takes a bus again on the rebuilt tree (one dropped meanwhile leaves none behind).
    for (const paramBus of this.#paramBuses.values()) this.#control?.free(paramBus.bus)
    this.#paramBuses.clear()
    // Taken last: an allocator with no id left keeps the last bound (older nodes are still strays).
    if (this.#port?.state === 'ready') {
      try {
        this.#strayBefore = this.#port.effectNodeIds.alloc()
      } catch {
        // No id left: the respawn will say so.
      }
    }
  }

  #live(): BenchPort | null {
    const port = this.#port
    return port && port.state === 'ready' && this.#tree !== null ? port : null
  }

  /** The scsynth we knew is gone: nothing of ours exists any more. */
  #forget(): void {
    this.#epoch += 1
    this.#tree = null
    this.#strayBefore = null
    this.#forgetNodes()
    this.#buffers.clear()
    this.#loadedSample.clear()
    this.#paramBuses.clear()
    this.#busSet = null
    this.#control = null
    this.#bufnums = null
    this.#bus = null
  }

  #forgetNodes(): void {
    for (const timer of this.#morphTimers.values()) clearTimeout(timer)
    this.#morphTimers.clear()
    this.#nodes.clear()
    this.#running.clear()
    this.#outNode = null
  }

  // ---- spawning

  /** A tree with none of our nodes: the output, the chain, then every connection. */
  #spawnAll(port: BenchPort): void {
    this.#forgetNodes()
    if (this.#busSet !== port.buses) {
      // A new scsynth: new buses, no buffers.
      this.#epoch += 1
      this.#busSet = port.buses
      this.#control = port.buses.control.view()
      this.#bufnums = port.bufnums.view()
      this.#buffers.clear()
      this.#loadedSample.clear()
      this.#paramBuses.clear()
      this.#bus = null
    } else {
      // The same scsynth after a CmdPeriod: the base nodes are gone with the rest, so every
      // param starts unmapped and its connections take their buses again.
      for (const paramBus of this.#paramBuses.values()) this.#control?.free(paramBus.bus)
      this.#paramBuses.clear()
    }
    try {
      // The session's own (#237): the strips feed it, so it is the same for every Bench.
      this.#bus = port.buses.benchBus
      if (this.#silent(port, BENCH_OUT_DEF)) return
      this.#outNode = port.effectNodeIds.alloc()
      port.sNew(BENCH_OUT_DEF, this.#outNode, ADD_TO_TAIL, BENCH_GROUP, {
        bus: this.#bus,
        level: this.#level,
      })
    } catch (err) {
      this.#outNode = null
      console.error(`[usyn] the Bench is silent on this tree: ${errorText(err)}`)
      return
    }
    // Last to first, so each one finds the node it goes before.
    for (const processor of [...this.#processors].reverse()) this.#spawnProcessor(port, processor)
    // The ones onto a processor; each brings the connections onto its own modulator with it.
    for (const connection of this.#connections) {
      if (this.#processors.some((p) => p.id === connection.to.module)) {
        this.#spawnConnection(port, connection)
      }
    }
  }

  #silent(port: BenchPort, def: string): boolean {
    const failure = port.synthDefFailures.find((f) => f.def === def)
    if (failure) console.error(`[usyn] ${def} is silent on this scsynth: ${failure.error}`)
    return failure !== undefined
  }

  /** The live node the processor goes right before: the next one in the chain that runs, else the output. */
  #nodeAfter(processor: Processor): number | null {
    const from = this.#processors.indexOf(processor)
    for (const next of this.#processors.slice(from + 1)) {
      const node = this.#nodes.get(next.id)
      if (node !== undefined) return node
    }
    return this.#outNode
  }

  #spawnProcessor(port: BenchPort, processor: Processor): void {
    if (this.#outNode === null || this.#bus === null || this.#nodes.has(processor.id)) return
    const def = benchDefName(processor.type)
    if (this.#silent(port, def)) return
    const needsBuffer = BENCH_MODULES[processor.type].buffer !== undefined
    const bufnum = this.#buffers.get(processor.id)
    if (needsBuffer && bufnum === undefined) {
      // Its node follows its buffer. A tree rebuilt while the buffer is on its way starts no
      // second load: the first one spawns the node on whatever tree is there by then.
      const epoch = this.#epoch
      if (this.#loading.get(processor) === epoch) return
      this.#loading.set(processor, epoch)
      this.#track(
        this.#loadBuffer(port, processor)
          .then((loaded) => {
            if (loaded !== null && this.#live() === port) this.#spawnProcessor(port, processor)
          })
          .finally(() => {
            if (this.#loading.get(processor) === epoch) this.#loading.delete(processor)
          }),
      )
      return
    }
    try {
      const node = port.effectNodeIds.alloc()
      const direct: Record<string, number> = {}
      const maps: OscMessage[] = []
      for (const [param, value] of Object.entries(processor.params)) {
        const mapped = this.#paramBuses.get(paramKey(processor.id, param))
        if (mapped) maps.push(nMapMessage(node, param, mapped.bus))
        else direct[param] = value
      }
      port.sendBundle(IMMEDIATELY, [
        sNewMessage(def, node, ADD_BEFORE, this.#nodeAfter(processor) as number, {
          bus: this.#bus,
          bypass: processor.bypass ? 1 : 0,
          morph: DEFAULT_MORPH_SECONDS,
          ...(bufnum !== undefined ? { buf: bufnum } : {}),
          ...direct,
        }),
        ...maps,
      ])
      this.#nodes.set(processor.id, node)
    } catch (err) {
      console.error(`[usyn] Bench ${processor.id} (${processor.type}) is silent: ${errorText(err)}`)
    }
  }

  /** The connection nodes of the modulator `id`: one for every node of every connection from it. */
  #runningFrom(id: string): Running[] {
    return [...this.#running.values()].filter((running) => running.connection.from === id)
  }

  /** Start a connection: one node onto a processor's param, or one onto each node of the modulator it moves. */
  #spawnConnection(port: BenchPort, connection: Connection): void {
    const target = this.#processors.find((p) => p.id === connection.to.module)
    if (target) {
      this.#spawnRunning(port, connection, connection.id, {
        owner: target.id,
        type: target.type,
        params: target.params,
        node: this.#nodes.get(target.id),
      })
      return
    }
    for (const running of this.#runningFrom(connection.to.module)) {
      this.#spawnOnto(port, connection, running)
    }
  }

  /** One node of `connection` onto the running connection node `running` of the modulator it moves. */
  #spawnOnto(port: BenchPort, connection: Connection, running: Running): void {
    const moved = this.#modulators.find((m) => m.id === running.connection.from)
    // A loop can't get in (`closesLoop`); if one ever did, it stops here.
    if (!moved || running.id.split('>').includes(connection.id)) return
    this.#spawnRunning(port, connection, `${connection.id}>${running.id}`, {
      owner: running.id,
      type: moved.type,
      params: moved.params,
      node: running.node,
    })
  }

  /**
   * One connection node onto `sink`: the param's base first when this is its
   * first connection, the node right after it, the sink's control mapped to
   * the bus. Then the connections onto this connection's own modulator, each
   * with a node of its own for this one.
   */
  #spawnRunning(port: BenchPort, connection: Connection, id: string, sink: Sink): void {
    const modulator = this.#modulators.find((m) => m.id === connection.from)
    if (!modulator || this.#outNode === null || this.#running.has(id)) return
    const def = benchDefName(modulator.type)
    if (this.#silent(port, def) || this.#silent(port, BENCH_BASE_DEF)) return
    const key = paramKey(sink.owner, connection.to.param)
    const spec = paramSpec(sink.type, connection.to.param)
    let node: number
    let made: number | null = null
    try {
      const messages: OscMessage[] = []
      let paramBus = this.#paramBuses.get(key)
      if (!paramBus) {
        made = (this.#control as BusAllocator).alloc(1)
        paramBus = { bus: made, base: port.effectNodeIds.alloc() }
        messages.push(
          sNewMessage(BENCH_BASE_DEF, paramBus.base, ADD_TO_HEAD, BENCH_GROUP, {
            bus: paramBus.bus,
            value: sink.params[spec.id] ?? spec.default,
          }),
        )
      }
      node = port.effectNodeIds.alloc()
      messages.push(
        sNewMessage(def, node, ADD_AFTER, paramBus.base, {
          bus: paramBus.bus,
          depth: connection.depth,
          span: spec.max - spec.min,
          ...modulator.params,
        }),
      )
      if (sink.node !== undefined && !this.#paramBuses.has(key)) {
        messages.push(nMapMessage(sink.node, spec.id, paramBus.bus))
      }
      port.sendBundle(IMMEDIATELY, messages)
      this.#paramBuses.set(key, paramBus)
    } catch (err) {
      console.error(`[usyn] Bench connection ${connection.id} is silent: ${errorText(err)}`)
      // The bus this call took reached no map: give it back.
      if (made !== null) this.#control?.free(made)
      return
    }
    const running: Running = { id, connection, node, owner: sink.owner }
    this.#running.set(id, running)
    for (const onto of this.#connections) {
      if (onto.to.module === modulator.id) this.#spawnOnto(port, onto, running)
    }
  }

  /**
   * Take a connection out, with every node it runs as and every node that
   * moved one of those. The last connection on a param unmaps it and puts its
   * own value back.
   */
  #dropConnection(port: BenchPort | null, connection: Connection): void {
    this.#connections.splice(this.#connections.indexOf(connection), 1)
    const own = [...this.#running.values()].filter((running) => running.connection === connection)
    // Its nodes, and whatever was moving them: those nodes have nothing left to move.
    const gone = new Map<string, Running>(own.map((running) => [running.id, running]))
    for (let grew = true; grew; ) {
      grew = false
      for (const running of this.#running.values()) {
        if (gone.has(running.owner) && !gone.has(running.id)) {
          gone.set(running.id, running)
          grew = true
        }
      }
    }
    for (const id of gone.keys()) this.#running.delete(id)
    const messages: OscMessage[] = []
    const freeBus = (key: string): void => {
      const paramBus = this.#paramBuses.get(key)
      if (!paramBus) return
      this.#paramBuses.delete(key)
      this.#control?.free(paramBus.bus)
      messages.push({ address: '/n_free', args: [paramBus.base] })
    }
    // The params of the nodes that go: their buses and bases go with them.
    for (const [key] of [...this.#paramBuses]) {
      if (gone.has(key.slice(0, key.lastIndexOf('.')))) freeBus(key)
    }
    // The params this connection moved, on nodes that stay.
    for (const running of own) {
      const key = paramKey(running.owner, connection.to.param)
      const shared = [...this.#running.values()].some(
        (other) =>
          other.owner === running.owner && other.connection.to.param === connection.to.param,
      )
      if (shared || !this.#paramBuses.has(key)) continue
      const sink = this.#sinkOf(running.owner)
      if (sink?.node !== undefined) {
        messages.push(
          nMapMessage(sink.node, connection.to.param, -1),
          nSetMessage(sink.node, {
            [connection.to.param]: sink.params[connection.to.param] as number,
          }),
        )
      }
      freeBus(key)
    }
    for (const running of gone.values()) messages.push({ address: '/n_free', args: [running.node] })
    if (port && messages.length > 0) port.sendBundle(IMMEDIATELY, messages)
  }

  /** The processor or the running connection node an owner id names, while it is there. */
  #sinkOf(owner: string): Sink | null {
    const processor = this.#processors.find((p) => p.id === owner)
    if (processor) {
      return {
        owner,
        type: processor.type,
        params: processor.params,
        node: this.#nodes.get(owner),
      }
    }
    const running = this.#running.get(owner)
    const modulator = running && this.#modulators.find((m) => m.id === running.connection.from)
    if (!running || !modulator) return null
    return { owner, type: modulator.type, params: modulator.params, node: running.node }
  }

  /**
   * New values for a processor, in one bundle: a modulated param's goes to its
   * base node (never an `/n_set` on a mapped control), the rest to the
   * processor, with the glide they travel at. A morph longer than the default
   * is put back once it is over, so the next knob move doesn't crawl.
   */
  #apply(processor: Processor, next: Readonly<Record<string, number>>, morphSeconds: number): void {
    const changed = Object.entries(next).filter(
      ([param, value]) => processor.params[param] !== value,
    )
    Object.assign(processor.params, next)
    const port = this.#live()
    if (!port) return
    const node = this.#nodes.get(processor.id)
    if (node === undefined) {
      // No node yet (its buffer is on its way): a modulated param's base still takes the value.
      const bases = changed.flatMap(([param, value]) => {
        const mapped = this.#paramBuses.get(paramKey(processor.id, param))
        return mapped ? [nSetMessage(mapped.base, { value })] : []
      })
      if (bases.length > 0) port.sendBundle(IMMEDIATELY, bases)
      return
    }
    const morphing = this.#morphTimers.has(processor.id)
    if (changed.length === 0 && !morphing) return
    this.#clearMorphTimer(processor.id)
    const direct: Record<string, number> = {}
    const messages: OscMessage[] = []
    for (const [param, value] of changed) {
      const mapped = this.#paramBuses.get(paramKey(processor.id, param))
      if (mapped) messages.push(nSetMessage(mapped.base, { value }))
      else direct[param] = value
    }
    const glide = Math.max(DEFAULT_MORPH_SECONDS, morphSeconds)
    if (glide > DEFAULT_MORPH_SECONDS || morphing) direct.morph = glide
    if (Object.keys(direct).length > 0) messages.unshift(nSetMessage(node, direct))
    port.sendBundle(IMMEDIATELY, messages)
    if (glide > DEFAULT_MORPH_SECONDS) {
      const timer = setTimeout(() => {
        this.#morphTimers.delete(processor.id)
        const live = this.#live()
        if (live && this.#nodes.get(processor.id) === node) {
          live.nSet(node, { morph: DEFAULT_MORPH_SECONDS })
        }
      }, glide * 1000)
      timer.unref?.()
      this.#morphTimers.set(processor.id, timer)
    }
  }

  #clearMorphTimer(id: string): void {
    const timer = this.#morphTimers.get(id)
    if (timer === undefined) return
    clearTimeout(timer)
    this.#morphTimers.delete(id)
  }

  // ---- buffers

  /** Load the processor's buffer into a fresh bufnum; null when it failed or scsynth changed meanwhile. */
  async #loadBuffer(
    port: BenchPort,
    processor: Processor,
    sample: string | null | undefined = processor.sample,
  ): Promise<number | null> {
    const epoch = this.#epoch
    const buses = port.buses
    const bufnums = this.#bufnums
    if (!bufnums) return null
    let bufnum: number | null = null
    try {
      if (BENCH_MODULES[processor.type].buffer === 'levels') {
        bufnum = bufnums.alloc(1)
        await port.bufferCommand(
          { address: '/b_alloc', args: [bufnum, LEVELS_FRAMES, 1] },
          BUFFER_TIMEOUT_MS,
        )
      } else {
        const source = sample ?? this.#defaultSample(port)
        const imported = await importSample(source, port.audioDir)
        if (epoch !== this.#epoch) return null
        bufnum = bufnums.alloc(1)
        await port.bufferCommand(
          { address: '/b_allocReadChannel', args: [bufnum, imported.copyPath, 0, -1, 0] },
          BUFFER_TIMEOUT_MS,
        )
      }
    } catch (err) {
      this.#loadError = errorText(err)
      console.error(
        `[usyn] Bench ${processor.id} (${processor.type}) has no buffer: ${errorText(err)}`,
      )
      if (bufnum !== null && epoch === this.#epoch) this.#releaseBufnum(port, bufnum)
      return null
    }
    if (epoch !== this.#epoch) {
      // A detach leaves the scsynth running, so the buffer goes; a new scsynth reuses the bufnum.
      if (port.state === 'ready' && port.buses === buses) {
        this.#releaseBufnum(port, bufnum, bufnums)
      }
      return null
    }
    if (!this.#processors.includes(processor)) {
      this.#releaseBufnum(port, bufnum)
      return null
    }
    this.#buffers.set(processor.id, bufnum)
    this.#loadedSample.set(processor.id, sample ?? null)
    return bufnum
  }

  #defaultSample(port: BenchPort): string {
    if (port.resourceDir === null) throw new Error('SuperCollider’s resource dir is not known yet')
    return defaultSamplePath(port.resourceDir)
  }

  /** `/b_free`, and the bufnum back only once scsynth says it is done. */
  #releaseBufnum(port: BenchPort, bufnum: number, bufnums = this.#bufnums): void {
    this.#track(
      port.bufferCommand({ address: '/b_free', args: [bufnum] }).then(
        () => bufnums?.free(bufnum),
        (err) => console.error(`[usyn] Bench buffer ${bufnum} was not freed: ${errorText(err)}`),
      ),
    )
  }

  #freeBuffer(id: string): void {
    const bufnum = this.#buffers.get(id)
    this.#buffers.delete(id)
    this.#loadedSample.delete(id)
    // A buffer outlives a CmdPeriod, so it is freed with or without a tree.
    const port = this.#port
    if (port?.state === 'ready' && bufnum !== undefined) this.#releaseBufnum(port, bufnum)
  }

  #freeBuffers(): void {
    for (const id of [...this.#buffers.keys()]) this.#freeBuffer(id)
    this.#loadedSample.clear()
  }

  /** Free every node of ours on a running tree, and give the params' buses back. */
  #freeNodes(): void {
    const port = this.#live()
    const nodes = [
      ...this.#nodes.values(),
      ...[...this.#running.values()].map((running) => running.node),
      ...[...this.#paramBuses.values()].map((paramBus) => paramBus.base),
      ...(this.#outNode !== null ? [this.#outNode] : []),
    ]
    if (port && nodes.length > 0) {
      try {
        port.sendBundle(
          IMMEDIATELY,
          nodes.map((node): OscMessage => ({ address: '/n_free', args: [node] })),
        )
      } catch (err) {
        console.error(`[usyn] could not free the Bench's nodes: ${errorText(err)}`)
      }
    }
    for (const paramBus of this.#paramBuses.values()) this.#control?.free(paramBus.bus)
    this.#paramBuses.clear()
    this.#forgetNodes()
  }

  #track(work: Promise<void>): void {
    const tracked = work
      .catch((err) => console.error(`[usyn] Bench: ${errorText(err)}`))
      .finally(() => this.#pending.delete(tracked))
    this.#pending.add(tracked)
  }

  // ---- checks

  #changed(): BenchPatch {
    const patch = this.patch()
    this.emit('change', patch)
    return patch
  }

  #newId(prefix: string): string {
    const taken = new Set([
      ...this.#processors.map((p) => p.id),
      ...this.#modulators.map((m) => m.id),
      ...this.#connections.map((c) => c.id),
    ])
    let id = `${prefix}${this.#nextId++}`
    while (taken.has(id)) id = `${prefix}${this.#nextId++}`
    return id
  }

  #processor(id: string): Processor {
    const processor = this.#processors.find((p) => p.id === id)
    if (!processor) throw new Error(`no processor ${id}`)
    return processor
  }

  #connection(id: string): Connection {
    const connection = this.#connections.find((c) => c.id === id)
    if (!connection) throw new Error(`no connection ${id}`)
    return connection
  }

  /** Every named param exists and is a finite number: each clamped to its range. */
  #checked(type: ModuleType, params: Readonly<Record<string, number>>): Record<string, number> {
    return Object.fromEntries(
      Object.entries(params).map(([param, value]) => [
        param,
        clampParam(paramSpec(type, param), value),
      ]),
    )
  }

  #index(index: number, max: number): number {
    if (!Number.isInteger(index)) throw new RangeError(`a chain position must be a whole number`)
    return Math.min(max, Math.max(0, index))
  }

  #slot(slot: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= SNAPSHOT_SLOTS) {
      throw new RangeError(`snapshot ${slot} outside 0..${SNAPSHOT_SLOTS - 1}`)
    }
    return slot
  }

  #depth(depth: number): number {
    if (typeof depth !== 'number' || !Number.isFinite(depth)) {
      throw new Error('depth must be a finite number')
    }
    return Math.min(DEPTH_MAX, Math.max(DEPTH_MIN, depth))
  }

  #morph(seconds: number): number {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      throw new Error('a morph time must be 0 or more seconds')
    }
    return Math.min(600, seconds)
  }
}
