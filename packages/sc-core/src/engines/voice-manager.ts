import { createVoiceNodeIdAllocator } from '../server/allocators.js'
import type { VoiceMode } from './perform/voice-mode.js'
import { isTrackSource } from './track-source.js'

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
 * held → sustained → released → removed on `/n_end`. A voice is `sustained` past its
 * key-up while any sustain pedal is down or a sostenuto that caught it is down (#169),
 * and released when the last of those lifts. A `stolen` voice
 * is being force-released: still on the server, no longer counted or owned.
 * A `pending` voice is a held one scheduled ahead (#54): its `/s_new` sits in
 * scsynth's queue until its timetag, and it turns `held` on its `/n_go`.
 */
export type VoiceState = 'pending' | 'held' | 'sustained' | 'released' | 'stolen'

/**
 * What the owner should send: `spawn` → `/s_new`, `release` → `/n_set nodeId
 * gate <gate>`, `retune` → `/n_set nodeId freq <note's Hz>` (legato, #49). A
 * spawn with `glideFrom` starts at that note's pitch and glides to its own.
 * With `at` (wall-clock ms, perform/scheduler.ts) it goes out in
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
      /** The engine's last played note, when glide is on and it differs (49.4). */
      readonly glideFrom?: number
      readonly at?: number
    }
  | {
      readonly type: 'retune'
      readonly engine: string
      readonly nodeId: number
      readonly note: number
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

/**
 * A gated voice (`VoiceManager.gated`): `startAt` is its scheduled start until
 * its `/n_go`, else null; `retune` a legato retune still scheduled (`from` sounds
 * until `at`); `releaseAt` a release still scheduled.
 */
export interface GatedVoice {
  readonly nodeId: number
  readonly note: number
  readonly startAt: number | null
  readonly retune: { readonly at: number; readonly from: number } | null
  readonly releaseAt: number | null
}

/** The pedal of a `sustain` that names no source: one pedal for every such caller, as before #29. */
export const DEFAULT_PEDAL_SOURCE = 'default'

/**
 * Whether `pedal`'s sostenuto or soft pedal (#169) reaches a note of `source`:
 * its own notes, and `midi`'s every input's (`midi:1`…: the inputs share one
 * pedal, web-midi.ts). The default pedal names no source, so it reaches all.
 */
export function pedalCovers(pedal: string, source: string): boolean {
  return pedal === DEFAULT_PEDAL_SOURCE || source === pedal || source.startsWith(`${pedal}:`)
}

export interface NodeIdSource {
  alloc(): number
}

export interface VoiceManagerOptions {
  readonly engine: string
  readonly maxVoices: number
  /** Must never reuse an id (see MonotonicAllocator); shared by every engine. */
  readonly nodeIds: NodeIdSource
  /**
   * The engine's voices are one-shots (#194): they can't be retuned to another
   * key (the hit already happened), so legato plays as mono, and a key let go
   * never replays the key under it.
   */
  readonly oneShot?: boolean
}

interface Voice {
  readonly nodeId: number
  /**
   * The key that owns the voice — (source, pressed note, chord index): a
   * legato retune moves it to the new key. `key` is the note pressed, before
   * the pipeline transposed, snapped and expanded it; `note` is what sounds.
   */
  source: string
  key: number
  readonly chordIndex: number
  note: number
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
  /** The last timed legato retune (#170): `from` sounds until `at`. Null after an immediate one. */
  retune: { at: number; from: number } | null
  /** When a timed release lands (#170): its gate is open until then. Null for an immediate one. */
  releaseAt: number | null
  /** The sostenuto pedals still down that caught it with its key down (#169): it rings past its key-up while any is. */
  readonly captured: Set<string>
}

/** A key physically held down, for mono and legato's return stack. */
interface HeldKey {
  readonly source: string
  /** The note pressed: what its note-off names. */
  readonly key: number
  /** The note it sounds. */
  readonly note: number
  readonly velocity: number
}

/**
 * One engine's voice bookkeeping — pure, no OSC. Every operation returns the
 * intents to send, in order. Voices are owned by (source, pressed note, chord
 * index) (48.7), so a note-off from the keyboard never releases the same note
 * held on a MIDI controller, and one key-up releases every voice of the chord
 * its key expanded into — whatever the note pipeline has changed since: the
 * pressed note is the owner, never the note that sounds. A chord spawns lowest
 * note first, so under pressure its top notes are the ones that steal; one
 * wider than the cap plays its lowest `maxVoices` notes and never steals its own.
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
 * source works the one default pedal (DEFAULT_PEDAL_SOURCE). No pedal holds a
 * track's step (#126): a track's note-off releases at its gate, as written,
 * whatever pedal is down, and pedal-up leaves a step still sounding alone.
 *
 * The sostenuto pedal (#169, CC66) is per source as well, but holds only the
 * voices of its source (`pedalCovers`) sounding as it goes down (key down, or
 * kept by the sustain pedal): each rings past its key-up until it comes up. A key
 * pressed after it releases as usual, and so does a captured key pressed
 * again (a fresh voice). It composes with the sustain pedal: a voice keeps
 * ringing while either holds it, and shows `sustained` either way.
 *
 * Voice modes (#49): `poly` is all of the above. `mono` and `legato` play one
 * voice per engine from a stack of the keys physically held, across every
 * source, in press order: the last key pressed sounds, and releasing it
 * returns to the last key still held (49.1). Mono restarts the voice on every
 * pitch change (forced release + `/s_new`); legato retunes the sounding voice
 * — held or kept by the pedal — and spawns only from silence (49.2). The cap
 * and stealing do not apply. The pedal keeps the voice after its key is
 * released, but a pedalled key never returns (49.5). `/n_end` of the voice
 * clears what sounds, not the held keys (49.8). A mode change releases every
 * keyed voice of the engine and forgets the held keys. With glide on, every
 * spawn glides from the engine's last played note (49.4).
 */
export class VoiceManager {
  readonly engine: string
  readonly maxVoices: number
  #nodeIds: NodeIdSource
  /** Every voice still on the server, by node id, in start order. */
  #voices = new Map<number, Voice>()
  /** Held and sustained voices by key (source, pressed note), in chord-index order — what note-offs and retriggers address. */
  #owned = new Map<string, Voice[]>()
  /** The sources whose pedal is down. */
  #pedals = new Set<string>()
  /** The sources whose sostenuto pedal is down (#169). */
  #sostenutos = new Set<string>()
  #clock = 0
  #mode: VoiceMode = 'poly'
  /** Seconds; only whether it is on matters here (the rack sends the control). */
  #glide = 0
  /** The note the engine last started or retuned to: where the next spawn glides from. */
  #lastNote: number | null = null
  /** Mono/legato: the keys held, in press order (the last one sounds). */
  #keys: HeldKey[] = []
  /** Mono/legato: the one voice sounding, held or pedal-sustained. */
  #sounding: Voice | null = null
  /** The event clock when the last CmdPeriod began: voices stamped at or before it lost their queued `/s_new`. */
  #cmdPeriodMark: number | null = null
  /** Unstarted voices the last tree rebuild dropped: one that starts after all is ended at once (`reclaim`). */
  #dropped = new Set<number>()

  readonly #oneShot: boolean

  constructor(opts: VoiceManagerOptions) {
    if (!Number.isInteger(opts.maxVoices) || opts.maxVoices < 1) {
      throw new Error(`invalid maxVoices ${opts.maxVoices} for engine '${opts.engine}'`)
    }
    this.engine = opts.engine
    this.maxVoices = opts.maxVoices
    this.#nodeIds = opts.nodeIds
    this.#oneShot = opts.oneShot === true
  }

  /**
   * Retriggering a sounding (source, note) releases the old voice first. With
   * `at` (wall-clock ms) the voice is scheduled to start then: it is `pending`
   * until its `/n_go`, and the retrigger release and any steal go out at `at`
   * too. Ids are allocated now, monotonic whatever the start order.
   */
  noteOn(source: string, note: number, velocity: number, at?: number): VoiceIntent[] {
    return this.chordOn(source, note, [note], velocity, at)
  }

  /**
   * The key (`source`, `key`) sounds `notes` (lowest first, from the note
   * pipeline), each a voice owned by the key and its chord index; `noteOn` is
   * the one-note chord of the key itself. Retriggering a key releases its old
   * chord first; an empty chord (a key the pipeline dropped) only does that.
   * A chord wider than the cap plays its lowest `maxVoices` notes (#62).
   * Mono and legato play `notes[0]` alone (49.6). `at` as in `noteOn`.
   */
  chordOn(
    source: string,
    key: number,
    notes: readonly number[],
    velocity: number,
    at?: number,
  ): VoiceIntent[] {
    const first = notes[0]
    if (this.#mode !== 'poly') {
      if (first === undefined) return []
      this.#keys = this.#keys.filter((held) => !isKey(held, source, key))
      this.#keys.push({ source, key, note: first, velocity })
      return this.#play(source, key, first, velocity, at)
    }
    const intents: VoiceIntent[] = []
    for (const sounding of this.#owned.get(ownerKey(source, key)) ?? []) {
      intents.push(this.#release(sounding, at))
    }
    // A chord never steals its own voices (#62): one wider than the cap keeps
    // its lowest notes, so stealing only ever reaches other keys' voices.
    notes.slice(0, this.maxVoices).forEach((note, chordIndex) => {
      while (this.#liveCount(at) >= this.maxVoices) {
        const victim = this.#stealVictim(at)
        if (!victim) break
        this.#steal(victim, intents, at)
      }
      const voice = this.#spawn(source, key, chordIndex, note, velocity, intents, at)
      const owner = ownerKey(source, key)
      this.#owned.set(owner, [...(this.#owned.get(owner) ?? []), voice])
    })
    return intents
  }

  get voiceMode(): VoiceMode {
    return this.#mode
  }

  /**
   * Switch voice mode. A change releases every held and pedal-sustained voice
   * of the engine at once and forgets the held keys, so no voice is left that
   * the new mode would not end.
   */
  setVoiceMode(mode: VoiceMode): VoiceIntent[] {
    if (mode === this.#mode) return []
    this.#mode = mode
    const intents = this.#releaseWhere(isKeyed)
    this.#keys = []
    this.#sounding = null
    return intents
  }

  /** The glide time in seconds (0 = off): with it on, spawns carry `glideFrom` (49.4). */
  setGlide(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new RangeError(`glide ${seconds} must be a finite number of seconds ≥ 0`)
    }
    this.#glide = seconds
  }

  /**
   * While any sustain pedal is down, or a sostenuto that caught the voice is
   * down (#169), the voice is only marked sustained; it is released when the
   * last of those lifts. Otherwise it is released now. With `at` the release is
   * scheduled then — and never before the voice's own start.
   */
  noteOff(source: string, note: number, at?: number): VoiceIntent[] {
    if (this.#mode !== 'poly') {
      const index = this.#keys.findIndex((held) => isKey(held, source, note))
      if (index === -1) return []
      const wasTop = index === this.#keys.length - 1
      this.#keys.splice(index, 1)
      return wasTop ? this.#returnToHeld(at) : []
    }
    const voices = (this.#owned.get(ownerKey(source, note)) ?? []).filter(
      (voice) => voice.state === 'held' || voice.state === 'pending',
    )
    const intents: VoiceIntent[] = []
    for (const voice of voices) {
      if (this.#kept(voice)) voice.state = 'sustained'
      else intents.push(this.#release(voice, at))
    }
    return intents
  }

  /** Whether any source's pedal is down. */
  get sustained(): boolean {
    return this.#pedals.size > 0
  }

  /** Whether any source's sustain or sostenuto pedal is down. */
  get pedalsDown(): boolean {
    return this.#pedals.size > 0 || this.#sostenutos.size > 0
  }

  /** `source`'s pedal down or up; sustained voices are released once no pedal is down, unless a sostenuto holds them. */
  sustain(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): VoiceIntent[] {
    if (on) {
      this.#pedals.add(source)
      return []
    }
    if (!this.#pedals.delete(source) || this.#pedals.size > 0) return []
    return this.#releaseWhere((voice) => voice.state === 'sustained' && !this.#kept(voice))
  }

  /**
   * `source`'s sostenuto down or up (#169). Down, it catches the voices of its
   * source sounding now — held, still pending, or kept by the sustain pedal
   * after their key-up, as a piano's sostenuto catches dampers already up;
   * never one released — and a second down catches nothing more. Up, it lets
   * them go: one whose key is already up is released, unless the sustain
   * pedal or another sostenuto still holds it.
   */
  sostenuto(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): VoiceIntent[] {
    if (on) {
      if (this.#sostenutos.has(source)) return []
      this.#sostenutos.add(source)
      for (const voice of this.#voices.values()) {
        const sounding =
          voice.state === 'held' || voice.state === 'pending' || voice.state === 'sustained'
        if (sounding && pedalCovers(source, voice.source)) voice.captured.add(source)
      }
      return []
    }
    if (!this.#sostenutos.delete(source)) return []
    const intents: VoiceIntent[] = []
    for (const voice of [...this.#voices.values()]) {
      if (!voice.captured.delete(source)) continue
      if (voice.state === 'sustained' && !this.#kept(voice)) intents.push(this.#release(voice))
    }
    return intents
  }

  /** Every pedal up, releasing nothing (all notes off: so no dead source's pedal stays down). */
  liftPedals(): void {
    this.#pedals.clear()
    this.#liftSostenutos()
  }

  /**
   * Release every held or sustained voice of one source now, pedal or not
   * (stuck-note safety), and lift that source's pedal: a source let go will
   * never send its pedal-up. If it was the last pedal down, every sustained
   * voice is released too, as on any last pedal-up.
   */
  releaseSource(source: string): VoiceIntent[] {
    if (this.#mode !== 'poly') {
      this.#keys = this.#keys.filter((key) => key.source !== source)
      const sounding = this.#sounding
      const returned = sounding?.source === source ? this.#returnToHeld(undefined, true) : []
      return [...returned, ...this.sustain(false, source), ...this.sostenuto(false, source)]
    }
    const released = this.#releaseWhere((voice) => voice.source === source && isKeyed(voice))
    return [...released, ...this.sustain(false, source), ...this.sostenuto(false, source)]
  }

  /** Release every held or sustained voice of every source now, pedal or not (all notes off). */
  releaseAll(): VoiceIntent[] {
    this.#keys = []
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
   * A CmdPeriod began (sclang's `/usyn/cmdperiod`, sent just before its
   * `/clearSched`): the voices spawned so far are the ones whose queued
   * `/s_new` it drops. Ones spawned from here on were sent after it and will
   * play, though the tree rebuild (`dropUnstarted`) is still to come.
   */
  cmdPeriod(): void {
    this.#cmdPeriodMark = this.#clock
  }

  /**
   * The node tree was rebuilt — after a CmdPeriod (Panic), whose `/clearSched`
   * dropped every queued `/s_new`, or at boot: a voice that has not started
   * and was spawned before the CmdPeriod began (`cmdPeriod`; with no mark,
   * every unstarted voice) will never send `/n_go` or `/n_end` — forget those
   * (#54 review: one spawned after the CmdPeriod began still plays, and stays
   * owned). Started voices stay: `/g_freeAll` frees them and their `/n_end`
   * removes them. The mark is used up. Returns whether anything was dropped.
   */
  dropUnstarted(): boolean {
    const mark = this.#cmdPeriodMark ?? Number.POSITIVE_INFINITY
    this.#cmdPeriodMark = null
    this.#dropped = new Set()
    for (const voice of [...this.#voices.values()]) {
      if (voice.startAt === null || voice.startedAt > mark) continue
      this.#forget(voice)
      this.#dropped.add(voice.nodeId)
    }
    return this.#dropped.size > 0
  }

  /** How many voices the last tree rebuild dropped that have not started since (`reclaim`). */
  get droppedCount(): number {
    return this.#dropped.size
  }

  /**
   * `/n_go` for a node no voice holds: if it is one the last tree rebuild
   * dropped, its `/s_new` reached scsynth after the `/clearSched` after all
   * (the race at the CmdPeriod mark) — it sounds, owned by no key, so end it
   * at once (the forced release). Anything else: nothing.
   */
  reclaim(nodeId: number): VoiceIntent[] {
    if (!this.#dropped.delete(nodeId)) return []
    return [{ type: 'release', engine: this.engine, nodeId, gate: STEAL_GATE }]
  }

  /**
   * The `/s_new` of this voice never left Node (its bundle could not be
   * scheduled): forget it, as if it had never been — in mono and legato its
   * held key too, or a later key-up would return to a key nothing will ever
   * release (#62). Returns false for ids this manager does not hold.
   */
  abandon(nodeId: number): boolean {
    const voice = this.#voices.get(nodeId)
    if (!voice) return false
    if (this.#sounding === voice) {
      this.#keys = this.#keys.filter((held) => !isKey(held, voice.source, voice.key))
    }
    this.#forget(voice)
    return true
  }

  /** Whether the voice is on the server: spawned at once, or past its `/n_go`. */
  started(nodeId: number): boolean {
    const voice = this.#voices.get(nodeId)
    return voice !== undefined && voice.startAt === null
  }

  /** `/n_end` arrived. Returns false for ids this manager never created. */
  nodeEnded(nodeId: number): boolean {
    const voice = this.#voices.get(nodeId)
    if (!voice) return false
    this.#forget(voice)
    return true
  }

  /**
   * Forget every voice, held key and the last note, and lift every pedal — a
   * new scsynth generation has none (and sends no `/n_end`).
   */
  reset(): void {
    this.#voices.clear()
    this.#owned.clear()
    this.#pedals.clear()
    this.#sostenutos.clear()
    this.#keys = []
    this.#sounding = null
    this.#lastNote = null
    this.#cmdPeriodMark = null
    this.#dropped = new Set()
  }

  voices(): VoiceInfo[] {
    return [...this.#voices.values()].map(({ nodeId, source, note, state }) => ({
      nodeId,
      source,
      note,
      state,
    }))
  }

  /**
   * The voices whose gate is open or opens later: keyed ones, and released ones
   * whose release is still scheduled (#170: the stepped wheel retunes these; a
   * release tail keeps its bend). The caller tells which times have passed.
   */
  gated(): GatedVoice[] {
    return [...this.#voices.values()]
      .filter((voice) => isKeyed(voice) || (voice.state === 'released' && voice.releaseAt !== null))
      .map(({ nodeId, note, startAt, retune, releaseAt }) => ({
        nodeId,
        note,
        startAt,
        retune: retune && { ...retune },
        releaseAt,
      }))
  }

  /**
   * Mono/legato: sound `note` — legato retunes the sounding voice, mono
   * force-releases it and spawns; with nothing sounding, both spawn.
   */
  #play(source: string, key: number, note: number, velocity: number, at?: number): VoiceIntent[] {
    const sounding = this.#sounding
    if (this.#mode === 'legato' && sounding && !this.#oneShot) {
      return [this.#retune(sounding, source, key, note, at)]
    }
    const intents: VoiceIntent[] = []
    if (sounding) this.#steal(sounding, intents, at)
    this.#sounding = this.#spawn(source, key, 0, note, velocity, intents, at)
    return intents
  }

  /**
   * Mono/legato, the sounding key gone: return to the last key still held;
   * with none, the voice is kept by the pedal (unless `force`) or released.
   */
  #returnToHeld(at?: number, force = false): VoiceIntent[] {
    const top = this.#keys.at(-1)
    // A one-shot under a key still held has had its hit: coming back to it plays nothing.
    if (top && !this.#oneShot) return this.#play(top.source, top.key, top.note, top.velocity, at)
    const sounding = this.#sounding
    if (!sounding || !isKeyed(sounding)) return []
    if (!force && this.#kept(sounding)) {
      sounding.state = 'sustained'
      return []
    }
    return [this.#release(sounding, at)]
  }

  /** A new voice on a fresh id, its spawn appended to `intents`. */
  #spawn(
    source: string,
    key: number,
    chordIndex: number,
    note: number,
    velocity: number,
    intents: VoiceIntent[],
    at?: number,
  ): Voice {
    const nodeId = this.#nodeIds.alloc()
    const voice: Voice = {
      nodeId,
      source,
      key,
      chordIndex,
      note,
      state: at === undefined ? 'held' : 'pending',
      startedAt: ++this.#clock,
      releasedAt: 0,
      startAt: at ?? null,
      retune: null,
      releaseAt: null,
      captured: new Set(),
    }
    this.#voices.set(nodeId, voice)
    const from = this.#lastNote
    const glideFrom = this.#glide > 0 && from !== null && from !== note ? { glideFrom: from } : {}
    this.#lastNote = note
    intents.push(
      timed({ type: 'spawn', engine: this.engine, nodeId, note, velocity, ...glideFrom }, at),
    )
    return voice
  }

  /** Legato: move `voice` to the key (source, key), sounding `note` — never before its own start. */
  #retune(voice: Voice, source: string, key: number, note: number, at?: number): VoiceIntent {
    const time = notBefore(voice, at)
    voice.retune = time === undefined ? null : { at: time, from: voice.note }
    voice.source = source
    voice.key = key
    voice.note = note
    // The key it plays now came after any sostenuto went down: it releases as usual.
    voice.captured.clear()
    if (voice.state === 'sustained') voice.state = voice.startAt === null ? 'held' : 'pending'
    this.#lastNote = note
    return timed({ type: 'retune', engine: this.engine, nodeId: voice.nodeId, note }, time)
  }

  /** Whether a pedal keeps `voice` ringing once its key is up: any sustain pedal, or a sostenuto that caught it. */
  #kept(voice: Voice): boolean {
    // No pedal holds a track's step (#126): it ends at its gate, as written.
    if (isTrackSource(voice.source)) return false
    return this.#pedals.size > 0 || voice.captured.size > 0
  }

  #liftSostenutos(): void {
    this.#sostenutos.clear()
    for (const voice of this.#voices.values()) voice.captured.clear()
  }

  /** The voice left the server (or never will reach it): drop it everywhere. */
  #forget(voice: Voice): void {
    this.#voices.delete(voice.nodeId)
    this.#disown(voice)
  }

  #release(voice: Voice, at?: number): VoiceIntent {
    const time = notBefore(voice, at)
    voice.state = 'released'
    voice.releasedAt = ++this.#clock
    voice.releaseAt = time ?? null
    this.#disown(voice)
    return timed(
      { type: 'release', engine: this.engine, nodeId: voice.nodeId, gate: RELEASE_GATE },
      time,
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

  /** No key or pedal owns `voice` any more: it is no longer the poly owner nor the mono voice. */
  #disown(voice: Voice): void {
    const owner = ownerKey(voice.source, voice.key)
    const chord = this.#owned.get(owner)
    if (chord?.includes(voice)) {
      const rest = chord.filter((other) => other !== voice)
      if (rest.length > 0) this.#owned.set(owner, rest)
      else this.#owned.delete(owner)
    }
    if (this.#sounding === voice) this.#sounding = null
  }
}

function isKey(held: HeldKey, source: string, key: number): boolean {
  return held.source === source && held.key === key
}

/** A key: (source, pressed note). Its voices are listed by chord index. */
function ownerKey(source: string, key: number): string {
  return `${key}|${source}`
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
  /** The engines whose voices are one-shots (`VoiceManagerOptions.oneShot`). */
  readonly oneShot?: readonly string[]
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
  /** The sources whose soft pedal is down (#169): the rack asks before a live note's velocity. */
  #softs = new Set<string>()

  constructor(opts: VoiceRouterOptions) {
    const nodeIds = opts.nodeIds ?? createVoiceNodeIdAllocator()
    for (const [engine, maxVoices] of Object.entries(opts.maxVoices)) {
      const oneShot = opts.oneShot?.includes(engine) === true
      this.#managers.set(engine, new VoiceManager({ engine, maxVoices, nodeIds, oneShot }))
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

  /** The key (`source`, `key`) sounds `notes` in `engine` (VoiceManager.chordOn). */
  chordOn(
    engine: string,
    source: string,
    key: number,
    notes: readonly number[],
    velocity: number,
    at?: number,
  ): VoiceIntent[] {
    return this.#manager(engine).chordOn(source, key, notes, velocity, at)
  }

  /** In `engine` alone when named (a scheduled note knows its engine), else in every engine. */
  noteOff(source: string, note: number, engine?: string, at?: number): VoiceIntent[] {
    if (engine !== undefined) return this.#manager(engine).noteOff(source, note, at)
    return this.#everyEngine((manager) => manager.noteOff(source, note, at))
  }

  sustain(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.sustain(on, source))
  }

  /** `source`'s sostenuto, in every engine (VoiceManager.sostenuto). */
  sostenuto(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.sostenuto(on, source))
  }

  /** `source`'s soft pedal down or up (#169): it changes nothing sounding, only notes started while it is down. */
  soft(on: boolean, source: string = DEFAULT_PEDAL_SOURCE): void {
    if (on) this.#softs.add(source)
    else this.#softs.delete(source)
  }

  /** Whether a soft pedal that reaches `source`'s notes is down (`pedalCovers`). */
  softFor(source: string): boolean {
    for (const pedal of this.#softs) if (pedalCovers(pedal, source)) return true
    return false
  }

  /** Whether any source's sustain, sostenuto or soft pedal is down: what a lift has to lift. */
  get pedalsDown(): boolean {
    if (this.#softs.size > 0) return true
    for (const manager of this.#managers.values()) if (manager.pedalsDown) return true
    return false
  }

  voiceMode(engine: string): VoiceMode {
    return this.#manager(engine).voiceMode
  }

  /** `engine`'s voice mode; a change releases that engine's keyed voices (VoiceManager.setVoiceMode). */
  setVoiceMode(engine: string, mode: VoiceMode): VoiceIntent[] {
    return this.#manager(engine).setVoiceMode(mode)
  }

  setGlide(engine: string, seconds: number): void {
    this.#manager(engine).setGlide(seconds)
  }

  /** Whether any source's pedal is down (every engine sees the same pedals). */
  get sustained(): boolean {
    for (const manager of this.#managers.values()) if (manager.sustained) return true
    return false
  }

  liftPedals(): void {
    this.#softs.clear()
    for (const manager of this.#managers.values()) manager.liftPedals()
  }

  /** Every voice of `source` released, and its sustain, sostenuto and soft pedal lifted. */
  releaseSource(source: string): VoiceIntent[] {
    this.#softs.delete(source)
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

  /** A spawn that never left Node: the engine that held it, or null. */
  abandon(nodeId: number): string | null {
    for (const manager of this.#managers.values()) {
      if (manager.abandon(nodeId)) return manager.engine
    }
    return null
  }

  /** Whether the node is a voice on the server (any engine). */
  started(nodeId: number): boolean {
    for (const manager of this.#managers.values()) if (manager.started(nodeId)) return true
    return false
  }

  /** A CmdPeriod began (VoiceManager.cmdPeriod), in every engine. */
  cmdPeriod(): void {
    for (const manager of this.#managers.values()) manager.cmdPeriod()
  }

  /** `/n_go` for a node no voice holds: end it if a tree rebuild dropped it (VoiceManager.reclaim). */
  reclaim(nodeId: number): VoiceIntent[] {
    return this.#everyEngine((manager) => manager.reclaim(nodeId))
  }

  /** The tree was rebuilt: forget the voices whose scheduled `/s_new` the CmdPeriod dropped, in every engine. */
  dropUnstarted(): boolean {
    let dropped = false
    for (const manager of this.#managers.values()) dropped = manager.dropUnstarted() || dropped
    return dropped
  }

  /** How many voices the last tree rebuild dropped, in every engine (VoiceManager.droppedCount). */
  get droppedCount(): number {
    let count = 0
    for (const manager of this.#managers.values()) count += manager.droppedCount
    return count
  }

  voices(engine: string): VoiceInfo[] {
    return this.#manager(engine).voices()
  }

  gated(engine: string): GatedVoice[] {
    return this.#manager(engine).gated()
  }

  reset(): void {
    this.#softs.clear()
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
