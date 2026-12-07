import {
  type ClockFollowUpdate,
  type ClockHandshake,
  type ClockSource,
  MIN_LOCK_TICKS,
  MidiClockFollower,
  tickMs,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  attachMidiClock,
  CLOCK_HANDSHAKES,
  CLOCK_SEND_INTERVAL_MS,
  type MidiClockOptions,
} from './midi-clock.js'
import type { MidiAccessLike, MidiPortLike } from './web-midi.js'

type ClockEvent = { readonly data: ArrayLike<number> | null; readonly timeStamp?: number }
type Listener = (event: ClockEvent) => void

/** A Web MIDI input whose messages the test sends, with the stamps it says. */
function fakePort(id: string) {
  const listeners = new Set<Listener>()
  const port: MidiPortLike = {
    id,
    name: id,
    type: 'input',
    state: 'connected',
    addEventListener: (_type, listener) => listeners.add(listener as Listener),
    removeEventListener: (_type, listener) => listeners.delete(listener as Listener),
  }
  return {
    port,
    listeners,
    send(bytes: number[], timeStamp?: number) {
      for (const listener of [...listeners]) listener({ data: bytes, timeStamp })
    },
  }
}

/**
 * The page's time base and timers, driven by hand. `earlyMs`: every timer
 * fires that much before its delay is up, as a real one may (clamped at 0).
 */
function fakeTime(start = 5_000, earlyMs = 0) {
  let now = start
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++
        timers.set(id, { at: now + Math.max(0, ms - earlyMs), fn })
        return id
      },
      clearTimeout: (handle: unknown) => {
        timers.delete(handle as number)
      },
    },
    pending: () => timers.size,
    advanceTo(to: number) {
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= to)
          .sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].fn()
      }
      now = Math.max(now, to)
    },
  }
}

function watchable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listeners,
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(
  opts: { source?: ClockSource; selected?: string | null; ports?: string[]; earlyMs?: number } = {},
) {
  const ports = (opts.ports ?? ['iac']).map(fakePort)
  const stateListeners = new Set<(event: { readonly port: MidiPortLike | null }) => void>()
  const access: MidiAccessLike = {
    inputs: { values: () => ports.map((p) => p.port).values() },
    addEventListener: (_type, listener) => stateListeners.add(listener),
    removeEventListener: (_type, listener) => stateListeners.delete(listener),
  }
  const time = fakeTime(5_000, opts.earlyMs)
  const source = watchable<ClockSource | undefined>(opts.source ?? 'internal')
  const selection = watchable<string | null | undefined>(
    opts.selected === undefined ? null : opts.selected,
  )
  const handshakes: ClockHandshake[] = []
  const follows: ClockFollowUpdate[] = []
  const options: MidiClockOptions = {
    access,
    selection,
    source,
    send: {
      handshake: async (page) => {
        handshakes.push(page)
      },
      follow: (update) => {
        follows.push(update)
      },
    },
    now: time.now,
    timeOrigin: 1.7e12,
    timers: time.timers,
  }
  const clock = attachMidiClock(options)
  return { ports, time, source, selection, handshakes, follows, clock, stateListeners }
}

/** Ticks at `bpm` on `port`, `count` of them from `fromMs`, each at its own time. */
function playTicks(
  ctx: ReturnType<typeof setup>,
  bpm: number,
  count: number,
  fromMs: number,
  port = 0,
): number {
  let at = fromMs
  for (let i = 0; i < count; i += 1) {
    at = fromMs + i * tickMs(bpm)
    ctx.time.advanceTo(at)
    ctx.ports[port]?.send([0xf8], at)
  }
  return at
}

describe('attachMidiClock', () => {
  it('sends main nothing at all while the clock source is internal — clock bytes or not', async () => {
    const ctx = setup({ source: 'internal' })
    await settle()
    ctx.ports[0]?.send([0xfa], 5_000)
    playTicks(ctx, 120, 48, 5_001)
    ctx.ports[0]?.send([0xfc], 6_100)
    ctx.time.advanceTo(10_000)
    expect(ctx.handshakes).toEqual([])
    expect(ctx.follows).toEqual([])
    // It doesn't even listen: no clock listener on the input.
    expect(ctx.ports[0]?.listeners.size).toBe(0)
  })

  it('never follows an input the clock out sends to (#134), and follows the others', async () => {
    const ignored = new Set(['clock-in-0'])
    const changed = new Set<() => void>()
    const ports = [fakePort('clock-in-0'), fakePort('other')]
    const time = fakeTime(5_000)
    const follows: ClockFollowUpdate[] = []
    attachMidiClock({
      access: {
        inputs: { values: () => ports.map((p) => p.port).values() },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      selection: watchable<string | null | undefined>(null),
      source: watchable<ClockSource | undefined>('midi'),
      send: { handshake: async () => {}, follow: (u) => follows.push(u) },
      now: time.now,
      timeOrigin: 1.7e12,
      timers: time.timers,
      ignoreInput: (port) => ignored.has(port.id),
      ignoreChanged: (listener) => {
        changed.add(listener)
        return () => changed.delete(listener)
      },
    })
    await settle()
    expect(ports[0]?.listeners.size).toBe(0)
    expect(ports[1]?.listeners.size).toBe(1)
    // The choice moves to the other input: the first is followed, the second let go.
    ignored.clear()
    ignored.add('other')
    for (const listener of changed) listener()
    expect(ports[0]?.listeners.size).toBe(1)
    expect(ports[1]?.listeners.size).toBe(0)
  })

  it('on midi: handshakes first (timeOrigin + now), then follows the ticks', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    expect(ctx.handshakes).toHaveLength(CLOCK_HANDSHAKES)
    expect(ctx.handshakes[0]).toEqual({ timeOrigin: 1.7e12, now: 5_000 })
    playTicks(ctx, 120, MIN_LOCK_TICKS, 5_010)
    const locked = ctx.follows.find((update) => update.sync === 'locked')
    expect(locked?.bpm).toBeCloseTo(120, 6)
    expect(locked?.phaseAtMs).toBeCloseTo(5_010, 6)
    expect(locked?.running).toBe(true)
  })

  it('waits for the source to be known and the input choice to load', async () => {
    const ctx = setup({ source: undefined })
    await settle()
    expect(ctx.handshakes).toEqual([])
    ctx.selection.set(undefined)
    ctx.source.set('midi')
    await settle()
    expect(ctx.handshakes).toEqual([])
    ctx.selection.set(null)
    await settle()
    expect(ctx.handshakes).toHaveLength(CLOCK_HANDSHAKES)
  })

  it('stops listening and sending the moment the source goes back to internal', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    playTicks(ctx, 120, MIN_LOCK_TICKS, 5_010)
    ctx.source.set('internal')
    const sent = ctx.follows.length
    playTicks(ctx, 130, 48, 6_000)
    ctx.time.advanceTo(9_000)
    expect(ctx.follows).toHaveLength(sent)
    expect(ctx.ports[0]?.listeners.size).toBe(0)
    expect(ctx.time.pending()).toBe(0)
  })

  it('a new midi spell handshakes again and follows from scratch', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    playTicks(ctx, 120, MIN_LOCK_TICKS, 5_010)
    ctx.source.set('internal')
    ctx.source.set('midi')
    await settle()
    expect(ctx.handshakes).toHaveLength(2 * CLOCK_HANDSHAKES)
    const before = ctx.follows.length
    playTicks(ctx, 100, MIN_LOCK_TICKS, 8_000)
    expect(ctx.follows.slice(before).find((u) => u.sync === 'locked')?.bpm).toBeCloseTo(100, 6)
  })

  it('sends Stop at once, and Start / Continue on their tick — never held back by the rate limit', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    const last = playTicks(ctx, 120, 24, 5_010)
    const step = tickMs(120)
    ctx.time.advanceTo(last + 1)
    ctx.ports[0]?.send([0xfc], last + 1)
    expect(ctx.follows.at(-1)?.running).toBe(false)
    ctx.ports[0]?.send([0xfa], last + 2)
    ctx.ports[0]?.send([0xf8], last + step)
    expect(ctx.follows.at(-1)).toMatchObject({ running: true })
    expect(ctx.follows.at(-1)?.phaseAtMs).toBeCloseTo(last + step, 6)
    ctx.ports[0]?.send([0xfc], last + step + 1)
    ctx.ports[0]?.send([0xfb], last + step + 2)
    ctx.ports[0]?.send([0xf8], last + 2 * step)
    expect(ctx.follows.slice(-2).map((u) => u.running)).toEqual([false, true])
    expect(ctx.follows.at(-1)?.phaseAtMs).toBeCloseTo(last + 2 * step, 6)
  })

  it('Start: the update that says running already carries beat 0 on its tick, with no time passing', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    const last = playTicks(ctx, 120, 24, 5_010)
    ctx.ports[0]?.send([0xfc], last + 1)
    const before = ctx.follows.length
    ctx.ports[0]?.send([0xfa], last + 5)
    const next = last + tickMs(120)
    ctx.ports[0]?.send([0xf8], next)
    const since = ctx.follows.slice(before)
    // Nothing ever said running on the old grid.
    for (const update of since.filter((u) => u.running)) {
      expect(update.phaseAtMs).toBeCloseTo(next, 6)
    }
    expect(since.at(-1)).toMatchObject({ running: true })
  })

  it('a Start while running moves beat 0 at once on its tick, not after the rate limit', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    // A ramp: every tick refines the fit, so a refinement has just gone out.
    let last = 5_010
    for (let i = 0; i < 40; i += 1) {
      last += tickMs(120 + i * 0.2)
      ctx.time.advanceTo(last)
      ctx.ports[0]?.send([0xf8], last)
    }
    ctx.ports[0]?.send([0xfa], last + 3)
    const next = last + tickMs(128)
    ctx.ports[0]?.send([0xf8], next)
    // On the fitted line through a ramp: within a few ms of the tick, not the old beat 0.
    expect(Math.abs((ctx.follows.at(-1)?.phaseAtMs as number) - next)).toBeLessThan(5)
  })

  it('rate-limits tempo and phase refinements to one per CLOCK_SEND_INTERVAL_MS (about 10 Hz)', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    // A slow ramp: every tick moves the fit, for 2 s.
    let at = 5_010
    for (let i = 0; i < 200; i += 1) {
      at += tickMs(120 + i * 0.1)
      ctx.time.advanceTo(at)
      ctx.ports[0]?.send([0xf8], at)
    }
    ctx.time.advanceTo(at + 50)
    const refinements = ctx.follows.filter((u) => u.sync === 'locked')
    const span = at - 5_010
    expect(CLOCK_SEND_INTERVAL_MS).toBe(100)
    expect(refinements.length).toBeLessThanOrEqual(Math.ceil(span / CLOCK_SEND_INTERVAL_MS) + 2)
    expect(refinements.length).toBeGreaterThan(5)
    // The last word is the latest fit: the trailing send isn't dropped.
    expect(refinements.at(-1)?.bpm).toBeGreaterThan(135)
  })

  it('a refinement held back by the rate limit still goes out, at the end of its interval', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    const twin = new MidiClockFollower()
    let at = 5_010
    for (let i = 0; i < 40; i += 1) {
      at += tickMs(120 + i * 0.2)
      ctx.time.advanceTo(at)
      ctx.ports[0]?.send([0xf8], at)
      twin.tick(at)
    }
    const sent = ctx.follows.length
    // Before the 100 ms loss timeout: only the held-back refinement can arrive.
    ctx.time.advanceTo(at + CLOCK_SEND_INTERVAL_MS - 1)
    expect(ctx.follows.length).toBe(sent + 1)
    expect(ctx.follows.at(-1)?.sync).toBe('locked')
    expect(ctx.follows.at(-1)?.bpm).toBeCloseTo(twin.state().bpm as number, 9)
  })

  it('sends nothing more while a steady clock changes nothing', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    playTicks(ctx, 120, 48, 5_010)
    const sent = ctx.follows.length
    playTicks(ctx, 120, 96, 5_010 + 48 * tickMs(120))
    expect(ctx.follows).toHaveLength(sent)
  })

  it('declares the clock lost after max(100 ms, 2.5 ticks) of silence, then re-locks', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    const last = playTicks(ctx, 120, 24, 5_010)
    ctx.time.advanceTo(last + 99)
    expect(ctx.follows.at(-1)?.sync).toBe('locked')
    ctx.time.advanceTo(last + 101)
    expect(ctx.follows.at(-1)).toMatchObject({ sync: 'lost', running: true })
    expect(ctx.follows.at(-1)?.bpm).toBeCloseTo(120, 6)
    playTicks(ctx, 120, MIN_LOCK_TICKS, last + 40 * tickMs(120))
    expect(ctx.follows.at(-1)?.sync).toBe('locked')
  })

  it('a loss timer that fires early waits out the rest of the deadline, then declares the clock lost', async () => {
    const ctx = setup({ source: 'midi', earlyMs: 0.5 })
    await settle()
    const last = playTicks(ctx, 120, 24, 5_010)
    // The 100 ms timer fires at last + 99.5: before the deadline, nothing is lost yet.
    ctx.time.advanceTo(last + 99.75)
    expect(ctx.follows.at(-1)?.sync).toBe('locked')
    expect(ctx.time.pending()).toBeGreaterThan(0)
    ctx.time.advanceTo(last + 101)
    expect(ctx.follows.at(-1)).toMatchObject({ sync: 'lost', running: true })
  })

  it('stamps a tick with event.timeStamp, or now when the event has none', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    for (let i = 0; i < MIN_LOCK_TICKS; i += 1) {
      ctx.time.advanceTo(5_100 + i * 20)
      // A real stamp of 0 means "none" in Chromium, like a missing one.
      ctx.ports[0]?.send([0xf8], i % 2 ? undefined : 0)
    }
    expect(ctx.follows.at(-1)?.bpm).toBeCloseTo(125, 6)
  })

  it('reads clock from the chosen input only', async () => {
    const ctx = setup({ source: 'midi', selected: 'b', ports: ['a', 'b'] })
    await settle()
    expect(ctx.ports[0]?.listeners.size).toBe(0)
    playTicks(ctx, 90, MIN_LOCK_TICKS, 5_010, 1)
    expect(ctx.follows.at(-1)?.bpm).toBeCloseTo(90, 6)
  })

  it('with no input chosen, follows the first that ticks and ignores the others until it is lost', async () => {
    const ctx = setup({ source: 'midi', selected: null, ports: ['a', 'b'] })
    await settle()
    let at = 5_010
    for (let i = 0; i < 24; i += 1) {
      ctx.time.advanceTo(at)
      ctx.ports[0]?.send([0xf8], at)
      // A second master at another tempo, interleaved: never mixed into the fit.
      ctx.ports[1]?.send([0xf8], at + 3 + i * 0.4)
      at += tickMs(120)
    }
    expect(ctx.follows.at(-1)?.bpm).toBeCloseTo(120, 6)
    // `a` stops: lost; then `b`'s ticks are followed.
    ctx.time.advanceTo(at + 150)
    expect(ctx.follows.at(-1)?.sync).toBe('lost')
    playTicks(ctx, 150, MIN_LOCK_TICKS, at + 200, 1)
    expect(ctx.follows.at(-1)).toMatchObject({ sync: 'locked' })
    expect(ctx.follows.at(-1)?.bpm).toBeCloseTo(150, 6)
  })

  it('ignores every other message (notes, active sensing, song position)', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    ctx.ports[0]?.send([0x90, 60, 100], 5_010)
    ctx.ports[0]?.send([0xfe], 5_011)
    ctx.ports[0]?.send([0xf2, 0, 0], 5_012)
    ctx.ports[0]?.send([], 5_013)
    expect(ctx.follows).toEqual([])
  })

  it('detach removes every listener and timer and sends nothing after', async () => {
    const ctx = setup({ source: 'midi' })
    await settle()
    playTicks(ctx, 120, 24, 5_010)
    ctx.clock.detach()
    expect(ctx.ports[0]?.listeners.size).toBe(0)
    expect(ctx.stateListeners.size).toBe(0)
    expect(ctx.source.listeners.size).toBe(0)
    expect(ctx.selection.listeners.size).toBe(0)
    expect(ctx.time.pending()).toBe(0)
  })
})
