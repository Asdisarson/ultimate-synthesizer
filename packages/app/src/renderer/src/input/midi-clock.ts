/**
 * MIDI clock in (#55, 46.10): the renderer's half of the clock follower. Only
 * while main's clock source is `midi` does it listen at all: it handshakes the
 * page's clock with main (CLOCK_HANDSHAKES round trips; main keeps the smallest
 * offset), then reads timing clock (F8), Start (FA), Continue (FB) and Stop (FC)
 * from the chosen MIDI input — or, with none chosen, from the first input that
 * ticks, until that one is lost — and fits them (engines/perform/follower.ts)
 * on `event.timeStamp`, CoreMIDI's receive time on this page's
 * `performance.now()` base. Main gets the follower's state, not ticks:
 * transport and lock changes at once, tempo and phase refinements at most once
 * per CLOCK_SEND_INTERVAL_MS (beat 0 moving by a Start or Continue is a
 * transport change). Loss of clock is timed here, where the ticks are.
 *
 * Separate from note input (web-midi.ts), which never sees these bytes:
 * `parseMidi` drops every status byte from 0xF0 up. Nothing here lights the
 * MIDI LED (48 ticks a second at 120 BPM) or touches the stuck-note logic.
 */
import {
  type ClockFollowUpdate,
  type ClockHandshake,
  type ClockSource,
  type FollowerState,
  MidiClockFollower,
} from '@usyn/sc-core/engines'
import type { MidiAccessLike, MidiPortLike } from './web-midi.js'

/** Round trips of the clock-offset handshake each time the source becomes `midi`. */
export const CLOCK_HANDSHAKES = 3
/** Tempo and phase refinements go to main at most this often (about 10 Hz). */
export const CLOCK_SEND_INTERVAL_MS = 100
/** A refinement smaller than both of these is no change. */
const BPM_CHANGE = 0.005
const PHASE_CHANGE_MS = 0.25

const TIMING_CLOCK = 0xf8
const START = 0xfa
const CONTINUE = 0xfb
const STOP = 0xfc

/** A Web MIDI message with its stamp (Chromium: CoreMIDI's receive time; 0 or missing = none). */
interface ClockMessage {
  readonly data: ArrayLike<number> | null
  readonly timeStamp?: number
}

export interface Watched<T> {
  get(): T
  subscribe(listener: () => void): () => void
}

export interface MidiClockTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface MidiClockOptions {
  readonly access: MidiAccessLike
  /** The MIDI input setting: an id, null = any input, undefined = not loaded yet (nothing read). */
  readonly selection: Watched<string | null | undefined>
  /** Main's clock source (the snapshot, then `clock` events): undefined until known. */
  readonly source: Watched<ClockSource | undefined>
  readonly send: {
    handshake(page: ClockHandshake): Promise<void>
    follow(update: ClockFollowUpdate): void
  }
  /** The page's `performance.now()` (default) — the base `event.timeStamp` is on. */
  readonly now?: () => number
  readonly timeOrigin?: number
  readonly timers?: MidiClockTimers
  /**
   * Inputs never to follow (#134): the one MIDI clock out sends to. An input that hears our own
   * clock would follow it back. `ignoreChanged` subscribes to what the answer depends on.
   */
  readonly ignoreInput?: (port: MidiPortLike) => boolean
  readonly ignoreChanged?: (listener: () => void) => () => void
}

export interface MidiClock {
  /** Stop listening for good; sends nothing after. */
  detach(): void
}

const PAGE_TIMERS: MidiClockTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** A spell of following: from the source turning `midi` (and an input choice known) to the end. */
interface Spell {
  /** False once the spell ends: an in-flight handshake must not start listening. */
  live: boolean
  listening: boolean
  readonly follower: MidiClockFollower
  readonly ports: Map<string, { port: MidiPortLike; listener: (event: ClockMessage) => void }>
  /** The input whose clock is followed when any input may send it; null until one ticks. */
  latched: string | null
  lastSent: FollowerState | null
  /** The follower's zero epoch at the last send: beat 0 moving is never rate-limited. */
  lastEpoch: number
  lastSentAt: number
  trailing: unknown
  lossTimer: unknown
}

export function attachMidiClock(opts: MidiClockOptions): MidiClock {
  const now = opts.now ?? (() => performance.now())
  const timeOrigin = opts.timeOrigin ?? performance.timeOrigin
  const timers = opts.timers ?? PAGE_TIMERS
  let spell: Spell | null = null
  let detached = false

  const clearTimer = (handle: unknown) => {
    if (handle !== null) timers.clearTimeout(handle)
  }

  const send = (current: Spell, state: FollowerState) => {
    clearTimer(current.trailing)
    current.trailing = null
    current.lastSent = state
    current.lastEpoch = current.follower.zeroEpoch
    current.lastSentAt = now()
    opts.send.follow({ ...state })
  }

  /** Tell main what changed: transport and lock at once, refinements rate-limited. */
  const publish = (current: Spell) => {
    const state = current.follower.state()
    const last = current.lastSent
    const structural =
      !last ||
      last.sync !== state.sync ||
      last.running !== state.running ||
      current.lastEpoch !== current.follower.zeroEpoch
    if (structural) {
      send(current, state)
      return
    }
    const moved =
      Math.abs((state.bpm ?? 0) - (last.bpm ?? 0)) >= BPM_CHANGE ||
      Math.abs((state.phaseAtMs ?? 0) - (last.phaseAtMs ?? 0)) >= PHASE_CHANGE_MS
    if (!moved) return
    const wait = current.lastSentAt + CLOCK_SEND_INTERVAL_MS - now()
    if (wait <= 0) {
      send(current, state)
    } else if (current.trailing === null) {
      current.trailing = timers.setTimeout(() => {
        current.trailing = null
        if (current.live) publish(current)
      }, wait)
    }
  }

  /**
   * Arm the loss timer for the follower's deadline (46.2). A timer may fire a
   * little early: then the deadline is still ahead and it is armed again for
   * what is left (rounded up to whole ms, so it can never spin on 0 ms timers).
   */
  const armLoss = (current: Spell) => {
    clearTimer(current.lossTimer)
    current.lossTimer = null
    const deadline = current.follower.lossDeadline()
    if (deadline === null) return
    current.lossTimer = timers.setTimeout(
      () => {
        current.lossTimer = null
        if (!current.live) return
        if (!current.follower.expire(now())) {
          // Early (or no longer locked, and then nothing is armed).
          armLoss(current)
          return
        }
        // Any input may take over a lost clock.
        current.latched = null
        publish(current)
      },
      Math.max(0, Math.ceil(deadline - now())),
    )
  }

  const onMessage = (current: Spell, portId: string, event: ClockMessage) => {
    if (!current.live || !event.data || event.data.length !== 1) return
    const status = event.data[0]
    if (status !== TIMING_CLOCK && status !== START && status !== CONTINUE && status !== STOP) {
      return
    }
    if (current.latched === null) current.latched = portId
    else if (current.latched !== portId) return
    const stamp =
      typeof event.timeStamp === 'number' && event.timeStamp > 0 ? event.timeStamp : now()
    const { follower } = current
    if (status === TIMING_CLOCK) follower.tick(stamp)
    else if (status === START) follower.start(stamp)
    else if (status === CONTINUE) follower.resume(stamp)
    else follower.stop(stamp)
    armLoss(current)
    publish(current)
  }

  /** Listen to the connected inputs the setting allows; stop listening to the rest. */
  const reconcile = (current: Spell) => {
    const selected = opts.selection.get()
    const wanted = new Map<string, MidiPortLike>()
    if (current.listening && selected !== undefined) {
      for (const port of opts.access.inputs.values()) {
        if (port.type === 'output' || port.state !== 'connected') continue
        if (opts.ignoreInput?.(port)) continue
        if (selected === null || selected === port.id) wanted.set(port.id, port)
      }
    }
    for (const [id, entry] of [...current.ports]) {
      if (wanted.get(id) === entry.port) continue
      entry.port.removeEventListener('midimessage', entry.listener)
      current.ports.delete(id)
      if (current.latched === id) current.latched = null
    }
    for (const [id, port] of wanted) {
      if (current.ports.has(id)) continue
      const listener = (event: ClockMessage) => onMessage(current, id, event)
      current.ports.set(id, { port, listener })
      port.addEventListener('midimessage', listener)
    }
  }

  const end = () => {
    const current = spell
    if (!current) return
    spell = null
    current.live = false
    current.listening = false
    reconcile(current)
    clearTimer(current.trailing)
    clearTimer(current.lossTimer)
  }

  const begin = () => {
    const current: Spell = {
      live: true,
      listening: false,
      follower: new MidiClockFollower(),
      ports: new Map(),
      latched: null,
      lastSent: null,
      lastEpoch: 0,
      lastSentAt: Number.NEGATIVE_INFINITY,
      trailing: null,
      lossTimer: null,
    }
    spell = current
    void (async () => {
      try {
        for (let i = 0; i < CLOCK_HANDSHAKES && current.live; i += 1) {
          await opts.send.handshake({ timeOrigin, now: now() })
        }
      } catch (err) {
        console.error(`[usyn] MIDI clock: the clock handshake failed: ${errorText(err)}`)
        return
      }
      if (!current.live) return
      current.listening = true
      reconcile(current)
    })()
  }

  // What `update` last saw: the clock store changes every beat, the source and choice rarely.
  let seen: { source: ClockSource | undefined; selection: string | null | undefined } | null = null

  /** Follow while main's source is `midi` and the input choice is known; else not at all. */
  const update = () => {
    if (detached) return
    const source = opts.source.get()
    const selection = opts.selection.get()
    if (seen && seen.source === source && seen.selection === selection) return
    seen = { source, selection }
    const wanted = source === 'midi' && selection !== undefined
    if (!wanted) {
      end()
      return
    }
    if (spell) reconcile(spell)
    else begin()
  }

  const onStateChange = (event: { readonly port: MidiPortLike | null }) => {
    if (event.port?.type === 'output') return
    if (spell) reconcile(spell)
  }

  const unsubscribeSource = opts.source.subscribe(update)
  const unsubscribeSelection = opts.selection.subscribe(update)
  const unsubscribeIgnore = opts.ignoreChanged?.(() => {
    if (spell) reconcile(spell)
  })
  opts.access.addEventListener('statechange', onStateChange)
  update()

  return {
    detach() {
      if (detached) return
      end()
      detached = true
      unsubscribeSource()
      unsubscribeSelection()
      unsubscribeIgnore?.()
      opts.access.removeEventListener('statechange', onStateChange)
    },
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
