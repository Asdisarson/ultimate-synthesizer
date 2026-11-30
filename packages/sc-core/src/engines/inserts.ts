import type { OscMessage } from '../osc/types.js'
import { wallClockMs } from '../perform/scheduler.js'
import { INSERT_SLOTS } from '../server/layout.js'
import { ADD_BEFORE, ADD_TO_TAIL } from '../server/sc-server.js'
import { retireNodes } from './effect-nodes.js'
import {
  applyInsertPatch,
  type DeltaTarget,
  INSERT_OWNERS,
  type Insert,
  type InsertOwner,
  type InsertPatch,
  insertDefName,
} from './mix/inserts.js'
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

/**
 * Where a chain's last node sits: right before a node that reads its bus (an
 * engine's strip), or at the tail of a group of its own kind (the returns'
 * inserts, before the returns; the master's, before the master) (#190).
 */
export type ChainAnchor = { readonly before: number } | { readonly tailOf: number }

export interface InsertChainsOptions {
  /** The port while the rack's generation is live and ready; null otherwise. */
  readonly port: () => InsertPort | null
  /** `engine`'s private bus on that scsynth (the rack's, from its generation). */
  readonly bus: (engine: InsertOwner) => number
  /** Where `engine`'s chain ends on the tree: its last node goes there, the others before the next (#190). */
  readonly anchor: (engine: InsertOwner) => ChainAnchor
  /** Wall-clock ms for timetags (default `wallClockMs`). */
  readonly now?: () => number
  /** An insert node was (re)built: the modulation maps the assignments that target it (#92). */
  readonly onSpawn?: (engine: InsertOwner, slot: number, node: number) => void
  /** A slot's insert changed type: the assignments onto params the new type lacks go, tree or no tree (#94). */
  readonly onRetype?: (engine: InsertOwner, slot: number) => void
  /** The params of `engine`'s `slot` an assignment holds: a knob on one goes to `onBase`, never the node. */
  readonly mapped?: (engine: InsertOwner, slot: number) => ReadonlySet<string>
  readonly onBase?: (engine: InsertOwner, slot: number, param: string, value: number) => void
  /** A slot was emptied, or an insert moved (the ones between shifting): the modulation follows (#92). */
  readonly onClear?: (engine: InsertOwner, slot: number) => void
  readonly onMove?: (engine: InsertOwner, from: number, to: number) => void
  /** Delta listen ended by something else (a clear, a bypass, a move, a new tree): the rack reports it (#174). */
  readonly onDeltaEnd?: () => void
}

/**
 * Each channel strip's inserts (#90): four slots per engine, any insert in any
 * slot. Keeps the slots' state, and while SC runs, one node per filled slot in
 * STRIPS_GROUP, in slot order, just before the engine's strip node. An insert
 * fades in when added and out when removed or replaced (its `bypass`
 * crossfade), a reorder moves the live nodes in one bundle, and a bypass or a
 * knob is a `/n_set` — no node is rebuilt for any of them. Delta listen
 * (#174) is on for one live insert at a time, never stored: it ends when that
 * insert is cleared, replaced, moved or bypassed, and with its tree.
 */
export class InsertChains {
  readonly #slots = perOwner<Insert | null>(null)
  readonly #nodes = perOwner<number | null>(null)
  /** `all()`'s last answer, until an edit. */
  #view: Readonly<Record<InsertOwner, readonly (Insert | null)[]>> | null = null
  readonly #port: () => InsertPort | null
  readonly #bus: (engine: InsertOwner) => number
  readonly #anchor: (engine: InsertOwner) => ChainAnchor
  readonly #now: () => number
  readonly #hooks: Pick<
    InsertChainsOptions,
    'onSpawn' | 'onRetype' | 'mapped' | 'onBase' | 'onClear' | 'onMove' | 'onDeltaEnd'
  >
  /** The insert delta listen plays (#174), on a live node; null: none. */
  #delta: DeltaTarget | null = null
  /** A CmdPeriod freed our nodes and the tree is being rebuilt: nothing to send to until `spawnAll`. */
  #treeGone = false

  constructor(opts: InsertChainsOptions) {
    this.#port = opts.port
    this.#bus = opts.bus
    this.#anchor = opts.anchor
    this.#now = opts.now ?? wallClockMs
    this.#hooks = {
      onSpawn: opts.onSpawn,
      onRetype: opts.onRetype,
      mapped: opts.mapped,
      onBase: opts.onBase,
      onClear: opts.onClear,
      onMove: opts.onMove,
      onDeltaEnd: opts.onDeltaEnd,
    }
  }

  /** `engine`'s four slots, in order (null: empty). */
  slots(engine: InsertOwner): readonly (Insert | null)[] {
    return [...this.#slots[engine]]
  }

  /** Every engine's slots (the same object until the next edit). */
  all(): Readonly<Record<InsertOwner, readonly (Insert | null)[]>> {
    this.#view ??= Object.freeze(
      Object.fromEntries(INSERT_OWNERS.map((id) => [id, Object.freeze(this.slots(id))])),
    ) as Readonly<Record<InsertOwner, readonly (Insert | null)[]>>
    return this.#view
  }

  /** The live node of `engine`'s `slot`, if any (tests, diagnostics). */
  nodeOf(engine: InsertOwner, slot: number): number | null {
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
    for (const engine of INSERT_OWNERS) {
      for (let slot = INSERT_SLOTS - 1; slot >= 0; slot--) this.#spawn(engine, slot, false)
    }
  }

  /** Our nodes are gone: keep the slots, forget the nodes (and the delta, which was a node's). */
  forget(): void {
    for (const engine of INSERT_OWNERS) this.#nodes[engine].fill(null)
    if (this.#delta) {
      this.#delta = null
      this.#hooks.onDeltaEnd?.()
    }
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
    this.#endDelta()
    const port = this.#live()
    const nodes = INSERT_OWNERS.flatMap((engine) =>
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
  set(engine: InsertOwner, slot: number, patch: InsertPatch): Insert {
    assertSlot(slot)
    const current = this.#slots[engine][slot] ?? null
    const next = this.prepare(current, patch)
    const port = this.#live()
    this.#slots[engine][slot] = next
    this.#view = null
    const retyped = next.type !== current?.type
    if (retyped) this.#hooks.onRetype?.(engine, slot)
    // A replaced insert, or a bypass either way, ends its delta (a bypass's in its own /n_set, below).
    const listened = this.#listening(engine, slot) && (retyped || next.bypass !== current?.bypass)
    if (listened && retyped) this.#endDelta()
    else if (listened) this.#dropDelta()
    const node = this.#nodes[engine][slot] ?? null
    if (!port) return next
    if (node === null) {
      this.#spawn(engine, slot, true)
    } else if (retyped) {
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
      if (listened) changed.delta = 0
      if (Object.keys(changed).length > 0) port.nSet(node, changed)
    }
    return next
  }

  /** Empty `engine`'s `slot`: its insert fades out and is freed. */
  clear(engine: InsertOwner, slot: number): void {
    assertSlot(slot)
    if (this.#listening(engine, slot)) this.#endDelta()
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
  move(engine: InsertOwner, from: number, to: number): void {
    assertSlot(from)
    assertSlot(to)
    if (from === to) return
    // Every insert between the two changes place: a delta in this chain ends.
    if (this.#delta?.engine === engine) this.#endDelta()
    const slots = this.#slots[engine]
    const nodes = this.#nodes[engine]
    slots.splice(to, 0, ...slots.splice(from, 1))
    nodes.splice(to, 0, ...nodes.splice(from, 1))
    this.#view = null
    this.#hooks.onMove?.(engine, from, to)
    const port = this.#live()
    if (!port) return
    // Back to front: each live node right before the next one (the last at the chain's anchor).
    const moves: OscMessage[] = []
    const anchor = this.#anchor(engine)
    let target: number | null = 'before' in anchor ? anchor.before : null
    for (let slot = INSERT_SLOTS - 1; slot >= 0; slot--) {
      const node = nodes[slot]
      if (node === null || node === undefined) continue
      moves.push(
        target === null && 'tailOf' in anchor
          ? { address: '/g_tail', args: [anchor.tailOf, node] }
          : { address: '/n_before', args: [node, target as number] },
      )
      target = node
    }
    if (moves.length > 0) port.sendBundle(1n, moves)
  }

  /** The insert delta listen plays (#174), or null. */
  delta(): DeltaTarget | null {
    return this.#delta
  }

  /**
   * Whether `target` can be listened to once `slots` (its engine's slots
   * after a request's changes) hold: a filled slot, on a live tree. Throws
   * otherwise, changing nothing (#95: a request is checked whole first).
   */
  assertDelta(
    target: DeltaTarget,
    slots: readonly (Insert | null)[] = this.#slots[target.engine],
  ): void {
    assertSlot(target.slot)
    const port = this.#live()
    if (!port) throw new Error('delta listen needs SuperCollider running')
    const insert = slots[target.slot]
    if (!insert) {
      throw new Error(`no insert in ${target.engine}'s slot ${target.slot + 1} to listen to`)
    }
    // An insert this boot couldn't install has no node to listen to.
    assertInstalled(port, insert)
    // One the request leaves as it is (the same object, wherever a move puts
    // it) keeps the node it has: none, and setDelta would throw after the
    // request's other parts landed. A changed one is (re)spawned by its set.
    const current = this.#slots[target.engine].indexOf(insert)
    if (current !== -1 && (this.#nodes[target.engine][current] ?? null) === null) {
      throw new Error(`${target.engine}'s insert ${target.slot + 1} is silent on this scsynth`)
    }
  }

  /**
   * Play `target`'s wet minus its dry in place of its output (#174), past
   * its mix; the insert listened to before goes back to its sound. Null ends
   * it. A bypassed insert can be listened to: its delta is silence.
   */
  setDelta(target: DeltaTarget | null): void {
    if (target === null) {
      this.#endDelta(false)
      return
    }
    this.assertDelta(target)
    if (this.#listening(target.engine, target.slot)) return
    const node = this.#nodes[target.engine][target.slot] ?? null
    if (node === null) {
      throw new Error(`${target.engine}'s insert ${target.slot + 1} is silent on this scsynth`)
    }
    this.#endDelta(false)
    this.#live()?.nSet(node, { delta: 1 })
    this.#delta = { engine: target.engine, slot: target.slot }
  }

  /** scsynth went away under us: the delta was a node's, and there is nothing to send to. */
  dropDelta(): void {
    this.#dropDelta()
  }

  /** End delta listen if it is on `engine` (its preset's effects block replaced it, #174). */
  endDelta(engine: InsertOwner): void {
    if (this.#delta?.engine === engine) this.#endDelta()
  }

  #listening(engine: InsertOwner, slot: number): boolean {
    return this.#delta?.engine === engine && this.#delta.slot === slot
  }

  /**
   * Turn the listened node's delta off (before any fade: with delta on, a
   * fade by bypass would go to silence, then jump to the dry at the free),
   * and forget it. `reported`: ended by something else, so the rack says so.
   */
  #endDelta(reported = true): void {
    const delta = this.#delta
    if (!delta) return
    const node = this.#nodes[delta.engine][delta.slot] ?? null
    if (node !== null) this.#live()?.nSet(node, { delta: 0 })
    this.#dropDelta(reported)
  }

  /** Forget the delta without a send (the caller's own /n_set carries it, or the node is gone). */
  #dropDelta(reported = true): void {
    if (!this.#delta) return
    this.#delta = null
    if (reported) this.#hooks.onDeltaEnd?.()
  }

  /** The port, when there is a tree to send to. */
  #live(): InsertPort | null {
    return this.#treeGone ? null : this.#port()
  }

  /** Spawn `engine`'s `slot` (if filled) right before the next live slot, or the strip. */
  #spawn(engine: InsertOwner, slot: number, fadeIn: boolean): void {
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
    const anchor = this.#anchor(engine)
    // Right before the next live insert; the last one at the chain's anchor.
    const [action, target] =
      later !== null && later !== undefined
        ? [ADD_BEFORE, later]
        : 'before' in anchor
          ? [ADD_BEFORE, anchor.before]
          : [ADD_TO_TAIL, anchor.tailOf]
    let bus: number
    try {
      bus = this.#bus(engine)
    } catch (err) {
      // No bus for this chain on this scsynth (the master's on a mono output): the slot keeps its insert, silent.
      console.error(
        `[usyn] ${engine}'s insert ${slot} (${insert.type}) is silent on this scsynth: ${err instanceof Error ? err.message : String(err)}`,
      )
      return
    }
    const node = port.effectNodeIds.alloc()
    const bypass = fadeIn || insert.bypass ? 1 : 0
    port.sNew(insertDefName(insert.type), node, action, target, {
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
function perOwner<T>(empty: T): Record<InsertOwner, T[]> {
  return Object.fromEntries(
    INSERT_OWNERS.map((id) => [id, Array.from({ length: INSERT_SLOTS }, () => empty)]),
  ) as Record<InsertOwner, T[]>
}
