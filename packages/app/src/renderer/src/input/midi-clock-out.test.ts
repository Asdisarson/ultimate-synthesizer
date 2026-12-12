import {
  CLOCK_OUT_HORIZON_MS,
  CLOCK_OUT_PUMP_MS,
  type ClockHandshake,
  type ClockOutGrid,
  type ClockSource,
} from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { attachMidiClockOut, type MidiClockOutOptions } from './midi-clock-out.js'
import type { MidiAccessLike, MidiDevice, MidiOutputLike, MidiPortLike } from './web-midi.js'

const CLOCK = 0xf8
const START = 0xfa
const STOP = 0xfc

interface Sent {
  readonly status: number
  readonly at: number | undefined
  readonly sentAt: number
}

/** A Web MIDI output that records what is sent, and when (the page's time) it was sent. */
function fakeOutput(id: string, now: () => number) {
  const sent: Sent[] = []
  const state = { value: 'connected', failing: false }
  const port: MidiOutputLike = {
    id,
    name: id,
    type: 'output',
    get state() {
      return state.value
    },
    send(data, timestamp) {
      if (state.failing) throw new Error('InvalidStateError')
      sent.push({ status: data[0] ?? -1, at: timestamp, sentAt: now() })
    },
  }
  return { port, sent, state }
}

function fakeTime(start = 5_000) {
  let now = start
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++
        timers.set(id, { at: now + Math.max(0, ms), fn })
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

const grid = (over: Partial<ClockOutGrid> = {}): ClockOutGrid => ({
  running: true,
  bpm: 120,
  anchorMs: 5_000,
  anchorBeat: 0,
  epoch: 0,
  ...over,
})

function setup(
  opts: {
    source?: ClockSource
    selected?: string | null | undefined
    outputs?: string[]
    grid?: ClockOutGrid | null
    /** Called at the start of each handshake; throw to fail it. */
    onHandshake?: () => void
  } = {},
) {
  const time = fakeTime(5_000)
  const outs = (opts.outputs ?? ['iac']).map((id) => fakeOutput(id, time.now))
  const stateListeners = new Set<(event: { readonly port: MidiPortLike | null }) => void>()
  const access: MidiAccessLike = {
    inputs: { values: () => [].values() },
    outputs: { values: () => outs.map((o) => o.port).values() },
    addEventListener: (_type, listener) => stateListeners.add(listener),
    removeEventListener: (_type, listener) => stateListeners.delete(listener),
  }
  const source = watchable<ClockSource | undefined>(opts.source ?? 'internal')
  const selection = watchable<string | null | undefined>('selected' in opts ? opts.selected : 'iac')
  const grids = watchable<ClockOutGrid | null>(opts.grid === undefined ? grid() : opts.grid)
  const handshakes: ClockHandshake[] = []
  const lists: (readonly MidiDevice[])[] = []
  const options: MidiClockOutOptions = {
    access,
    selection,
    source,
    grid: grids,
    handshake: async (page) => {
      handshakes.push(page)
      opts.onHandshake?.()
    },
    onOutputs: (list) => lists.push(list),
    now: time.now,
    timeOrigin: 1.7e12,
    ticker: {
      start(onTick) {
        let handle: unknown = null
        const loop = () => {
          handle = time.timers.setTimeout(() => {
            onTick()
            loop()
          }, CLOCK_OUT_PUMP_MS)
        }
        loop()
        return () => time.timers.clearTimeout(handle)
      },
      dispose() {},
    },
  }
  const out = attachMidiClockOut(options)
  const change = () => {
    for (const listener of [...stateListeners]) listener({ port: null })
  }
  return { time, outs, source, selection, grids, handshakes, lists, out, change }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('attachMidiClockOut', () => {
  it('sends nothing with no output chosen (the default), however the clock runs', async () => {
    const { time, outs } = setup({ selected: null })
    await settle()
    time.advanceTo(8_000)
    expect(outs[0]?.sent).toEqual([])
    expect(time.pending()).toBe(0)
  })

  it('sends nothing before the saved choice is known', async () => {
    const { time, outs, handshakes } = setup({ selected: undefined })
    await settle()
    time.advanceTo(8_000)
    expect(outs[0]?.sent).toEqual([])
    expect(handshakes).toEqual([])
  })

  it('handshakes the page clock once an output is chosen on the internal source', async () => {
    const { handshakes } = setup()
    await settle()
    expect(handshakes.length).toBeGreaterThanOrEqual(1)
    expect(handshakes[0]).toMatchObject({ timeOrigin: 1.7e12 })
  })

  it('tries the handshake again on the next change after one failed', async () => {
    let failing = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { handshakes, grids } = setup({
        onHandshake: () => {
          if (failing) throw new Error('ipc down')
        },
      })
      await settle()
      const afterFailure = handshakes.length
      expect(afterFailure).toBe(1)
      failing = false
      grids.set(grid({ epoch: 1 }))
      await settle()
      expect(handshakes.length).toBeGreaterThan(afterFailure)
    } finally {
      errors.mockRestore()
    }
  })

  it('queues a Start and pulses with page-time stamps no further than the horizon ahead', async () => {
    const { time, outs } = setup()
    await settle()
    time.advanceTo(5_700)
    const sent = outs[0]?.sent ?? []
    expect(sent[0]?.status).toBe(START)
    for (const message of sent) {
      expect(message.at).toBeLessThanOrEqual(message.sentAt + CLOCK_OUT_HORIZON_MS)
    }
    // The first whole beat after 5 000 + a pulse: beat 0 is at 5 000, now 5 000 -> Start now.
    expect(sent[0]?.at).toBeCloseTo(5_000, 6)
    const pulses = sent.filter((m) => m.status === CLOCK)
    pulses.forEach((pulse, i) => {
      expect(pulse.at).toBeCloseTo(5_000 + i * (500 / 24), 6)
    })
    expect(pulses.length).toBeGreaterThan(24)
  })

  it('pumps every CLOCK_OUT_PUMP_MS while it runs, and not at all when the clock is stopped', async () => {
    const { time, grids } = setup()
    await settle()
    expect(time.pending()).toBe(1)
    grids.set(grid({ running: false }))
    time.advanceTo(5_000 + CLOCK_OUT_PUMP_MS * 3)
    expect(time.pending()).toBe(0)
  })

  it('sends Stop when the clock source leaves internal, and no pulse after it', async () => {
    const { time, outs, source } = setup()
    await settle()
    time.advanceTo(5_300)
    source.set('midi')
    const sent = outs[0]?.sent ?? []
    const stop = sent.at(-1)
    expect(stop?.status).toBe(STOP)
    const lastPulseAt = sent.filter((m) => m.status === CLOCK).at(-1)?.at ?? 0
    expect(stop?.at).toBeGreaterThan(lastPulseAt)
    const count = sent.length
    time.advanceTo(6_500)
    expect(outs[0]?.sent.length).toBe(count)
  })

  it("sends Stop when main's grid stops running", async () => {
    const { time, outs, grids } = setup()
    await settle()
    time.advanceTo(5_300)
    grids.set(grid({ running: false }))
    expect(outs[0]?.sent.at(-1)?.status).toBe(STOP)
  })

  it('follows a tempo change from the new grid without a second Start', async () => {
    const { time, outs, grids } = setup()
    await settle()
    time.advanceTo(5_500)
    grids.set(grid({ anchorMs: 5_500, anchorBeat: 1, bpm: 60 }))
    time.advanceTo(7_000)
    const sent = outs[0]?.sent ?? []
    expect(sent.filter((m) => m.status === START)).toHaveLength(1)
    const pulses = sent.filter((m) => m.status === CLOCK)
    const last = pulses.slice(-2)
    expect((last[1]?.at ?? 0) - (last[0]?.at ?? 0)).toBeCloseTo(1_000 / 24, 6)
  })

  it('stops the old output and starts the new one when the choice changes', async () => {
    const { time, outs, selection } = setup({ outputs: ['a', 'b'], selected: 'a' })
    await settle()
    time.advanceTo(5_300)
    selection.set('b')
    expect(outs[0]?.sent.at(-1)?.status).toBe(STOP)
    expect(outs[1]?.sent ?? []).toEqual([])
    time.advanceTo(6_200)
    expect(outs[1]?.sent[0]?.status).toBe(START)
    const aCount = outs[0]?.sent.length
    time.advanceTo(7_000)
    expect(outs[0]?.sent.length).toBe(aCount)
  })

  it('stops sending when the choice goes back to off', async () => {
    const { time, outs, selection } = setup()
    await settle()
    time.advanceTo(5_300)
    selection.set(null)
    expect(outs[0]?.sent.at(-1)?.status).toBe(STOP)
    expect(time.pending()).toBe(0)
  })

  it('stops quietly when the output disappears, keeps the choice, and starts again when it returns', async () => {
    const { time, outs, selection, change } = setup()
    await settle()
    time.advanceTo(5_300)
    const out = outs[0]
    if (!out) throw new Error('no output')
    out.state.value = 'disconnected'
    out.state.failing = true
    change()
    expect(selection.get()).toBe('iac')
    const count = out.sent.length
    time.advanceTo(6_000)
    expect(out.sent.length).toBe(count)
    out.state.value = 'connected'
    out.state.failing = false
    change()
    time.advanceTo(7_200)
    expect(out.sent.slice(count)[0]?.status).toBe(START)
  })

  it('reports the connected outputs for the picker, at attach and on a change', async () => {
    const { lists, outs, change } = setup({ outputs: ['a', 'b'] })
    await settle()
    expect(lists.at(-1)).toEqual([
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
    ])
    const b = outs[1]
    if (!b) throw new Error('no output')
    b.state.value = 'disconnected'
    change()
    expect(lists.at(-1)).toEqual([{ id: 'a', name: 'a' }])
  })

  it('a send that throws never stops the pump', async () => {
    const { time, outs } = setup()
    await settle()
    const out = outs[0]
    if (!out) throw new Error('no output')
    time.advanceTo(5_100)
    out.state.failing = true
    time.advanceTo(5_300)
    out.state.failing = false
    const before = out.sent.length
    time.advanceTo(5_700)
    expect(out.sent.length).toBeGreaterThan(before)
  })

  it('release (pagehide) sends Stop at once, after the last queued pulse, and leaves no tick', async () => {
    const { time, outs, out } = setup()
    await settle()
    time.advanceTo(5_300)
    const sent = outs[0]?.sent ?? []
    const lastPulseAt = sent.filter((m) => m.status === CLOCK).at(-1)?.at ?? 0
    out.release()
    const stop = outs[0]?.sent.at(-1)
    expect(stop?.status).toBe(STOP)
    expect(stop?.at).toBeGreaterThan(lastPulseAt)
    expect(stop?.sentAt).toBe(5_300)
    const count = outs[0]?.sent.length
    time.advanceTo(6_000)
    expect(outs[0]?.sent.length).toBe(count)
  })

  it('release with nothing sounding sends nothing', async () => {
    const { outs, out } = setup({ selected: null })
    out.release()
    expect(outs[0]?.sent).toEqual([])
  })

  it('does not log a Stop that an unplugged port refuses, and logs a failing pump once', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args)
    })
    const { time, outs, out } = setup()
    await settle()
    time.advanceTo(5_300)
    const port = outs[0]
    if (!port) throw new Error('no output')
    port.state.failing = true
    time.advanceTo(5_600)
    expect(errors).toHaveLength(1)
    out.release()
    expect(errors).toHaveLength(1)
    spy.mockRestore()
  })

  it('detach sends Stop and leaves no timer', async () => {
    const { time, outs, out } = setup()
    await settle()
    time.advanceTo(5_300)
    out.detach()
    expect(outs[0]?.sent.at(-1)?.status).toBe(STOP)
    expect(time.pending()).toBe(0)
  })
})
