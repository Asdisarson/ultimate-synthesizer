import {
  type ClockState,
  DEFAULT_MODULATION,
  DEFAULT_PERFORMANCE,
  defaultMixState,
  emptySeqSnapshot,
} from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import type { AppUiState, SequencedEvent, UiSnapshot } from '../../../shared/ipc-contract.js'
import { createMirrorStores, LOG_LINES, storesTarget } from './mirror.js'

/** The clock as a fresh main reports it (#55). */
const CLOCK: ClockState = {
  bpm: 120,
  source: 'internal',
  locked: true,
  running: true,
  sync: 'internal',
  beat: 0,
  beatAtMs: 0,
  beatsPerBar: 4,
}

const UP: AppUiState = {
  sessionState: 'ready',
  booted: true,
  masterVolumeDb: 0,
  masterMono: false,
  masterMonoNote: null,
  lastEval: null,
  activeEngine: 'subtractive',
  perform: { engine: 'subtractive', performance: DEFAULT_PERFORMANCE, transpose: 0 },
  clock: { bpm: 120, source: 'internal', locked: true, running: true, sync: 'internal' },
  mix: defaultMixState(),
  mod: DEFAULT_MODULATION,
}
const FRAME = { peaks: [0.5, 0.4], rms: [0.2, 0.1] }

function snapshot(overrides: Partial<UiSnapshot> = {}): UiSnapshot {
  return {
    seq: 3,
    state: UP,
    engine: { activeEngine: 'fm', params: {} } as never,
    voices: [],
    sequencer: emptySeqSnapshot(),
    status: null,
    postLog: ['booting', 'ready'],
    storage: null,
    deviceNotice: null,
    clock: CLOCK,
    ...overrides,
  }
}

function setup() {
  const stores = createMirrorStores()
  const target = storesTarget(stores)
  target.snapshot(snapshot())
  return { stores, target }
}

describe('storesTarget', () => {
  it('seeds every store from the snapshot: the instrument, and the post log as main holds it', () => {
    const { stores } = setup()
    expect(stores.instrument.getState().seq).toBe(3)
    expect(stores.instrument.getState().activeEngine).toBe('fm')
    expect(stores.log.getState()).toEqual(['booting', 'ready'])
  })

  it('keeps 20 Hz meter frames out of the instrument store: its subscribers never hear of them', () => {
    const { stores, target } = setup()
    const instrumentListener = vi.fn()
    stores.instrument.subscribe(instrumentListener)
    const before = stores.instrument.getState()

    target.event({ kind: 'meter', meter: FRAME, seq: 4 })
    target.event({ kind: 'meter', meter: { ...FRAME }, seq: 5 })

    expect(stores.meter.getState()).toEqual(FRAME)
    expect(stores.instrument.getState()).toBe(before)
    expect(instrumentListener).not.toHaveBeenCalled()
  })

  it('keeps scope frames in their own store: the instrument and meter stores never hear of them (#38)', () => {
    const { stores, target } = setup()
    const instrumentListener = vi.fn()
    const meterListener = vi.fn()
    stores.instrument.subscribe(instrumentListener)
    stores.meter.subscribe(meterListener)
    const before = stores.instrument.getState()
    const frame = { samples: new Float32Array([0.1, -0.1]), sampleRate: 48_000 }

    target.event({ kind: 'scope', frame, seq: 4 })

    expect(stores.scope.getState()).toBe(frame)
    expect(stores.instrument.getState()).toBe(before)
    expect(instrumentListener).not.toHaveBeenCalled()
    expect(meterListener).not.toHaveBeenCalled()
  })

  it('keeps the clock in its own store, from the snapshot and each clock event (#55)', () => {
    const { stores, target } = setup()
    expect(stores.clock.getState()).toEqual(CLOCK)
    const instrumentListener = vi.fn()
    stores.instrument.subscribe(instrumentListener)
    const beat = { ...CLOCK, source: 'midi', sync: 'locked', beat: 7, beatAtMs: 3500 } as const
    target.event({ kind: 'clock', clock: beat, seq: 4 })
    expect(stores.clock.getState()).toEqual(beat)
    expect(instrumentListener).not.toHaveBeenCalled()
  })

  it('drops the last scope frame when SC stops, from an event or a snapshot', () => {
    const { stores, target } = setup()
    const frame = { samples: new Float32Array(4), sampleRate: 48_000 }
    target.event({ kind: 'scope', frame, seq: 4 })
    target.event({ kind: 'state', state: { ...UP, sessionState: 'off', booted: false }, seq: 5 })
    expect(stores.scope.getState()).toBeNull()

    target.event({ kind: 'scope', frame, seq: 6 })
    target.snapshot(snapshot({ state: { ...UP, sessionState: 'off', booted: false } }))
    expect(stores.scope.getState()).toBeNull()
  })

  it('appends post lines to the log, and nothing else', () => {
    const { stores, target } = setup()
    const meterListener = vi.fn()
    stores.meter.subscribe(meterListener)
    target.event({ kind: 'post', line: 'hello', seq: 4 })
    expect(stores.log.getState()).toEqual(['booting', 'ready', 'hello'])
    expect(meterListener).not.toHaveBeenCalled()
  })

  it('holds the last LOG_LINES lines, dropping the oldest (a ring)', () => {
    const stores = createMirrorStores()
    const target = storesTarget(stores)
    const seeded = Array.from({ length: LOG_LINES + 5 }, (_, i) => `seed ${i}`)
    target.snapshot(snapshot({ postLog: seeded }))
    expect(stores.log.getState()).toHaveLength(LOG_LINES)
    expect(stores.log.getState()[0]).toBe('seed 5')

    target.event({ kind: 'post', line: 'new', seq: 4 })
    const lines = stores.log.getState()
    expect(lines).toHaveLength(LOG_LINES)
    expect(lines[0]).toBe('seed 6')
    expect(lines.at(-1)).toBe('new')
    expect(LOG_LINES).toBe(1000)
  })

  it("keeps main's MIDI clock out grid in its own store, off the instrument and the clock (#134)", () => {
    const { stores, target } = setup()
    const clockListener = vi.fn()
    const instrumentListener = vi.fn()
    stores.clock.subscribe(clockListener)
    stores.instrument.subscribe(instrumentListener)
    expect(stores.clockOut.getState()).toBeNull()
    const grid = { running: true, bpm: 100, anchorMs: 1_000, anchorBeat: 0, epoch: 0 }
    target.event({ kind: 'clockOut', grid, seq: 4 })
    expect(stores.clockOut.getState()).toEqual(grid)
    expect(clockListener).not.toHaveBeenCalled()
    expect(instrumentListener).not.toHaveBeenCalled()
  })

  it('clears the meters when SC goes down — no more frames will come to replace the last', () => {
    const { stores, target } = setup()
    target.event({ kind: 'meter', meter: FRAME, seq: 4 })
    target.event({ kind: 'state', state: { ...UP, masterVolumeDb: -6 }, seq: 5 })
    expect(stores.meter.getState()).toEqual(FRAME)
    target.event({ kind: 'state', state: { ...UP, sessionState: 'off', booted: false }, seq: 6 })
    expect(stores.meter.getState()).toBeNull()
  })

  it('starts with no meters from a snapshot taken while SC is off', () => {
    const stores = createMirrorStores()
    stores.meter.set(FRAME)
    storesTarget(stores).snapshot(snapshot({ state: { ...UP, booted: false } }))
    expect(stores.meter.getState()).toBeNull()
  })

  it('counts the error lines posted since the window loaded — the snapshot’s are already seen (a reload never re-badges them) — however the ring rotates', () => {
    const stores = createMirrorStores()
    const target = storesTarget(stores)
    target.snapshot(snapshot({ postLog: ['booting', 'ERROR: early', 'ready'] }))
    expect(stores.errors.getState()).toBe(0)
    // The log still shows them.
    expect(stores.log.getState()).toContain('ERROR: early')

    const listener = vi.fn()
    stores.errors.subscribe(listener)
    let seq = 4
    target.event({ kind: 'post', line: 'fine', seq: seq++ })
    expect(listener).not.toHaveBeenCalled()
    target.event({ kind: 'post', line: '[usyn] boot failed: x', seq: seq++ })
    // Past the ring's size: the count keeps climbing while the oldest lines go.
    for (let i = 0; i < LOG_LINES; i += 1) {
      target.event({ kind: 'post', line: `ERROR: ${i}`, seq: seq++ })
    }
    expect(stores.errors.getState()).toBe(1 + LOG_LINES)
  })

  it("counts a failed eval's report (main posts it: a runtime error in an eval reaches sclang's post stream as no ERROR line) — #33", () => {
    const { stores, target } = setup()
    target.event({
      kind: 'post',
      line: "[usyn] eval failed: Message 'foo' not understood.",
      seq: 4,
    })
    expect(stores.errors.getState()).toBe(1)
    expect(stores.log.getState().at(-1)).toBe("[usyn] eval failed: Message 'foo' not understood.")
  })

  it('hands every other event to the instrument reducer', () => {
    const { stores, target } = setup()
    const events: SequencedEvent[] = [
      { kind: 'voices', voices: [], seq: 4 },
      { kind: 'state', state: { ...UP, activeEngine: 'granular' }, seq: 5 },
    ]
    for (const event of events) target.event(event)
    expect(stores.instrument.getState().seq).toBe(5)
    expect(stores.instrument.getState().activeEngine).toBe('granular')
  })
})
