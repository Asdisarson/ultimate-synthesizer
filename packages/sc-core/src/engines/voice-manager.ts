import { createVoiceNodeIdAllocator } from '../server/allocators.js'

/**
 * `/n_set gate 0`: the envelope's own release — even one sent before the
 * synth's first block, which the SynthDefs' gate latch (synthdefs.ts) opens first.
 */
export const RELEASE_GATE = 0
/**
 * `/n_set gate -1.02`: EnvGen's forced release (gate < −1 releases over −gate−1 s)
 * — 20 ms, whatever the release knob; it also ends an envelope that never opened.
 */
export const STEAL_GATE = -1.02

/**
 * held → (pedal) sustained → released → removed on `/n_end`. A `stolen` voice
 * is being force-released: still on the server, no longer counted or owned.
 * A `pending` voice is a held one scheduled ahead (#54): its `/s_new` sits in
 * scsynth's queue until its timetag, and it turns `held` on its `/n_go`.
 */
export type VoiceState = 'pending' | 'held' | 'sustained' | 'released' | 'stolen'

/**
 * What the owner should send: `spawn` → `/s_new`, `release` → `/n_set nodeId
 * gate <gate>`. With `at` (wall-clock ms, perform/scheduler.ts) it goes out in
 * a bundle scsynth runs then; without, at once. Intents at the same `at` keep
 * their order (scsynth runs equal timetags in arrival order).
 */
export type VoiceIntent =
  | {
      readonly type: 'spawn'
      readonly engine: string
      readonly nodeId: number
      readonly note: number
      readonly velocity: number
      readonly at?: number
    }
  | {
      readonly type: 'release'
      readonly engine: string
      readonly nodeId: number
      readonly gate: number
      readonly at?: number
    }

export interface VoiceInfo {
  readonly nodeId: number
  readonly source: string
  readonly note: number
  readonly state: VoiceState
}

/** The pedal of a `sustain` that names no source: one pedal for every such caller, as before #29. */
export const DEFAULT_PEDAL_SOURCE = 'default'

export interface NodeIdSource {
  alloc(): number
}

export interface VoiceManagerOptions {
  readonly engine: string
  readonly maxVoices: number
  /** Must never reuse an id (see MonotonicAllocator); shared by every engine. */
  readonly nodeIds: NodeIdSource
}

interface Voice {
  readonly nodeId: number
  readonly source: string
  readonly note: number
  state: VoiceState
  /** Event-order stamps: "oldest" without a clock. */
  readonly startedAt: number
  releasedAt: number
  /**
   * The timetag (wall-clock ms) of a scheduled `/s_new` that has not started
   * yet (no `/n_go`); null once it has, and for every immediate spawn. Until
   * then the node does not exist on the server.
   */
  startAt: number | null
}

/**
 * One engine's voice bookkeeping — pure, no OSC. Every operation returns the
 * intents to send, in order. Voices are owned by (source, note), so a note-off
 * from the keyboard never releases the same note held on a MIDI controller.
 *
 * At the cap, a note-on steals one voice first: the oldest released, then the
 * oldest pedal-sustained, then the oldest held. A stolen voice gets the 20 ms
 * forced release and stops counting, so the server briefly holds cap + stolen
 * nodes. `/n_end` (`nodeEnded`) is the only way a voice leaves; ids the
 * manager never created (master, default groups) are ignored.
 *
 * Scheduled voices (#54): a note-on with a time spawns a `pending` voice whose
 * `/s_new` waits in scsynth's queue. Anything sent to it before it exists
 * fails ("Node not found") and leaves the note stuck, so every release or
 * steal of a voice that has not started is itself scheduled, at or after its
 * start (equal timetags run in order). A scheduled note-on counts the cap at
 * its start time — voices that start later don't count — and steals then, not
 * now; an immediate one counts only voices already started. A voice whose
 * `/s_new` CmdPeriod's `/clearSched` dropped never sends `/n_go` or `/n_end`:
 * `dropUnstarted` forgets those on every CmdPeriod.
 *
 * The sustain pedal is per source too (#29): each source (`midi`, `mcp`…)
 * puts its own pedal down and up, and a note-off sustains while ANY pedal is
 * down — so a MIDI pedal-up never lifts a pedal the MCP put down. Sustained
 * voices are released when the last pedal comes up. A `sustain` without a
 * source works the one default pedal (DEFAULT_PEDAL_SOURCE).
 */
export class VoiceManager {
  readonly engine: string
  readonly maxVoices: number
  #nodeIds: NodeIdSource
  /** Every voice still on the server, by node id, in start order. */
  #voices = new Map<number, Voice>()
  /** Held and sustained voices — what note-offs and retriggers address. */
  #owned = new Map<string, Voice>()
  /** The sources whose pedal is down. */
  #pedals = new Set<string>()
  #clock = 0

  constructor(opts: VoiceManagerOptions) {
    if (!Number.isInteger(opts.maxVoices) || opts.maxVoices < 1) {
      throw new Error(`invalid maxVoices ${opts.maxVoices} for engine '${opts.engine}'`)
    }
    this.engine = opts.engine
    this.maxVoices = opts.maxVoices
    this.#nodeIds = opts.nodeIds
  }

  /**
   * Retriggering a sounding (source, note) releases the old voice first. With
   * `at` (wall-clock ms) the voice is scheduled to start then: it is `pending`
   * until its `/n_go`, and the retrigger release and any steal go out at `at`
   * too. Ids are allocated now, monotonic whatever the start order.
   */
  noteOn(source: string, note: number, velocity: number, at?: number): VoiceIntent[] {
    const nodeId = this.#nodeIds.alloc()
    const intents: VoiceIntent[] = []
    const sounding = this.#owned.get(ownerKey(source, note))
    if (sounding) intents.push(this.#release(sounding, at))

    while (this.#liveCount(at) >= this.maxVoices) {
      const victim = this.#stealVictim(at)
      if (!victim) break
      this.#steal(victim, intents, at)
    }

    const voice: Voice = {
      nodeId,
      source,
      note,
      state: at === undefined ? 'held' : 'pending',
      startedAt: ++this.#clock,
      releasedAt: 0,
      startAt: at ?? null,
    }
    this.#voices.set(nodeId, voice)
    this.#owned.set(ownerKey(source, note), voice)
    intents.push(timed({ type: 'spawn', engine: this.engine, nodeId, note, velocity }, at))
    return intents
  }

  /**
   * With the pedal down the voice is only marked sustained; pedal-up releases
   * it. With `at` the release is scheduled then — and never before the voice's
   * own start.
   */
  noteOff(source: string, note: number, at?: number): VoiceIntent[] {
    const voice = this.#owned.get(ownerKey(source, note))
    if (voice?.state !== 'held' && voice?.state !== 'pending') return []
    if (this.#pedals.size > 0) {
      voice.state = 'sustained'
      return []
    }
    return [this.#release(voice, at)]
  }

  /** Whether any source's pedal is down. */
  get sustained(): boolean {
    return this.#pedals.size > 0
  }

  /** `source`'s pedal down or up; sustained voices are released once no pedal is down. */
  sustain(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): VoiceIntent[] {
    if (on) {
      this.#pedals.add(source)
      return []
    }
    if (!this.#pedals.delete(source) || this.#pedals.size > 0) return []
    return this.#releaseWhere((voice) => voice.state === 'sustained')
  }

  /** Every pedal up, releasing nothing (all notes off: so no dead source's pedal stays down). */
  liftPedals(): void {
    this.#pedals.clear()
  }

  /**
   * Release every held or sustained voice of one source now, pedal or not
   * (stuck-note safety), and lift that source's pedal: a source let go will
   * never send its pedal-up. If it was the last pedal down, every sustained
   * voice is released too, as on any last pedal-up.
   */
  releaseSource(source: string): VoiceIntent[] {
    const released = this.#releaseWhere((voice) => voice.source === source && isKeyed(voice))
    return [...released, ...this.sustain(false, source)]
  }

  /** Release every held or sustained voice of every source now, pedal or not (all notes off). */
  releaseAll(): VoiceIntent[] {
    return this.#releaseWhere(isKeyed)
  }

  /**
   * `/n_go` arrived: the voice exists on the server now, so what is sent to it
   * can go at once. Only a `pending` voice turns `held`; one released or
   * stolen before it started stays so. Returns false for ids this manager
   * never created.
   */
  nodeStarted(nodeId: number): boolean {
    const voice = this.#voices.get(nodeId)
    if (!voice) return false
    voice.startAt = null
    if (voice.state === 'pending') voice.state = 'held'
    return true
  }

  /**
   * CmdPeriod (Panic): its `/clearSched` dropped every queued `/s_new`, so a
   * voice that has not started will never send `/n_go` or `/n_end` — forget
   * those. Started voices stay: `/g_freeAll` frees them and their `/n_end`
   * removes them, and a note spawned just after the tree came back keeps its
   * owner. Returns whether anything was dropped.
   */
  dropUnstarted(): boolean {
    let dropped = false
    for (const voice of [...this.#voices.values()]) {
      if (voice.startAt === null) continue
      this.#voices.delete(voice.nodeId)
      this.#disown(voice)
      dropped = true
    }
    return dropped
  }

  /** `/n_end` arrived. Returns false for ids this manager never created. */
  nodeEnded(nodeId: number): boolean {
    const voice = this.#voices.get(nodeId)
    if (!voice) return false
    this.#voices.delete(nodeId)
    this.#disown(voice)
    return true
  }

  /** Forget every voice and lift every pedal — a new scsynth generation has none (and sends no `/n_end`). */
  reset(): void {
    this.#voices.clear()
    this.#owned.clear()
    this.#pedals.clear()
  }

  voices(): VoiceInfo[] {
    return [...this.#voices.values()].map(({ nodeId, source, note, state }) => ({
      nodeId,
      source,
      note,
      state,
    }))
  }

  #release(voice: Voice, at?: number): VoiceIntent {
    voice.state = 'released'
    voice.releasedAt = ++this.#clock
    this.#disown(voice)
    return timed(
      { type: 'release', engine: this.engine, nodeId: voice.nodeId, gate: RELEASE_GATE },
      notBefore(voice, at),
    )
  }

  #releaseWhere(match: (voice: Voice) => boolean): VoiceIntent[] {
    return [...this.#voices.values()].filter(match).map((voice) => this.#release(voice))
  }

  /**
   * Force-release `victim` at `at` (now without one) — never before its own
   * start; a release already queued for it in `intents` becomes the steal.
   */
  #steal(victim: Voice, intents: VoiceIntent[], at?: number): void {
    victim.state = 'stolen'
    this.#disown(victim)
    const queued = intents.findIndex((intent) => intent.nodeId === victim.nodeId)
    if (queued !== -1) intents.splice(queued, 1)
    intents.push(
      timed(
        { type: 'release', engine: this.engine, nodeId: victim.nodeId, gate: STEAL_GATE },
        notBefore(victim, at),
      ),
    )
  }

  #stealVictim(at?: number): Voice | undefined {
    let victim: Voice | undefined
    for (const voice of this.#voices.values()) {
      if (!countsAt(voice, at)) continue
      if (!victim || stealsBefore(voice, victim)) victim = voice
    }
    return victim
  }

  /** The voices on the server at `at` (now without one): what a new voice then counts against the cap. */
  #liveCount(at?: number): number {
    let count = 0
    for (const voice of this.#voices.values()) if (countsAt(voice, at)) count++
    return count
  }

  #disown(voice: Voice): void {
    const key = ownerKey(voice.source, voice.note)
    if (this.#owned.get(key) === voice) this.#owned.delete(key)
  }
}

function ownerKey(source: string, note: number): string {
  return `${note}|${source}`
}

/** Held, pending or pedal-sustained: a voice a key or pedal still owns. */
function isKeyed(voice: Voice): boolean {
  return voice.state === 'held' || voice.state === 'pending' || voice.state === 'sustained'
}

/**
 * Whether `voice` is live at `at` (now without one): not stolen, and started
 * — or, for a scheduled note-on, scheduled to start by `at`. Released voices
 * count until their `/n_end`, as before.
 */
function countsAt(voice: Voice, at: number | undefined): boolean {
  if (voice.state === 'stolen') return false
  if (voice.startAt === null) return true
  return at !== undefined && voice.startAt <= at
}

/**
 * When to send something to `voice`: at `at` (now without one) once it has
 * started; before that, at `at` but never earlier than its start.
 */
function notBefore(voice: Voice, at: number | undefined): number | undefined {
  if (voice.startAt === null) return at
  return Math.max(at ?? voice.startAt, voice.startAt)
}

/** `intent` at `at`; an immediate intent carries no `at` key at all. */
function timed<T extends VoiceIntent>(intent: T, at: number | undefined): T {
  return at === undefined ? intent : { ...intent, at }
}

const STEAL_RANK: Record<VoiceState, number> = {
  released: 0,
  sustained: 1,
  held: 2,
  pending: 2,
  stolen: 3,
}

/** Oldest-released first (by release order), then oldest sustained, then oldest held. */
function stealsBefore(a: Voice, b: Voice): boolean {
  const rankA = STEAL_RANK[a.state]
  const rankB = STEAL_RANK[b.state]
  if (rankA !== rankB) return rankA < rankB
  return a.state === 'released' ? a.releasedAt < b.releasedAt : a.startedAt < b.startedAt
}

export interface VoiceRouterOptions {
  /** Voice cap per engine id, e.g. `{ subtractive: 16, granular: 8 }`. */
  readonly maxVoices: Readonly<Record<string, number>>
  readonly nodeIds?: NodeIdSource
}

/**
 * The per-engine managers behind one instrument, on one node-id sequence.
 * Note-ons go to the engine the caller names; note-offs, the pedal and
 * `releaseSource` reach every engine, so notes held across an engine switch
 * still end in the engine that started them. `/n_end` after CmdPeriod carries
 * parent −1, so a node is attributed by its id alone.
 */
export class VoiceRouter {
  #managers = new Map<string, VoiceManager>()

  constructor(opts: VoiceRouterOptions) {
    const nodeIds = opts.nodeIds ?? createVoiceNodeIdAllocator()
    for (const [engine, maxVoices] of Object.entries(opts.maxVoices)) {
      this.#managers.set(engine, new VoiceManager({ engine, maxVoices, nodeIds }))
    }
  }

  /** With `at` (wall-clock ms) the voice is scheduled to start then (VoiceManager.noteOn). */
  noteOn(
    engine: string,
    source: string,
    note: number,
    velocity: number,
    at?: number,
  ): VoiceIntent[] {
    return this.#manager(engine).noteOn(source, note, velocity, at)
  }

  /** In `engine` alone when named (a scheduled note knows its engine), else in every engine. */
  noteOff(source: string, note: number, engine?: string, at?: number): VoiceIntent[] {
    if (engine !== undefined) return this.#manager(engine).noteOff(source, note, at)
    return this.#everyEngine((manager) => manager.noteOff(source, note, at))
  }

  sustain(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.sustain(on, source))
  }

  /** Whether any source's pedal is down (every engine sees the same pedals). */
  get sustained(): boolean {
    for (const manager of this.#managers.values()) if (manager.sustained) return true
    return false
  }

  liftPedals(): void {
    for (const manager of this.#managers.values()) manager.liftPedals()
  }

  releaseSource(source: string): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.releaseSource(source))
  }

  releaseAll(): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.releaseAll())
  }

  /** `/n_end` arrived: the engine that owned the node, or null if no voice had that id. */
  nodeEnded(nodeId: number): string | null {
    for (const manager of this.#managers.values()) {
      if (manager.nodeEnded(nodeId)) return manager.engine
    }
    return null
  }

  /** `/n_go` arrived: the engine that owns the node, or null if no voice had that id. */
  nodeStarted(nodeId: number): string | null {
    for (const manager of this.#managers.values()) {
      if (manager.nodeStarted(nodeId)) return manager.engine
    }
    return null
  }

  /** CmdPeriod: forget every voice whose scheduled `/s_new` never started, in every engine. */
  dropUnstarted(): boolean {
    let dropped = false
    for (const manager of this.#managers.values()) dropped = manager.dropUnstarted() || dropped
    return dropped
  }

  voices(engine: string): VoiceInfo[] {
    return this.#manager(engine).voices()
  }

  reset(): void {
    for (const manager of this.#managers.values()) manager.reset()
  }

  #manager(engine: string): VoiceManager {
    const manager = this.#managers.get(engine)
    if (!manager) throw new Error(`unknown engine '${engine}'`)
    return manager
  }

  #everyEngine(op: (manager: VoiceManager) => VoiceIntent[]): VoiceIntent[] {
    return [...this.#managers.values()].flatMap(op)
  }
}
