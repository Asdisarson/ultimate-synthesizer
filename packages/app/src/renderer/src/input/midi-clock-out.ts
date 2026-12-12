/**
 * MIDI clock out (#134): the renderer's half, only the port writer. Main owns
 * the pulse grid (the internal clock's tempo line on `wallClockMs()`) and sends
 * it as a `clockOut` event, already on this page's `performance.now()` base
 * (that needs the clock-offset handshake, which this runs as MIDI clock in does).
 * The pure maths — which pulse falls when, Start on a whole beat, Stop after the
 * last queued pulse, a tempo change keeping its phase — is `ClockOutPlanner`
 * (sc-core `engines/perform/clock-out.ts`); this module pumps it every
 * `CLOCK_OUT_PUMP_MS` and gives each message to the chosen output as
 * `send([status], timestamp)`, a few pulses ahead (`CLOCK_OUT_HORIZON_MS`).
 *
 * Only while all of these hold: an output is chosen (the hardware setup's
 * `midiClockOut`; none = nothing sent), main's clock source is `internal`, and
 * the chosen output is connected. When any stops holding, a Stop goes to the
 * output that had the clock. An output that disappears keeps its saved choice:
 * the clock starts again (a new Start on a whole beat) when it returns.
 *
 * The pump's tick comes from a dedicated Worker (`clock-out-tick.worker.ts`), not a page timer:
 * a hidden or covered window's timers are throttled to 1 s in Chromium, a worker's are not
 * (`backgroundThrottling` stays on). On `pagehide` and detach a Stop goes to the output first.
 *
 * Never reads from an input, never touches note input (web-midi.ts) and sends
 * real-time bytes only: no SysEx, so the `midi` permission is all it needs.
 */
import {
  CLOCK_OUT_PUMP_MS,
  type ClockHandshake,
  type ClockOutGrid,
  ClockOutPlanner,
  type ClockSource,
} from '@usyn/sc-core/engines'
import { CLOCK_HANDSHAKES, type Watched } from './midi-clock.js'
import type { MidiAccessLike, MidiDevice, MidiOutputLike } from './web-midi.js'

/** Shown for an output that has no name. */
export const UNNAMED_OUTPUT = 'MIDI output'

export interface MidiClockOutOptions {
  readonly access: MidiAccessLike
  /** The MIDI clock output setting: an id, null = off, undefined = not loaded yet (nothing sent). */
  readonly selection: Watched<string | null | undefined>
  /** Main's clock source (the mirror's `clock`): undefined until known. */
  readonly source: Watched<ClockSource | undefined>
  /** Main's `clockOut` grid on this page's time base (null until the first one). */
  readonly grid: Watched<ClockOutGrid | null>
  /** The page's clock for main's offset (`sc:clockHandshake`), so main can send the grid in page time. */
  readonly handshake: (page: ClockHandshake) => Promise<void>
  /** The connected outputs changed (and once at attach): the picker lists them. */
  readonly onOutputs?: (outputs: readonly MidiDevice[]) => void
  /** The page's `performance.now()` (default) — the base the stamps are on. */
  readonly now?: () => number
  readonly timeOrigin?: number
  /** What ticks the pump (default: a dedicated Worker; a page timer if there is none). */
  readonly ticker?: ClockOutTicker
}

/** A source of ticks every `CLOCK_OUT_PUMP_MS`: `start` returns the stop. */
export interface ClockOutTicker {
  start(onTick: () => void): () => void
  /** Free what it holds (the worker), for good. */
  dispose(): void
}

/**
 * The default ticker: a module-less Worker that posts a tick every pump period. If the page
 * cannot make a worker, a page interval stands in (throttled when hidden, and the planner's
 * resync is then the safety net).
 */
export function createWorkerTicker(): ClockOutTicker {
  let worker: Worker | null = null
  let listener: (() => void) | null = null
  let fallback: ReturnType<typeof setInterval> | null = null
  return {
    start(onTick) {
      listener = onTick
      if (!worker && typeof Worker !== 'undefined') {
        try {
          worker = new Worker(new URL('./clock-out-tick.worker.ts', import.meta.url))
          worker.onmessage = () => listener?.()
        } catch (err) {
          console.error(`[usyn] MIDI clock out: no tick worker, using a timer: ${errorText(err)}`)
        }
      }
      if (worker) worker.postMessage({ type: 'start', ms: CLOCK_OUT_PUMP_MS })
      else fallback = setInterval(onTick, CLOCK_OUT_PUMP_MS)
      return () => {
        listener = null
        worker?.postMessage({ type: 'stop' })
        if (fallback !== null) clearInterval(fallback)
        fallback = null
      }
    },
    dispose() {
      worker?.terminate()
      worker = null
      if (fallback !== null) clearInterval(fallback)
      fallback = null
    },
  }
}

export interface MidiClockOut {
  /**
   * The page is going (`pagehide`): a Stop, synchronously, after the last queued pulse, if a
   * run is sounding. The clock starts again if the page lives on and the clock still runs.
   */
  release(): void
  /** Stop for good: a Stop to the output that had the clock, then nothing. */
  detach(): void
}

/** The output now carrying the clock, with the planner that paces it. */
interface Target {
  readonly port: MidiOutputLike
  readonly planner: ClockOutPlanner
  /** Stops the tick; null while idle. */
  stop: (() => void) | null
  /** A send failed (an unplugged port): logged once, not on every tick. */
  failed: boolean
}

export function attachMidiClockOut(opts: MidiClockOutOptions): MidiClockOut {
  const now = opts.now ?? (() => performance.now())
  const timeOrigin = opts.timeOrigin ?? performance.timeOrigin
  const ticker = opts.ticker ?? createWorkerTicker()
  let target: Target | null = null
  let handshaking = false
  let detached = false

  const outputs = (): MidiOutputLike[] => [...(opts.access.outputs?.values() ?? [])]
  const connected = (): MidiOutputLike[] => outputs().filter((port) => port.state === 'connected')

  /** Hand the planner's messages to the port; a port that throws (just unplugged) loses them. */
  const flush = (current: Target, quiet = false) => {
    for (const message of current.planner.take(now())) {
      try {
        current.port.send([message.status], message.atMs)
      } catch (err) {
        // A port pulled out under us throws on its Stop too: expected, not an error.
        if (!quiet && !current.failed) {
          console.error(`[usyn] MIDI clock out: send failed: ${errorText(err)}`)
        }
        current.failed = true
        return
      }
    }
  }

  const stopTick = (current: Target) => {
    current.stop?.()
    current.stop = null
  }

  /** Pump now; keep ticking while the clock runs or a Start has gone out, else go idle. */
  const pump = (current: Target) => {
    flush(current)
    if (detached || target !== current) return
    if (!current.planner.sounding && !opts.grid.get()?.running) {
      stopTick(current)
      return
    }
    if (!current.stop) current.stop = ticker.start(() => target === current && pump(current))
  }

  /** Give the output up: a Stop (if it had a Start) and no more pumping. */
  const retire = (current: Target) => {
    stopTick(current)
    current.planner.setEnabled(false)
    flush(current, true)
  }

  const wanted = (): string | null => {
    const choice = opts.selection.get()
    return typeof choice === 'string' && opts.source.get() === 'internal' ? choice : null
  }

  /** Round trips of the offset handshake once per spell of wanting; main answers each with the grid. */
  const handshake = () => {
    if (handshaking) return
    handshaking = true
    void (async () => {
      try {
        for (let i = 0; i < CLOCK_HANDSHAKES && wanted() !== null && !detached; i += 1) {
          await opts.handshake({ timeOrigin, now: now() })
        }
      } catch (err) {
        console.error(`[usyn] MIDI clock out: the clock handshake failed: ${errorText(err)}`)
        // Let the next change try again; main sends no grid until a handshake lands.
        handshaking = false
      }
    })()
  }

  const reconcile = () => {
    if (detached) return
    const choice = wanted()
    if (choice === null) handshaking = false
    else handshake()
    const port = choice === null ? undefined : connected().find((p) => p.id === choice)
    if (target && target.port !== port) {
      const old = target
      target = null
      retire(old)
    }
    if (!port) return
    if (!target) {
      const planner = new ClockOutPlanner()
      planner.setEnabled(true)
      target = { port, planner, stop: null, failed: false }
    }
    target.planner.setGrid(opts.grid.get())
    pump(target)
  }

  const reportOutputs = () => {
    opts.onOutputs?.(
      connected().map((port) => ({ id: port.id, name: port.name || UNNAMED_OUTPUT })),
    )
  }

  const onStateChange = () => {
    reportOutputs()
    reconcile()
  }

  const unsubscribes = [
    opts.selection.subscribe(reconcile),
    opts.source.subscribe(reconcile),
    opts.grid.subscribe(reconcile),
  ]
  opts.access.addEventListener('statechange', onStateChange)
  reportOutputs()
  reconcile()

  return {
    release() {
      if (!target) return
      const old = target
      target = null
      retire(old)
    },
    detach() {
      if (detached) return
      detached = true
      for (const unsubscribe of unsubscribes) unsubscribe()
      opts.access.removeEventListener('statechange', onStateChange)
      if (target) retire(target)
      target = null
      ticker.dispose()
    },
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
