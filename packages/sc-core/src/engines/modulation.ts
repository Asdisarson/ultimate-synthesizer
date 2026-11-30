import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import type { BusAllocator } from '../server/allocators.js'
import { engineGroupId, MODULATION_GROUP, stripNodeId } from '../server/layout.js'
import { ADD_AFTER, ADD_TO_TAIL, nMapMessage, nSetMessage } from '../server/sc-server.js'
import type { EngineId } from './catalog.js'
import {
  ASSIGN_DEF_NAME,
  FOLLOWER_DEF_NAME,
  LFO_DEF_NAME,
  MACRO_DEF_NAME,
} from './defs/modulation.js'
import { type InsertOwner, type InsertType, insertParamSpecs, isPick } from './mix/inserts.js'
import {
  type Assignment,
  type AssignmentRequest,
  assignmentRequestSchema,
  DEFAULT_MODULATION,
  type FollowerPatch,
  type FollowerSettings,
  followerPatchSchema,
  LFO_COUNT,
  type LfoPatch,
  type LfoSettings,
  lfoHz,
  lfoPatchSchema,
  lfoShapeIndex,
  MACRO_COUNT,
  type ModSource,
  type ModTarget,
  type ModulationState,
  macroValueSchema,
  STRIP_MOD_RANGES,
  sourceKey,
  targetKey,
} from './mix/modulation.js'
import type { RackPort } from './rack.js'

/** The slice of the rack's port the modulation drives. */
export type ModPort = Pick<
  RackPort,
  'sNew' | 'nSet' | 'nFree' | 'sendBundle' | 'synthDefFailures' | 'effectNodeIds' | 'buses'
>

export interface ModulationOptions {
  /** The port while the rack's generation is live and ready; null otherwise. */
  readonly port: () => ModPort | null
  /** `engine`'s private audio bus on that scsynth (the follower listens to it). */
  readonly bus: (engine: EngineId) => number
  /** The live node of `engine`'s insert `slot`, and its type (null: empty). */
  readonly insertNode: (engine: InsertOwner, slot: number) => number | null
  readonly insertType: (engine: InsertOwner, slot: number) => InsertType | null
  /** An engine param's range, or null for one that can't be modulated (unknown, a choice, a toggle). */
  readonly paramRange: (engine: EngineId, param: string) => readonly [number, number] | null
  /** The knob's current value for `target`: the base a modulation moves around. */
  readonly baseOf: (target: ModTarget) => number
  /** The clock's tempo, for synced LFOs. */
  readonly bpm: () => number
}

/** A live assignment: its node and the control bus the target reads. */
interface LiveAssignment {
  readonly node: number
  readonly bus: number
}

/**
 * Modulation (#92): the sources — four LFOs, the follower, eight macro knobs
 * — and the assignments, as state and, while SC runs, control-rate nodes on
 * control buses. The sources and the assignments live in MODULATION_GROUP
 * (before the engines, so their buses are written before anything reads
 * them); the follower sits right after the strip it listens to. A target
 * reads its assignment's bus via `/n_map`: a strip or insert node is mapped
 * when the assignment lands and again whenever the node is rebuilt; a voice
 * is mapped in the bundle that spawns it (`voiceMaps`). A knob on a mapped
 * target moves the assignment's `base` (`baseChanged`), never the mapped
 * control: a `/n_set` would unmap it.
 */
export class Modulation {
  #state: ModulationState = DEFAULT_MODULATION
  #nextId = 1
  /** Source nodes and buses by `sourceKey`; assignments by id. */
  readonly #sources = new Map<string, { node: number | null; bus: number }>()
  readonly #assigned = new Map<string, LiveAssignment>()
  /** The assignment on each target (`targetKey` → id). */
  readonly #byTarget = new Map<string, string>()
  /** This tree's control buses: a view of the scsynth's set, reset with the tree. */
  #buses: BusAllocator | null = null
  #treeGone = false
  /** Synced LFOs waiting for the next beat to restart at phase 0. */
  readonly #resetPending = new Set<number>()
  #resetCount = 0
  readonly #opts: ModulationOptions

  constructor(opts: ModulationOptions) {
    this.#opts = opts
  }

  /** The clock's tempo, or 120 if it has none to give. */
  #bpm(): number {
    const bpm = this.#opts.bpm()
    return Number.isFinite(bpm) && bpm > 0 ? bpm : 120
  }

  state(): ModulationState {
    return this.#state
  }

  // ---- lifecycle (a tree's worth of nodes)

  /** A tree with none of our nodes on it: buses, sources, assignments, then the target maps. */
  spawnAll(): void {
    this.forget()
    this.#treeGone = false
    const port = this.#live()
    if (!port) return
    this.#buses = port.buses.control.view()
    for (let i = 0; i < LFO_COUNT; i++) this.#spawnLfo(i)
    this.#spawnFollower()
    for (let i = 0; i < MACRO_COUNT; i++) this.#spawnMacro(i)
    for (const assignment of this.#state.assignments) {
      try {
        this.#spawnAssignment(assignment)
        this.#mapTarget(assignment)
      } catch (err) {
        console.error(
          `[usyn] assignment ${assignment.id} (${targetKey(assignment.target)}) is silent on this tree: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  /** Our nodes are gone: forget them and the buses they wrote. */
  forget(): void {
    this.#sources.clear()
    this.#assigned.clear()
    this.#buses?.reset()
    this.#buses = null
    this.#resetPending.clear()
  }

  /** A CmdPeriod freed every node: until the rebuilt tree arrives, a change only updates the state. */
  treeGone(): void {
    this.forget()
    this.#treeGone = true
  }

  /**
   * Leaving a tree that keeps running: free every node of ours at once
   * (control rate: nothing to fade). Their buses are not given back: a voice
   * still in its release tail there stays mapped to its bus, and must never
   * find the next rack's assignment on it. They return with the scsynth.
   */
  freeAll(): void {
    const port = this.#live()
    const nodes = [
      ...[...this.#sources.values()].map((s) => s.node),
      ...[...this.#assigned.values()].map((a) => a.node),
    ].filter((n): n is number => n !== null)
    if (port && nodes.length > 0) {
      try {
        port.sendBundle(
          1n,
          nodes.map((node): OscMessage => ({ address: '/n_free', args: [node] })),
        )
      } catch (err) {
        console.error(
          `[usyn] could not free ${nodes.length} modulation node(s) in one bundle, freeing them one by one: ${err instanceof Error ? err.message : String(err)}`,
        )
        for (const node of nodes) port.nFree(node)
      }
    }
    this.#buses = null // kept taken in the session's set (see above)
    this.forget()
  }

  // ---- what the rack asks, sending

  /** The live assignments (a node on this tree) whose target `keep` picks. */
  #liveTargets(keep: (target: ModTarget) => boolean): { target: ModTarget; bus: number }[] {
    const out: { target: ModTarget; bus: number }[] = []
    for (const assignment of this.#state.assignments) {
      const live = this.#assigned.get(assignment.id)
      if (live && keep(assignment.target)) out.push({ target: assignment.target, bus: live.bus })
    }
    return out
  }

  /** The `/n_map`s a new voice of `engine` needs, in its `/s_new` bundle. */
  voiceMaps(engine: EngineId): readonly { param: string; bus: number }[] {
    return this.#liveTargets((t) => t.kind === 'param' && t.engine === engine).map(
      ({ target, bus }) => ({ param: (target as { param: string }).param, bus }),
    )
  }

  /**
   * The engine params a live assignment holds: the group retune must leave
   * them alone (a `/n_set` would unmap them). An assignment without a node
   * on this tree holds nothing: its knob works as ever.
   */
  mappedParams(engine: EngineId): ReadonlySet<string> {
    return new Set(
      this.#liveTargets((t) => t.kind === 'param' && t.engine === engine).map(
        ({ target }) => (target as { param: string }).param,
      ),
    )
  }

  /** The strip controls a live assignment holds: the strip send must leave them alone. */
  mappedStripControls(engine: EngineId): ReadonlySet<string> {
    return new Set(
      this.#liveTargets((t) => t.kind === 'strip' && t.engine === engine).map(
        ({ target }) => (target as { control: string }).control,
      ),
    )
  }

  /** The insert params a live assignment holds: the insert's knob send must leave them alone. */
  mappedInsertParams(engine: InsertOwner, slot: number): ReadonlySet<string> {
    return new Set(
      this.#liveTargets((t) => t.kind === 'insert' && t.engine === engine && t.slot === slot).map(
        ({ target }) => (target as { param: string }).param,
      ),
    )
  }

  /** Whether a live assignment holds `target`. */
  isMapped(target: ModTarget): boolean {
    const id = this.#byTarget.get(targetKey(target))
    return id !== undefined && this.#assigned.has(id)
  }

  /** The knob of a mapped target moved: the modulation now swings around `value`. */
  baseChanged(target: ModTarget, value: number): void {
    const id = this.#byTarget.get(targetKey(target))
    const live = id === undefined ? undefined : this.#assigned.get(id)
    const port = this.#live()
    if (live && port) port.nSet(live.node, { base: value })
  }

  /**
   * An insert node was (re)built: map the assignments that target it, their
   * bases refreshed from the new insert's knobs; one whose param the new
   * insert doesn't have is dropped.
   */
  insertSpawned(engine: InsertOwner, slot: number, node: number): void {
    const port = this.#live()
    if (!port) return
    this.insertRetyped(engine, slot)
    const maps: OscMessage[] = []
    for (const assignment of this.#state.assignments) {
      const { target } = assignment
      if (target.kind !== 'insert' || target.engine !== engine || target.slot !== slot) continue
      const live = this.#assigned.get(assignment.id)
      if (!live) continue
      const [lo, hi] = this.#rangeOf(target)
      port.nSet(live.node, { base: this.#opts.baseOf(target), lo, hi })
      maps.push(nMapMessage(node, target.param, live.bus))
    }
    if (maps.length > 0) port.sendBundle(1n, maps)
  }

  /**
   * An insert slot holds a new type (or none): the assignments onto params it
   * doesn't have go, with or without a tree (#94: the stored block never
   * keeps one, so the holders must not either).
   */
  insertRetyped(engine: InsertOwner, slot: number): void {
    const type = this.#opts.insertType(engine, slot)
    for (const assignment of [...this.#state.assignments]) {
      const { target } = assignment
      if (target.kind !== 'insert' || target.engine !== engine || target.slot !== slot) continue
      if (type === null || !insertParamSpecs(type).some((spec) => spec.id === target.param)) {
        this.unassign(assignment.id)
      }
    }
  }

  /** An insert slot was emptied: the assignments that targeted it go. */
  insertCleared(engine: InsertOwner, slot: number): void {
    for (const assignment of [...this.#state.assignments]) {
      const { target } = assignment
      if (target.kind === 'insert' && target.engine === engine && target.slot === slot) {
        this.unassign(assignment.id)
      }
    }
  }

  /** An insert moved from slot `from` to `to` (the ones between shifting): its assignments follow. */
  insertsMoved(engine: InsertOwner, from: number, to: number): void {
    if (from === to) return
    const moved = (slot: number): number => {
      if (slot === from) return to
      if (from < to && slot > from && slot <= to) return slot - 1
      if (from > to && slot >= to && slot < from) return slot + 1
      return slot
    }
    this.#state = {
      ...this.#state,
      assignments: this.#state.assignments.map((assignment) => {
        const { target } = assignment
        if (target.kind !== 'insert' || target.engine !== engine) return assignment
        return { ...assignment, target: { ...target, slot: moved(target.slot) } }
      }),
    }
    this.#byTarget.clear()
    for (const assignment of this.#state.assignments) {
      this.#byTarget.set(targetKey(assignment.target), assignment.id)
    }
  }

  /** The clock's tempo moved: synced LFOs follow it. */
  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm) || bpm <= 0) return
    const port = this.#live()
    if (!port) return
    this.#state.lfos.forEach((lfo, i) => {
      if (lfo.sync === null) return
      const node = this.#sources.get(sourceKey({ kind: 'lfo', index: i }))?.node
      if (node !== null && node !== undefined) port.nSet(node, { rateHz: lfoHz(lfo, bpm) })
    })
  }

  /**
   * The clock's grid moved (a tempo change, a source change, a re-anchor on
   * the first note after silence): every synced LFO restarts at phase 0 on
   * the next beat, so it stays on the grid.
   */
  realign(): void {
    this.#state.lfos.forEach((lfo, i) => {
      if (lfo.sync !== null) this.#resetPending.add(i)
    })
  }

  /**
   * A beat boundary at `atMs` (wall-clock): synced LFOs that were (re)started
   * restart at phase 0 there — a bundle timetagged on the beat itself, so the
   * restart lands on it however the timer that announced it jittered.
   */
  beat(atMs: number): void {
    const port = this.#live()
    if (!port || this.#resetPending.size === 0) return
    this.#resetCount += 1
    const resets: OscMessage[] = []
    for (const index of this.#resetPending) {
      if (this.#state.lfos[index]?.sync === null) continue // set free since: its phase is its own
      const node = this.#sources.get(sourceKey({ kind: 'lfo', index }))?.node
      if (node !== null && node !== undefined) {
        resets.push(nSetMessage(node, { reset: this.#resetCount }))
      }
    }
    this.#resetPending.clear()
    if (resets.length > 0) port.sendBundle(ntpTimetag(atMs), resets)
  }

  // ---- changes

  /** Change LFO `index` (0–3). A bad patch throws and changes nothing. */
  setLfo(index: number, patch: LfoPatch): LfoSettings {
    assertIndex(index, LFO_COUNT, 'LFO')
    const change = lfoPatchSchema.parse(patch)
    const before = this.#state.lfos[index] as LfoSettings
    const next: LfoSettings = { ...before, ...change }
    this.#state = { ...this.#state, lfos: this.#state.lfos.map((l, i) => (i === index ? next : l)) }
    const port = this.#live()
    const node = this.#sources.get(sourceKey({ kind: 'lfo', index }))?.node
    if (port && node !== null && node !== undefined) {
      port.nSet(node, { shape: lfoShapeIndex(next.shape), rateHz: lfoHz(next, this.#bpm()) })
      if (next.sync !== null && next.sync !== before.sync) this.#resetPending.add(index)
    }
    return next
  }

  /** Change the follower: its engine (a new node after that strip), attack, release. */
  setFollower(patch: FollowerPatch): FollowerSettings {
    const change = followerPatchSchema.parse(patch)
    const before = this.#state.follower
    const next: FollowerSettings = { ...before, ...change }
    this.#state = { ...this.#state, follower: next }
    const port = this.#live()
    const source = this.#sources.get('follower')
    if (port && source) {
      if (next.engine !== before.engine) {
        if (source.node !== null) port.nFree(source.node)
        this.#spawnFollower()
      } else if (source.node !== null) {
        port.nSet(source.node, { attackMs: next.attackMs, releaseMs: next.releaseMs })
      }
    }
    return next
  }

  /** Move macro knob `index` (0–7) to `value` (0..1). */
  setMacro(index: number, value: number): number {
    assertIndex(index, MACRO_COUNT, 'macro')
    const next = macroValueSchema.parse(value)
    this.#state = {
      ...this.#state,
      macros: this.#state.macros.map((m, i) => (i === index ? next : m)),
    }
    const port = this.#live()
    const node = this.#sources.get(sourceKey({ kind: 'macro', index }))?.node
    if (port && node !== null && node !== undefined) port.nSet(node, { value: next })
    return next
  }

  /**
   * Assign a source to a target with a depth: the target's knob keeps its
   * place and the modulation swings around it. One assignment per target —
   * a new one on the same target replaces it. Throws, changing nothing, on
   * a bad request or a target that can't be modulated.
   */
  assign(request: AssignmentRequest): Assignment {
    const { source, target, depth } = assignmentRequestSchema.parse(request)
    this.#rangeOf(target) // throws for a target that can't be modulated
    const assignment: Assignment = { id: `a${this.#nextId}`, source, target, depth }
    const previous = this.#byTarget.get(targetKey(target))
    const previousLive = previous === undefined ? undefined : this.#assigned.get(previous)
    // The node first (a bus may be short): nothing changes if it can't be had.
    // A replacement writes the bus the target already reads, so sounding
    // voices (which only map as they spawn) follow the new assignment.
    if (this.#live()) this.#spawnAssignment(assignment, previousLive?.bus)
    this.#nextId += 1
    if (previous !== undefined) this.#drop(previous, { unmap: false })
    this.#state = { ...this.#state, assignments: [...this.#state.assignments, assignment] }
    this.#byTarget.set(targetKey(target), assignment.id)
    this.#mapTarget(assignment)
    return assignment
  }

  /** Remove assignment `id`: its target goes back to its knob. An unknown id throws. */
  unassign(id: string): void {
    if (!this.#state.assignments.some((a) => a.id === id)) throw new Error(`no assignment '${id}'`)
    this.#drop(id, { unmap: true })
  }

  /**
   * Forget assignment `id` and free its node. Its bus is not given back
   * while this tree lives: a voice scheduled a moment ago may still land
   * mapped to it, and must never find another assignment there.
   */
  #drop(id: string, opts: { readonly unmap: boolean }): void {
    const assignment = this.#state.assignments.find((a) => a.id === id)
    if (!assignment) return
    this.#state = {
      ...this.#state,
      assignments: this.#state.assignments.filter((a) => a.id !== id),
    }
    this.#byTarget.delete(targetKey(assignment.target))
    const live = this.#assigned.get(id)
    this.#assigned.delete(id)
    const port = this.#live()
    if (!port || !live) return
    if (opts.unmap) this.#unmapTarget(assignment.target)
    port.nFree(live.node)
  }

  // ---- nodes

  #live(): ModPort | null {
    return this.#treeGone ? null : this.#opts.port()
  }

  #allocBus(): number {
    if (!this.#buses) throw new Error('no control buses: no tree')
    return this.#buses.alloc()
  }

  /** A node of `def` on this tree, or null (logged) when its def didn't install. */
  #spawnNode(
    def: string,
    controls: Record<string, number>,
    addAction: number,
    target: number,
  ): number | null {
    const port = this.#live()
    if (!port) return null
    const failure = port.synthDefFailures.find((f) => f.def === def)
    if (failure) {
      console.error(`[usyn] ${def} is silent on this scsynth: ${failure.error}`)
      return null
    }
    const node = port.effectNodeIds.alloc()
    port.sNew(def, node, addAction, target, controls)
    return node
  }

  #spawnSource(
    key: string,
    def: string,
    controls: Record<string, number>,
    addAction: number,
    target: number,
  ): void {
    if (!this.#live()) return
    const had = this.#sources.get(key)?.bus
    const bus = had ?? this.#allocBus()
    const node = this.#spawnNode(def, { ...controls, bus }, addAction, target)
    if (node === null) {
      this.#sources.delete(key)
      if (had === undefined) this.#buses?.free(bus)
    } else this.#sources.set(key, { node, bus })
  }

  #spawnLfo(index: number): void {
    const lfo = this.#state.lfos[index] as LfoSettings
    this.#spawnSource(
      sourceKey({ kind: 'lfo', index }),
      LFO_DEF_NAME,
      { shape: lfoShapeIndex(lfo.shape), rateHz: lfoHz(lfo, this.#bpm()) },
      ADD_TO_TAIL,
      MODULATION_GROUP,
    )
    if (lfo.sync !== null) this.#resetPending.add(index)
  }

  #spawnFollower(): void {
    const { engine, attackMs, releaseMs } = this.#state.follower
    this.#spawnSource(
      'follower',
      FOLLOWER_DEF_NAME,
      { in: this.#opts.bus(engine), attackMs, releaseMs },
      ADD_AFTER,
      stripNodeId(engine),
    )
  }

  #spawnMacro(index: number): void {
    this.#spawnSource(
      sourceKey({ kind: 'macro', index }),
      MACRO_DEF_NAME,
      { value: this.#state.macros[index] as number },
      ADD_TO_TAIL,
      MODULATION_GROUP,
    )
  }

  /** The assignment's node on `bus` (default: a new one); throws (nothing spawned) when its source has no node or a bus is short. */
  #spawnAssignment(assignment: Assignment, bus?: number): void {
    if (!this.#live()) return
    const source = this.#sources.get(sourceKey(assignment.source))
    if (!source) throw new Error(`source ${sourceKey(assignment.source)} has no node on this tree`)
    const [lo, hi] = this.#rangeOf(assignment.target)
    bus ??= this.#allocBus()
    const node = this.#spawnNode(
      ASSIGN_DEF_NAME,
      {
        bus,
        src: source.bus,
        base: this.#opts.baseOf(assignment.target),
        depth: assignment.depth,
        lo,
        hi,
      },
      ADD_TO_TAIL,
      MODULATION_GROUP,
    )
    if (node === null) {
      this.#buses?.free(bus)
      throw new Error(`${ASSIGN_DEF_NAME} did not install on this scsynth`)
    }
    this.#assigned.set(assignment.id, { node, bus })
  }

  /** `/n_map` the target's node (a strip or an insert) to the assignment's bus; voices map on spawn. */
  #mapTarget(assignment: Assignment): void {
    const port = this.#live()
    const live = this.#assigned.get(assignment.id)
    if (!port || !live) return
    const { target } = assignment
    if (target.kind === 'strip') {
      port.sendBundle(1n, [nMapMessage(stripNodeId(target.engine), target.control, live.bus)])
    } else if (target.kind === 'insert') {
      const node = this.#opts.insertNode(target.engine, target.slot)
      if (node !== null) port.sendBundle(1n, [nMapMessage(node, target.param, live.bus)])
    }
  }

  /**
   * Unmap the target and put its knob's value back. A strip or insert node
   * is unmapped by name; an engine param's voices are unmapped by the one
   * thing that does it, a `/n_set` on their group — right, now that nothing
   * holds the param — which also sets the knob's value on every voice.
   */
  #unmapTarget(target: ModTarget): void {
    const port = this.#live()
    if (!port) return
    if (target.kind === 'param') {
      port.nSet(engineGroupId(target.engine), { [target.param]: this.#opts.baseOf(target) })
      return
    }
    const node =
      target.kind === 'strip'
        ? stripNodeId(target.engine)
        : this.#opts.insertNode(target.engine, target.slot)
    if (node === null) return
    const control = target.kind === 'strip' ? target.control : target.param
    port.sendBundle(1n, [nMapMessage(node, control, -1)])
    // An insert that no longer has the param (its slot changed type, the old
    // node still fading out) keeps what it had: there is no knob to read.
    if (target.kind === 'insert' && !this.#insertHas(target)) return
    port.nSet(node, { [control]: this.#opts.baseOf(target) })
  }

  /** Whether the insert in the target's slot has the target's param. */
  #insertHas(target: Extract<ModTarget, { kind: 'insert' }>): boolean {
    const type = this.#opts.insertType(target.engine, target.slot)
    return type !== null && insertParamSpecs(type).some((spec) => spec.id === target.param)
  }

  /**
   * Throws, as `assign` would, for a request this tree can't take — a target
   * that can't be modulated, a source with no node here, the assign def not
   * installed on this scsynth — changing nothing (#95: a whole request is
   * checked before any of it lands). A control bus running out is the one
   * refusal only `assign` itself finds.
   */
  assertAssignable(request: AssignmentRequest): void {
    const { source, target } = assignmentRequestSchema.parse(request)
    this.#rangeOf(target)
    const port = this.#live()
    if (!port) return
    if (!this.#sources.has(sourceKey(source))) {
      throw new Error(`source ${sourceKey(source)} has no node on this tree`)
    }
    const failure = port.synthDefFailures.find((f) => f.def === ASSIGN_DEF_NAME)
    if (failure) throw new Error(`${ASSIGN_DEF_NAME} did not install on this scsynth`)
  }

  /** The target's `lo`..`hi`; throws for one that can't be modulated. */
  #rangeOf(target: ModTarget): readonly [number, number] {
    switch (target.kind) {
      case 'param': {
        const range = this.#opts.paramRange(target.engine, target.param)
        if (!range) throw new Error(`'${target.param}' of '${target.engine}' can't be modulated`)
        return range
      }
      case 'insert': {
        const type = this.#opts.insertType(target.engine, target.slot)
        const spec =
          type === null ? undefined : insertParamSpecs(type).find((s) => s.id === target.param)
        if (!spec)
          throw new Error(
            `no insert param '${target.param}' in slot ${target.slot} of '${target.engine}'`,
          )
        // A pick (the waveshaper's curve) is an index: a modulation would sweep through the curves.
        if (isPick(spec)) {
          throw new Error(
            `insert param '${target.param}' in slot ${target.slot} of '${target.engine}' is a pick: it can't be modulated`,
          )
        }
        return [spec.min, spec.max]
      }
      case 'strip':
        return STRIP_MOD_RANGES[target.control]
    }
  }
}

function assertIndex(index: number, count: number, what: string): void {
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new RangeError(`${what} ${index} outside 0..${count - 1}`)
  }
}

export type { ModSource, ModTarget }
