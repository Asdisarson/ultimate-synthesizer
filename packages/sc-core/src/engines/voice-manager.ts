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
 */
export type VoiceState = 'held' | 'sustained' | 'released' | 'stolen'

/** What the owner should send: `spawn` → `/s_new`, `release` → `/n_set nodeId gate <gate>`. */
export type VoiceIntent =
  | {
      readonly type: 'spawn'
      readonly engine: string
      readonly nodeId: number
      readonly note: number
      readonly velocity: number
    }
  | {
      readonly type: 'release'
      readonly engine: string
      readonly nodeId: number
      readonly gate: number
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

  /** Retriggering a sounding (source, note) releases the old voice first. */
  noteOn(source: string, note: number, velocity: number): VoiceIntent[] {
    const nodeId = this.#nodeIds.alloc()
    const intents: VoiceIntent[] = []
    const sounding = this.#owned.get(ownerKey(source, note))
    if (sounding) intents.push(this.#release(sounding))

    while (this.#liveCount() >= this.maxVoices) {
      const victim = this.#stealVictim()
      if (!victim) break
      this.#steal(victim, intents)
    }

    const voice: Voice = {
      nodeId,
      source,
      note,
      state: 'held',
      startedAt: ++this.#clock,
      releasedAt: 0,
    }
    this.#voices.set(nodeId, voice)
    this.#owned.set(ownerKey(source, note), voice)
    intents.push({ type: 'spawn', engine: this.engine, nodeId, note, velocity })
    return intents
  }

  /** With the pedal down the voice is only marked sustained; pedal-up releases it. */
  noteOff(source: string, note: number): VoiceIntent[] {
    const voice = this.#owned.get(ownerKey(source, note))
    if (voice?.state !== 'held') return []
    if (this.#pedals.size > 0) {
      voice.state = 'sustained'
      return []
    }
    return [this.#release(voice)]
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
    const released = this.#releaseWhere(
      (voice) => voice.source === source && (voice.state === 'held' || voice.state === 'sustained'),
    )
    return [...released, ...this.sustain(false, source)]
  }

  /** Release every held or sustained voice of every source now, pedal or not (all notes off). */
  releaseAll(): VoiceIntent[] {
    return this.#releaseWhere((voice) => voice.state === 'held' || voice.state === 'sustained')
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

  #release(voice: Voice): VoiceIntent {
    voice.state = 'released'
    voice.releasedAt = ++this.#clock
    this.#disown(voice)
    return { type: 'release', engine: this.engine, nodeId: voice.nodeId, gate: RELEASE_GATE }
  }

  #releaseWhere(match: (voice: Voice) => boolean): VoiceIntent[] {
    return [...this.#voices.values()].filter(match).map((voice) => this.#release(voice))
  }

  /** Force-release `victim`; a release already queued for it in `intents` becomes the steal. */
  #steal(victim: Voice, intents: VoiceIntent[]): void {
    victim.state = 'stolen'
    this.#disown(victim)
    const queued = intents.findIndex((intent) => intent.nodeId === victim.nodeId)
    if (queued !== -1) intents.splice(queued, 1)
    intents.push({ type: 'release', engine: this.engine, nodeId: victim.nodeId, gate: STEAL_GATE })
  }

  #stealVictim(): Voice | undefined {
    let victim: Voice | undefined
    for (const voice of this.#voices.values()) {
      if (voice.state === 'stolen') continue
      if (!victim || stealsBefore(voice, victim)) victim = voice
    }
    return victim
  }

  #liveCount(): number {
    let count = 0
    for (const voice of this.#voices.values()) if (voice.state !== 'stolen') count++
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

const STEAL_RANK: Record<VoiceState, number> = { released: 0, sustained: 1, held: 2, stolen: 3 }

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

  noteOn(engine: string, source: string, note: number, velocity: number): VoiceIntent[] {
    return this.#manager(engine).noteOn(source, note, velocity)
  }

  noteOff(source: string, note: number): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.noteOff(source, note))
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
