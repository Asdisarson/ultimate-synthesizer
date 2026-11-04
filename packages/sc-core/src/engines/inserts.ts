import type { OscMessage } from '../osc/types.js'
import { wallClockMs } from '../perform/scheduler.js'
import { INSERT_SLOTS, stripNodeId } from '../server/layout.js'
import { ADD_BEFORE } from '../server/sc-server.js'
import { ENGINE_IDS, type EngineId } from './catalog.js'
import { retireNodes } from './effect-nodes.js'
import { applyInsertPatch, type Insert, type InsertPatch, insertDefName } from './mix/inserts.js'
import type { RackPort } from './rack.js'

/**
 * A removed or replaced insert fades out (its `bypass` lag, 20 ms) and is
 * freed by a bundle timetagged this far ahead — a schedule, not a readiness
 * guess: the fade is the def's own fixed lag.
 */
export const INSERT_FREE_AFTER_MS = 60

/** The slice of the rack's port the inserts drive. */
export type InsertPort = Pick<
  RackPort,
  'sNew' | 'nSet' | 'nFree' | 'sendBundle' | 'synthDefFailures' | 'effectNodeIds'
>

export interface InsertChainsOptions {
  /** The port while the rack's generation is live and ready; null otherwise. */
  readonly port: () => InsertPort | null
  /** `engine`'s private bus on that scsynth (the rack's, from its generation). */
  readonly bus: (engine: EngineId) => number
  /** Wall-clock ms for timetags (default `wallClockMs`). */
  readonly now?: () => number
  /** An insert node was (re)built: the modulation maps the assignments that target it (#92). */
  readonly onSpawn?: (engine: EngineId, slot: number, node: number) => void
  /** A slot's insert changed type: the assignments onto params the new type lacks go, tree or no tree (#94). */
  readonly onRetype?: (engine: EngineId, slot: number) => void
  /** The params of `engine`'s `slot` an assignment holds: a knob on one goes to `onBase`, never the node. */
  readonly mapped?: (engine: EngineId, slot: number) => ReadonlySet<string>
  readonly onBase?: (engine: EngineId, slot: number, param: string, value: number) => void
  /** A slot was emptied, or an insert moved (the ones between shifting): the modulation follows (#92). */
  readonly onClear?: (engine: EngineId, slot: number) => void
  readonly onMove?: (engine: EngineId, from: number, to: number) => void
}

/**
 * Each channel strip's inserts (#90): four slots per engine, any insert in any
 * slot. Keeps the slots' state, and while SC runs, one node per filled slot in
 * STRIPS_GROUP, in slot order, just before the engine's strip node. An insert
 * fades in when added and out when removed or replaced (its `bypass`
 * crossfade), a reorder moves the live nodes in one bundle, and a bypass or a
 * knob is a `/n_set` — no node is rebuilt for any of them.
 */
export class InsertChains {
  readonly #slots = perEngine<Insert | null>(null)
  readonly #nodes = perEngine<number | null>(null)
  /** `all()`'s last answer, until an edit. */
  #view: Readonly<Record<EngineId, readonly (Insert | null)[]>> | null = null
  readonly #port: () => InsertPort | null
  readonly #bus: (engine: EngineId) => number
  readonly #now: () => number
  readonly #hooks: Pick<
    InsertChainsOptions,
    'onSpawn' | 'onRetype' | 'mapped' | 'onBase' | 'onClear' | 'onMove'
  >
  /** A CmdPeriod freed our nodes and the tree is being rebuilt: nothing to send to until `spawnAll`. */
  #treeGone = false

  constructor(opts: InsertChainsOptions) {
    this.#port = opts.port
    this.#bus = opts.bus
    this.#now = opts.now ?? wallClockMs
    this.#hooks = {
      onSpawn: opts.onSpawn,
      onRetype: opts.onRetype,
      mapped: opts.mapped,
      onBase: opts.onBase,
      onClear: opts.onClear,
      onMove: opts.onMove,
    }
  }

  /** `engine`'s four slots, in order (null: empty). */
  slots(engine: EngineId): readonly (Insert | null)[] {
    return [...this.#slots[engine]]
  }

  /** Every engine's slots (the same object until the next edit). */
  all(): Readonly<Record<EngineId, readonly (Insert | null)[]>> {
    this.#view ??= Object.freeze(
      Object.fromEntries(ENGINE_IDS.map((id) => [id, Object.freeze(this.slots(id))])),
    ) as Readonly<Record<EngineId, readonly (Insert | null)[]>>
    return this.#view
  }

  /** The live node of `engine`'s `slot`, if any (tests, diagnostics). */
  nodeOf(engine: EngineId, slot: number): number | null {
    return this.#nodes[engine][slot] ?? null
  }

  /**
   * A tree with none of our nodes on it — a new generation, or the tree a
   * CmdPeriod rebuilt: spawn every filled slot, in order, at once (nothing
   * plays through it yet, so no fade).
   */
  spawnAll(): void {
    this.forget()
    this.#treeGone = false
    for (const engine of ENGINE_IDS) {
      for (let slot = INSERT_SLOTS - 1; slot >= 0; slot--) this.#spawn(engine, slot, false)
    }
  }

  /** Our nodes are gone: keep the slots, forget the nodes. */
  forget(): void {
    for (const engine of ENGINE_IDS) this.#nodes[engine].fill(null)
  }

  /**
   * A CmdPeriod freed every node, ours and the strips': until the rebuilt
   * tree arrives (`spawnAll`) a change only updates the slots — a send would
   * target a node that isn't there.
   */
  treeGone(): void {
    this.forget()
    this.#treeGone = true
  }

  /**
   * Leaving a tree that keeps running (the voices' release tails still sound
   * through our nodes): fade every node of ours out, free them after the fade
   * in one bundle, and forget them.
   */
  retireAll(): void {
    const port = this.#live()
    const nodes = ENGINE_IDS.flatMap((engine) =>
      this.#nodes[engine].filter((node): node is number => node !== null),
    )
    if (port && nodes.length > 0) this.#retire(port, nodes)
    this.forget()
  }

  /**
   * What `set` would store for `current` (null: an empty slot) and `patch`,
   * checked as `set` checks it — a bad patch, or an insert whose SynthDef
   * this boot couldn't install, throws — changing nothing (#95: a whole
   * request is checked before any of it lands).
   */
  prepare(current: Insert | null, patch: InsertPatch): Insert {
    const next = applyInsertPatch(current, patch)
    const port = this.#live()
    if (port) assertInstalled(port, next)
    return next
  }

  /**
   * Put an insert in `engine`'s `slot`, or change the one there: a new type
   * (at its defaults), bypass, or params. A new or replacing insert fades in;
   * a replaced one fades out. Throws, changing nothing, on a bad slot or
   * patch, or an insert whose SynthDef this boot couldn't install.
   */
  set(engine: EngineId, slot: number, patch: InsertPatch): Insert {
    assertSlot(slot)
    const current = this.#slots[engine][slot] ?? null
    const next = this.prepare(current, patch)
    const port = this.#live()
    this.#slots[engine][slot] = next
    this.#view = null
    if (next.type !== current?.type) this.#hooks.onRetype?.(engine, slot)
    const node = this.#nodes[engine][slot] ?? null
    if (!port) return next
    if (node === null) {
      this.#spawn(engine, slot, true)
    } else if (next.type !== current?.type) {
      this.#retire(port, [node])
      this.#nodes[engine][slot] = null
      this.#spawn(engine, slot, true)
    } else {
      // Only what moved: a knob is one small /n_set — unless an assignment holds
      // the param: then the knob is the modulation's new base (#92).
      const changed: Record<string, number> = {}
      const mapped = this.#hooks.mapped?.(engine, slot)
      for (const [id, value] of Object.entries(next.params)) {
        if (current?.params[id] === value) continue
        if (mapped?.has(id)) this.#hooks.onBase?.(engine, slot, id, value)
        else changed[id] = value
      }
      if (next.bypass !== current?.bypass) changed.bypass = next.bypass ? 1 : 0
      if (Object.keys(changed).length > 0) port.nSet(node, changed)
    }
    return next
  }

  /** Empty `engine`'s `slot`: its insert fades out and is freed. */
  clear(engine: EngineId, slot: number): void {
    assertSlot(slot)
    this.#hooks.onClear?.(engine, slot)
    this.#slots[engine][slot] = null
    this.#view = null
    const node = this.#nodes[engine][slot] ?? null
    this.#nodes[engine][slot] = null
    const port = this.#live()
    if (port && node !== null) this.#retire(port, [node])
  }

  /**
   * Move `engine`'s insert in slot `from` to slot `to`, the ones between
   * shifting over: the live nodes are re-placed in one bundle, none rebuilt.
   */
  move(engine: EngineId, from: number, to: number): void {
    assertSlot(from)
    assertSlot(to)
    if (from === to) return
    const slots = this.#slots[engine]
    const nodes = this.#nodes[engine]
    slots.splice(to, 0, ...slots.splice(from, 1))
    nodes.splice(to, 0, ...nodes.splice(from, 1))
    this.#view = null
    this.#hooks.onMove?.(engine, from, to)
    const port = this.#live()
    if (!port) return
    // Back to front: each live node right before the next one (the last before the strip).
    const moves: OscMessage[] = []
    let target = stripNodeId(engine)
    for (let slot = INSERT_SLOTS - 1; slot >= 0; slot--) {
      const node = nodes[slot]
      if (node === null || node === undefined) continue
      moves.push({ address: '/n_before', args: [node, target] })
      target = node
    }
    if (moves.length > 0) port.sendBundle(1n, moves)
  }

  /** The port, when there is a tree to send to. */
  #live(): InsertPort | null {
    return this.#treeGone ? null : this.#port()
  }

  /** Spawn `engine`'s `slot` (if filled) right before the next live slot, or the strip. */
  #spawn(engine: EngineId, slot: number, fadeIn: boolean): void {
    const insert = this.#slots[engine][slot]
    const port = this.#live()
    if (!insert || !port) return
    const failure = port.synthDefFailures.find((f) => f.def === insertDefName(insert.type))
    if (failure) {
      console.error(
        `[usyn] ${engine}'s insert ${slot} (${insert.type}) is silent on this scsynth: ${failure.error}`,
      )
      return
    }
    const later = this.#nodes[engine].slice(slot + 1).find((node) => node !== null)
    const target = later ?? stripNodeId(engine)
    const bus = this.#bus(engine)
    const node = port.effectNodeIds.alloc()
    const bypass = fadeIn || insert.bypass ? 1 : 0
    port.sNew(insertDefName(insert.type), node, ADD_BEFORE, target, {
      ...insert.params,
      bus,
      bypass,
    })
    // Spawned bypassed, its lag starts dry; unbypassing fades it in.
    if (fadeIn && !insert.bypass) port.nSet(node, { bypass: 0 })
    this.#nodes[engine][slot] = node
    this.#hooks.onSpawn?.(engine, slot, node)
  }

  /** Fade `nodes` out (bypass) and free them once the fade is done (effect-nodes.ts). */
  #retire(port: InsertPort, nodes: readonly number[]): void {
    retireNodes(port, nodes, {
      control: 'bypass',
      value: 1,
      afterMs: INSERT_FREE_AFTER_MS,
      now: this.#now(),
    })
  }
}

function assertSlot(slot: number): void {
  if (!Number.isInteger(slot) || slot < 0 || slot >= INSERT_SLOTS) {
    throw new RangeError(`insert slot ${slot} outside 0..${INSERT_SLOTS - 1}`)
  }
}

function assertInstalled(port: InsertPort, insert: Insert): void {
  const failure = port.synthDefFailures.find((f) => f.def === insertDefName(insert.type))
  if (failure) throw new Error(`the '${insert.type}' insert is unavailable: ${failure.error}`)
}

/** One `INSERT_SLOTS`-long array per engine, filled with `empty`. */
function perEngine<T>(empty: T): Record<EngineId, T[]> {
  return Object.fromEntries(
    ENGINE_IDS.map((id) => [id, Array.from({ length: INSERT_SLOTS }, () => empty)]),
  ) as Record<EngineId, T[]>
}
