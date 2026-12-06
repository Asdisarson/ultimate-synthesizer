import { isAbsolute } from 'node:path'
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
  benchDefName,
  DEFAULT_MORPH_SECONDS,
  LEVELS_FRAMES,
} from './defs.js'
import {
  BENCH_MODULES,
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
  | 'audioDir'
  | 'resourceDir'
  | 'bufnums'
  | 'buses'
  | 'effectNodeIds'
  | 'synthDefFailures'
>

/** How long a removed processor's bypass fade gets before its node is freed: a schedule, like the inserts'. */
export const BENCH_FREE_AFTER_MS = 60
/** How long after a removed node's scheduled free its buffer is freed. */
const BUFFER_FREE_MARGIN_MS = 40
const IMMEDIATELY = 1n
const BUFFER_TIMEOUT_MS = 60_000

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

const paramKey = (module: string, param: string): string => `${module}.${param}`
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class Bench extends TypedEmitter<BenchEvents> {
  #processors: Processor[] = []
  #modulators: Modulator[] = []
  #connections: Connection[] = []
  #level = 1
  #nextId = 1

  #port: BenchPort | null = null
  /** The `usyn-master` of the tree our nodes are on; null while there is none. */
  #tree: number | null = null
  /** Bumped whenever the scsynth we knew is gone or we leave it: stale async work stops. */
  #epoch = 0
  /** The bus set our buses came from: a new scsynth has a new one. */
  #busSet: BenchPort['buses'] | null = null
  #audio: BusAllocator | null = null
  #control: BusAllocator | null = null
  #bufnums: BufnumAllocator | null = null
  #bus: number | null = null
  #outNode: number | null = null
  readonly #nodes = new Map<string, number>()
  readonly #buffers = new Map<string, number>()
  readonly #paramBuses = new Map<string, ParamBus>()
  readonly #connectionNodes = new Map<string, number>()
  readonly #morphTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #pending = new Set<Promise<void>>()
  /** Processors whose buffer is on its way, with the epoch the load began in: one load each. */
  readonly #loading = new Map<Processor, number>()
  /** One sample change at a time: the next waits for the one before it. */
  #sampleWork: Promise<void> = Promise.resolve()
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
        this.#track(
          new Promise<void>((resolve) => {
            setTimeout(resolve, BENCH_FREE_AFTER_MS + BUFFER_FREE_MARGIN_MS).unref?.()
          }).then(() => {
            if (live.state === 'ready') this.#releaseBufnum(live, bufnum, bufnums)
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
        for (const connection of this.#connections) {
          const node = this.#connectionNodes.get(connection.id)
          if (connection.from === id && node !== undefined) live.nSet(node, checked)
        }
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
   * Connect a modulator to a processor's param: `depth` of the param's range
   * (−2..2). A modulator may be connected to the same param more than once;
   * every connection moves on its own, and they add up.
   */
  connect(
    from: string,
    to: { readonly module: string; readonly param: string },
    depth = 1,
  ): string {
    const modulator = this.#modulators.find((m) => m.id === from)
    if (!modulator) throw new Error(`no modulator ${from}`)
    const target = this.#processor(to.module)
    paramSpec(target.type, to.param)
    if (this.#connections.length >= MAX_CONNECTIONS) {
      throw new Error(`the Bench holds at most ${MAX_CONNECTIONS} connections`)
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
    const node = this.#connectionNodes.get(id)
    const live = this.#live()
    if (live && node !== undefined) live.nSet(node, { depth: connection.depth })
    this.#changed()
  }

  /** Fire a Peak by hand: every connection of it draws its own chance. */
  trigger(id: string): void {
    const modulator = this.#modulators.find((m) => m.id === id)
    if (!modulator) throw new Error(`no modulator ${id}`)
    if (modulator.type !== 'peak') throw new Error(`${modulator.type} has no trigger`)
    const live = this.#live()
    if (!live) return
    for (const connection of this.#connections) {
      const node = this.#connectionNodes.get(connection.id)
      if (connection.from === id && node !== undefined) live.nSet(node, { t_trig: 1 })
    }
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
    const before = processor.sample
    processor.sample = path
    this.#changed()
    const work = this.#sampleWork.then(() => this.#swapSample(processor, before))
    this.#sampleWork = work.catch(() => {})
    return work
  }

  /** Load the processor's new file; a file scsynth cannot read puts the old one's name back and rejects. */
  async #swapSample(processor: Processor, before: string | null | undefined): Promise<void> {
    const id = processor.id
    // A load already on its way lands first, or it would put its buffer over this one.
    await this.settled()
    const live = this.#live()
    if (!live || !this.#processors.includes(processor)) return
    const old = this.#buffers.get(id)
    this.#loadError = null
    const bufnum = await this.#loadBuffer(live, processor)
    if (bufnum === null) {
      const reason = this.#loadError
      if (reason === null) return
      processor.sample = before ?? null
      this.#changed()
      throw new Error(reason)
    }
    const node = this.#nodes.get(id)
    if (node !== undefined) live.nSet(node, { buf: bufnum })
    else this.#spawnProcessor(live, processor)
    if (old !== undefined) this.#releaseBufnum(live, old)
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
    if (this.#bus !== null) this.#audio?.free(this.#bus)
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
  }

  /** A CmdPeriod frees every node; buses and buffers stay. Nothing is sent until the rebuilt tree. */
  #onCmdPeriod = (): void => {
    this.#tree = null
    this.#forgetNodes()
  }

  #live(): BenchPort | null {
    const port = this.#port
    return port && port.state === 'ready' && this.#tree !== null ? port : null
  }

  /** The scsynth we knew is gone: nothing of ours exists any more. */
  #forget(): void {
    this.#epoch += 1
    this.#tree = null
    this.#forgetNodes()
    this.#buffers.clear()
    this.#paramBuses.clear()
    this.#busSet = null
    this.#audio = null
    this.#control = null
    this.#bufnums = null
    this.#bus = null
  }

  #forgetNodes(): void {
    for (const timer of this.#morphTimers.values()) clearTimeout(timer)
    this.#morphTimers.clear()
    this.#nodes.clear()
    this.#connectionNodes.clear()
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
      this.#audio = port.buses.audio.view()
      this.#control = port.buses.control.view()
      this.#bufnums = port.bufnums.view()
      this.#buffers.clear()
      this.#paramBuses.clear()
      this.#bus = null
    } else {
      // The same scsynth after a CmdPeriod: the base nodes are gone with the rest, so every
      // param starts unmapped and its connections take their buses again.
      for (const paramBus of this.#paramBuses.values()) this.#control?.free(paramBus.bus)
      this.#paramBuses.clear()
    }
    try {
      this.#bus ??= (this.#audio as BusAllocator).alloc(2)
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
    for (const connection of this.#connections) this.#spawnConnection(port, connection)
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

  #spawnConnection(port: BenchPort, connection: Connection): void {
    const modulator = this.#modulators.find((m) => m.id === connection.from)
    const target = this.#processors.find((p) => p.id === connection.to.module)
    if (!modulator || !target || this.#outNode === null) return
    const def = benchDefName(modulator.type)
    if (this.#silent(port, def) || this.#silent(port, BENCH_BASE_DEF)) return
    const key = paramKey(target.id, connection.to.param)
    const spec = paramSpec(target.type, connection.to.param)
    try {
      const messages: OscMessage[] = []
      let paramBus = this.#paramBuses.get(key)
      if (!paramBus) {
        paramBus = {
          bus: (this.#control as BusAllocator).alloc(1),
          base: port.effectNodeIds.alloc(),
        }
        messages.push(
          sNewMessage(BENCH_BASE_DEF, paramBus.base, ADD_TO_HEAD, BENCH_GROUP, {
            bus: paramBus.bus,
            value: target.params[spec.id] ?? spec.default,
          }),
        )
      }
      const node = port.effectNodeIds.alloc()
      messages.push(
        sNewMessage(def, node, ADD_AFTER, paramBus.base, {
          bus: paramBus.bus,
          depth: connection.depth,
          span: spec.max - spec.min,
          ...modulator.params,
        }),
      )
      const targetNode = this.#nodes.get(target.id)
      if (targetNode !== undefined && !this.#paramBuses.has(key)) {
        messages.push(nMapMessage(targetNode, spec.id, paramBus.bus))
      }
      port.sendBundle(IMMEDIATELY, messages)
      this.#paramBuses.set(key, paramBus)
      this.#connectionNodes.set(connection.id, node)
    } catch (err) {
      console.error(`[usyn] Bench connection ${connection.id} is silent: ${errorText(err)}`)
    }
  }

  /** Take a connection out; the last one on a param unmaps it and puts its own value back. */
  #dropConnection(port: BenchPort | null, connection: Connection): void {
    this.#connections.splice(this.#connections.indexOf(connection), 1)
    const node = this.#connectionNodes.get(connection.id)
    this.#connectionNodes.delete(connection.id)
    const key = paramKey(connection.to.module, connection.to.param)
    const paramBus = this.#paramBuses.get(key)
    const last = !this.#connections.some((c) => paramKey(c.to.module, c.to.param) === key)
    if (last) this.#paramBuses.delete(key)
    if (last && paramBus) this.#control?.free(paramBus.bus)
    if (!port) return
    const messages: OscMessage[] = []
    if (last && paramBus) {
      const target = this.#processors.find((p) => p.id === connection.to.module)
      const targetNode = this.#nodes.get(connection.to.module)
      if (target && targetNode !== undefined) {
        messages.push(
          nMapMessage(targetNode, connection.to.param, -1),
          nSetMessage(targetNode, {
            [connection.to.param]: target.params[connection.to.param] as number,
          }),
        )
      }
      messages.push({ address: '/n_free', args: [paramBus.base] })
    }
    if (node !== undefined) messages.push({ address: '/n_free', args: [node] })
    if (messages.length > 0) port.sendBundle(IMMEDIATELY, messages)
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
  async #loadBuffer(port: BenchPort, processor: Processor): Promise<number | null> {
    const epoch = this.#epoch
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
        const source = processor.sample ?? this.#defaultSample(port)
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
      if (port.state === 'ready') this.#releaseBufnum(port, bufnum, bufnums)
      return null
    }
    if (!this.#processors.includes(processor)) {
      this.#releaseBufnum(port, bufnum)
      return null
    }
    this.#buffers.set(processor.id, bufnum)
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
    // A buffer outlives a CmdPeriod, so it is freed with or without a tree.
    const port = this.#port
    if (port?.state === 'ready' && bufnum !== undefined) this.#releaseBufnum(port, bufnum)
  }

  #freeBuffers(): void {
    for (const id of [...this.#buffers.keys()]) this.#freeBuffer(id)
  }

  /** Free every node of ours on a running tree, and give the params' buses back. */
  #freeNodes(): void {
    const port = this.#live()
    const nodes = [
      ...this.#nodes.values(),
      ...this.#connectionNodes.values(),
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
