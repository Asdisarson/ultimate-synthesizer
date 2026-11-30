import { wallClockMs } from '../perform/scheduler.js'
import type { BusAllocator } from '../server/allocators.js'
import { RETURNS_GROUP } from '../server/layout.js'
import { ADD_TO_HEAD, ADD_TO_TAIL } from '../server/sc-server.js'
import { retireNodes } from './effect-nodes.js'
import {
  applyDelayPatch,
  applyDrivePatch,
  applyReverbPatch,
  DEFAULT_RETURNS,
  DELAY_DEF_NAME,
  DELAY_RETURN,
  type DelayPatch,
  type DelayReturn,
  DRIVE_DEF_NAME,
  DRIVE_RETURN,
  type DrivePatch,
  type DriveReturn,
  DUCK_DETECTOR_DEF_NAME,
  delayPatchSchema,
  delaySeconds,
  delayTimeHeld,
  drivePatchSchema,
  REVERB_RETURN,
  type Returns,
  type ReverbPatch,
  type ReverbReturn,
  reverbDefName,
  reverbPatchSchema,
} from './mix/returns.js'
import type { RackPort } from './rack.js'

/**
 * A replaced return node fades out (its `on` lag, 300 ms) and is freed by a
 * bundle timetagged this far ahead — a schedule, not a readiness guess. A
 * GVerb size change rebuilds its node at most once per this long: a slider
 * drag makes one new room per fade, not one per event.
 */
export const RETURN_FREE_AFTER_MS = 1000

/** A tempo change that moves the delay's time by less than this (seconds) isn't sent: a MIDI follower's jitter. */
const DELAY_TIME_EPSILON = 0.0005

/** The slice of the rack's port the returns drive. */
export type ReturnPort = Pick<
  RackPort,
  'sNew' | 'nSet' | 'nFree' | 'sendBundle' | 'synthDefFailures' | 'effectNodeIds' | 'buses'
>

export interface ReturnNodesOptions {
  /** The port while the rack's generation is live and ready; null otherwise. */
  readonly port: () => ReturnPort | null
  /** Wall-clock ms for timetags (default `wallClockMs`). */
  readonly now?: () => number
}

/**
 * The returns (#91, #189): the reverb, the delay and the drive return, as
 * state and, while SC runs, one node each in RETURNS_GROUP, with the reverb's
 * duck detector (#187). Spawned on every new tree; a knob
 * is a `/n_set`; a reverb type (or a GVerb room size) change crossfades a
 * new node against the old; the delay's time follows the clock's tempo.
 */
export class ReturnNodes {
  #returns: Returns = DEFAULT_RETURNS
  #reverbNode: number | null = null
  #delayNode: number | null = null
  #driveNode: number | null = null
  /** The duck detector (#187) and the control bus it writes, of this tree; null without them. */
  #detectorNode: number | null = null
  #duckBus: number | null = null
  #buses: BusAllocator | null = null
  /** The delay time the live delay node has (a tempo step under the epsilon isn't sent); null without a node. */
  #delayTimeSent: number | null = null
  #bpm = 120
  #treeGone = false
  /** When the reverb node was last rebuilt, and a rebuild waiting for that fade to end. */
  #rebuiltAt = Number.NEGATIVE_INFINITY
  #rebuildTimer: ReturnType<typeof setTimeout> | null = null
  readonly #port: () => ReturnPort | null
  readonly #now: () => number

  constructor(opts: ReturnNodesOptions) {
    this.#port = opts.port
    this.#now = opts.now ?? wallClockMs
  }

  state(): Returns {
    return this.#returns
  }

  /** The clock's tempo, which sets the delay's time (sent when it moves the time). */
  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm) || bpm <= 0 || bpm === this.#bpm) return
    this.#bpm = bpm
    const port = this.#live()
    if (!port || this.#delayNode === null || this.#delayTimeSent === null) return
    // A frozen or braking delay keeps its time: the new tempo lands when it lets go (setDelay).
    if (delayTimeHeld(this.#returns.delay)) return
    // Against the time the node has, not the last tempo's: small steps add up.
    const now = delaySeconds(this.#returns.delay.division, bpm)
    if (Math.abs(now - this.#delayTimeSent) < DELAY_TIME_EPSILON) return
    port.nSet(this.#delayNode, { delayTime: now })
    this.#delayTimeSent = now
  }

  /** A tree with none of our nodes on it: spawn the three returns (fading in) and the duck detector. */
  spawnAll(): void {
    this.forget()
    this.#treeGone = false
    // The detector's bus first (the reverb is spawned reading it), its node last: the
    // returns keep the ids they always had, and the node goes to the head.
    this.#takeDuckBus()
    this.#reverbNode = this.#spawnReverb()
    this.#spawnDelay()
    this.#driveNode = this.#spawnDrive()
    this.#spawnDetector()
  }

  forget(): void {
    this.#cancelRebuild()
    this.#detectorNode = null
    this.#duckBus = null
    this.#buses?.reset()
    this.#buses = null
    this.#reverbNode = null
    this.#delayNode = null
    this.#driveNode = null
    this.#delayTimeSent = null
  }

  /** A CmdPeriod freed every node: until the rebuilt tree arrives, a change only updates the state. */
  treeGone(): void {
    this.forget()
    this.#treeGone = true
  }

  /** Leaving a tree that keeps running: fade the returns out, free them after the fade, forget them. */
  retireAll(): void {
    const port = this.#live()
    const nodes = [this.#reverbNode, this.#delayNode, this.#driveNode].filter(
      (n): n is number => n !== null,
    )
    if (port && nodes.length > 0) this.#retire(port, nodes)
    // The detector makes no sound: freed at once. Its bus stays taken on this
    // scsynth (as modulation's do): the fading reverb still reads it.
    if (port && this.#detectorNode !== null) {
      try {
        port.sendBundle(1n, [{ address: '/n_free', args: [this.#detectorNode] }])
      } catch {
        // The queue is full: one plain message instead.
        port.nFree(this.#detectorNode)
      }
    }
    this.#buses = null
    this.forget()
  }

  /**
   * What `setReverb` would store for `patch`, checked as it checks it (the
   * patch, and the type's SynthDef installed on this boot), changing nothing (#95).
   */
  checkReverb(patch: ReverbPatch): ReverbReturn {
    const next = applyReverbPatch(this.#returns.reverb, reverbPatchSchema.parse(patch))
    const port = this.#live()
    if (port) assertInstalled(port, reverbDefName(next.type))
    return next
  }

  /** What `setDelay` would store for `patch`, checked as it checks it, changing nothing (#95). */
  checkDelay(patch: DelayPatch): DelayReturn {
    const next = applyDelayPatch(this.#returns.delay, delayPatchSchema.parse(patch))
    const port = this.#live()
    if (port) assertInstalled(port, DELAY_DEF_NAME)
    return next
  }

  /**
   * Change the reverb. A new type, or a new size on GVerb (its room is fixed
   * per node), rebuilds the node crossfaded; anything else is a `/n_set`.
   * A bad patch throws and changes nothing.
   */
  setReverb(patch: ReverbPatch): ReverbReturn {
    const before = this.#returns.reverb
    const next = this.checkReverb(patch)
    const port = this.#live()
    this.#returns = { ...this.#returns, reverb: next }
    if (!port) return next
    const typeChanged = next.type !== before.type
    const sizeChanged = next.type === 'gverb' && next.size !== before.size
    if (this.#reverbNode === null) {
      this.#reverbNode = this.#spawnReverb()
    } else if (typeChanged) {
      this.#rebuildReverb(port)
    } else if (sizeChanged) {
      // One new room per fade: a drag's later sizes wait for the fade, then the last one builds.
      const wait = this.#rebuiltAt + RETURN_FREE_AFTER_MS - this.#now()
      if (wait <= 0) this.#rebuildReverb(port)
      else {
        // The room waits for the fade; what the same patch did to the knobs doesn't.
        const knobs = diff(
          { damp: next.damp, levelDb: next.levelDb, duck: this.#duckOf(next) },
          { damp: before.damp, levelDb: before.levelDb, duck: this.#duckOf(before) },
        )
        if (Object.keys(knobs).length > 0) port.nSet(this.#reverbNode, knobs)
      }
      if (wait > 0 && this.#rebuildTimer === null) {
        this.#rebuildTimer = setTimeout(() => {
          this.#rebuildTimer = null
          const live = this.#live()
          if (live && this.#reverbNode !== null) this.#rebuildReverb(live)
        }, wait)
        this.#rebuildTimer.unref?.()
      }
    } else {
      const changed = diff(this.#reverbControls(), {
        size: before.size,
        damp: before.damp,
        levelDb: before.levelDb,
        duck: this.#duckOf(before),
      })
      if (Object.keys(changed).length > 0) port.nSet(this.#reverbNode, changed)
    }
    return next
  }

  /**
   * Change the delay: a `/n_set` of what moved (a new division is a new
   * time). A bad patch throws and changes nothing.
   */
  setDelay(patch: DelayPatch): DelayReturn {
    const before = this.#returns.delay
    const next = this.checkDelay(patch)
    const port = this.#live()
    this.#returns = { ...this.#returns, delay: next }
    if (!port) return next
    if (this.#delayNode === null) {
      this.#spawnDelay()
    } else {
      const controls = this.#delayControls()
      // Held (frozen or braking), the node keeps the time it has; let go, it gets the time of now.
      if (delayTimeHeld(next) && this.#delayTimeSent !== null) {
        controls.delayTime = this.#delayTimeSent
      }
      const changed = diff(controls, {
        ...this.#delayControlsOf(before),
        delayTime: this.#delayTimeSent ?? Number.NaN,
      })
      if (Object.keys(changed).length > 0) port.nSet(this.#delayNode, changed)
      this.#delayTimeSent = controls.delayTime ?? null
    }
    return next
  }

  /** What `setDrive` would store for `patch`, checked as it checks it, changing nothing (#95). */
  checkDrive(patch: DrivePatch): DriveReturn {
    const next = applyDrivePatch(this.#returns.drive, drivePatchSchema.parse(patch))
    const port = this.#live()
    if (port) assertInstalled(port, DRIVE_DEF_NAME)
    return next
  }

  /** Change the drive return (#189): a `/n_set` of what moved. A bad patch throws and changes nothing. */
  setDrive(patch: DrivePatch): DriveReturn {
    const before = this.#returns.drive
    const next = this.checkDrive(patch)
    const port = this.#live()
    this.#returns = { ...this.#returns, drive: next }
    if (!port) return next
    if (this.#driveNode === null) {
      this.#driveNode = this.#spawnDrive()
    } else {
      const changed = diff({ ...next }, { ...before })
      if (Object.keys(changed).length > 0) port.nSet(this.#driveNode, changed)
    }
    return next
  }

  /** Spawn the drive return as it is now. */
  #spawnDrive(): number | null {
    return this.#spawn(DRIVE_DEF_NAME, { ...this.#returns.drive }, DRIVE_RETURN)
  }

  /** Spawn the delay as it is now, at the clock's tempo. */
  #spawnDelay(): void {
    const controls = this.#delayControls()
    this.#delayNode = this.#spawn(DELAY_DEF_NAME, controls, DELAY_RETURN)
    this.#delayTimeSent = this.#delayNode === null ? null : (controls.delayTime ?? null)
  }

  /** Spawn the reverb as it is now, crossfaded against the node there. */
  #rebuildReverb(port: ReturnPort): void {
    this.#cancelRebuild() // this build is the one a waiting size change wanted
    const old = this.#reverbNode
    this.#reverbNode = this.#spawnReverb()
    if (old !== null) this.#retire(port, [old])
    this.#rebuiltAt = this.#now()
  }

  /** Nothing to rebuild later: the nodes are gone, or the rack is leaving. */
  #cancelRebuild(): void {
    if (this.#rebuildTimer !== null) clearTimeout(this.#rebuildTimer)
    this.#rebuildTimer = null
  }

  #live(): ReturnPort | null {
    return this.#treeGone ? null : this.#port()
  }

  #reverbControls(): Record<string, number> {
    const { size, damp, levelDb } = this.#returns.reverb
    return { size, damp, levelDb, duck: this.#duckOf(this.#returns.reverb) }
  }

  /** The duck a node gets: the knob's, or 0 on a tree without a detector bus (nothing to duck against). */
  #duckOf(reverb: ReverbReturn): number {
    return this.#duckBus === null ? 0 : reverb.duck
  }

  /**
   * A control bus of this tree for the duck detector (#187). Without one (its
   * def failed, or no bus is left) the reverb is never ducked: its duck is sent as 0.
   */
  #takeDuckBus(): void {
    const port = this.#live()
    if (!port) return
    const failure = port.synthDefFailures.find((f) => f.def === DUCK_DETECTOR_DEF_NAME)
    try {
      if (failure) throw new Error(failure.error)
      this.#buses = port.buses.control.view()
      this.#duckBus = this.#buses.alloc()
    } catch (err) {
      console.error(
        `[usyn] the reverb's duck is off on this tree: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /**
   * The duck detector (#187), first in the returns' group: after every strip,
   * before both returns. It follows the engines' buses onto the duck bus.
   */
  #spawnDetector(): void {
    const port = this.#live()
    if (!port || this.#duckBus === null) return
    const ins = Object.fromEntries(port.buses.engineBuses.map((bus, i) => [`in${i}`, bus]))
    const node = port.effectNodeIds.alloc()
    port.sNew(DUCK_DETECTOR_DEF_NAME, node, ADD_TO_HEAD, RETURNS_GROUP, {
      ...ins,
      bus: this.#duckBus,
    })
    this.#detectorNode = node
  }

  /** Spawn the reverb as it is now, reading the detector's bus. */
  #spawnReverb(): number | null {
    return this.#spawn(
      reverbDefName(this.#returns.reverb.type),
      { ...this.#reverbControls(), ...(this.#duckBus === null ? {} : { duckBus: this.#duckBus }) },
      REVERB_RETURN,
    )
  }

  #delayControls(): Record<string, number> {
    return this.#delayControlsOf(this.#returns.delay)
  }

  #delayControlsOf(delay: DelayReturn): Record<string, number> {
    return {
      delayTime: delaySeconds(delay.division, this.#bpm),
      feedback: delay.feedback,
      pingPong: delay.pingPong ? 1 : 0,
      dampHz: delay.dampHz,
      levelDb: delay.levelDb,
      freeze: delay.freeze ? 1 : 0,
      brake: delay.brake ? 1 : 0,
    }
  }

  /** Spawn `def` at the returns' tail on return bus `index`, silent, then fade it in. */
  #spawn(def: string, controls: Record<string, number>, index: number): number | null {
    const port = this.#live()
    if (!port) return null
    const failure = port.synthDefFailures.find((f) => f.def === def)
    if (failure) {
      console.error(`[usyn] return ${def} is silent on this scsynth: ${failure.error}`)
      return null
    }
    const bus = port.buses.returnBuses[index]
    if (bus === undefined) throw new Error(`no return bus ${index} on this scsynth`)
    const node = port.effectNodeIds.alloc()
    port.sNew(def, node, ADD_TO_TAIL, RETURNS_GROUP, { ...controls, bus, on: 0 })
    port.nSet(node, { on: 1 })
    return node
  }

  /** Fade `nodes` out (`on` 0) and free them after the fade (effect-nodes.ts). */
  #retire(port: ReturnPort, nodes: readonly number[]): void {
    retireNodes(port, nodes, {
      control: 'on',
      value: 0,
      afterMs: RETURN_FREE_AFTER_MS,
      now: this.#now(),
    })
  }
}

function diff(now: Record<string, number>, was: Record<string, number>): Record<string, number> {
  const changed: Record<string, number> = {}
  for (const [key, value] of Object.entries(now)) if (was[key] !== value) changed[key] = value
  return changed
}

function assertInstalled(port: ReturnPort, def: string): void {
  const failure = port.synthDefFailures.find((f) => f.def === def)
  if (failure) throw new Error(`the '${def}' return is unavailable: ${failure.error}`)
}
