import { EngineRack, type RackState, type RackVoice } from '@usyn/sc-core'
import {
  type ClockState,
  DEFAULT_MODULATION,
  DEFAULT_PERFORMANCE,
  defaultMixState,
  ENGINE_IDS,
  emptySeqSnapshot,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import type {
  AppUiState,
  IpcEvent,
  SequencedEvent,
  UiSnapshot,
} from '../../../shared/ipc-contract.js'
import {
  applyEvent,
  applySnapshot,
  arpStepSelector,
  editParam,
  engineParamsSelector,
  INITIAL_INSTRUMENT_STATE,
  type InstrumentState,
  keyboardNotesSelector,
  ownOrigin,
  paramKey,
  paramsFailed,
  paramsSent,
  releaseParam,
  ringingEnginesSelector,
  selectActiveEngine,
  selectApp,
  selectDeviceNotice,
  selectMod,
  selectParam,
  selectPerform,
  selectStorage,
  voiceCountsSelector,
} from './instrument.js'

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

/** The rack state main sends, from a real rack (every engine, every param), as a structured clone. */
function rackState(change?: (state: RackState) => void): RackState {
  const rack = new EngineRack()
  const { voices: _voices, ...state } = rack.snapshot()
  rack.dispose()
  const clone = structuredClone(state) as RackState
  change?.(clone as never)
  return clone
}

const APP: AppUiState = {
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

const STATUS = {
  numUGens: 10,
  numSynths: 2,
  numGroups: 9,
  numSynthDefs: 12,
  avgCpu: 1.5,
  peakCpu: 2,
  sampleRate: 48_000,
  actualSampleRate: 48_000,
}

const VOICE: RackVoice = {
  engine: 'subtractive',
  nodeId: 1_500_000_001,
  source: 'typing',
  note: 60,
  state: 'held',
}

function snapshot(seq: number, overrides: Partial<UiSnapshot> = {}): UiSnapshot {
  return {
    seq,
    state: APP,
    engine: rackState(),
    voices: [],
    sequencer: emptySeqSnapshot(),
    status: STATUS,
    postLog: [],
    storage: null,
    deviceNotice: null,
    clock: CLOCK,
    ...overrides,
  }
}

/** Synced at `seq` from a default snapshot. */
function synced(seq = 10, overrides: Partial<UiSnapshot> = {}): InstrumentState {
  return applySnapshot(INITIAL_INSTRUMENT_STATE, snapshot(seq, overrides))
}

function at(seq: number, event: IpcEvent): SequencedEvent {
  return { ...event, seq }
}

/** Apply events in order, numbering them from `from`. */
function applyAll(state: InstrumentState, events: IpcEvent[], from: number): InstrumentState {
  return events.reduce((s, event, i) => applyEvent(s, at(from + i, event)), state)
}

const cutoffIs = (value: number): IpcEvent => ({
  kind: 'engine',
  state: rackState((state) => {
    ;(state.params.subtractive as Record<string, number>).cutoff = value
  }),
})
const uiEcho = (cutoff: number): IpcEvent => ({
  kind: 'params',
  engine: 'subtractive',
  params: { cutoff },
  origin: 'ui',
})
const cutoff = (state: InstrumentState) => selectParam(state, 'subtractive', 'cutoff')

describe('applySnapshot', () => {
  it("takes main's app state, rack, voices and status, at the snapshot's seq", () => {
    const engine = rackState((state) => {
      ;(state as { activeEngine: string }).activeEngine = 'fm'
    })
    const state = synced(7, { engine, voices: [VOICE] })

    expect(state.seq).toBe(7)
    expect(state.app).toEqual(APP)
    expect(state.rack).toEqual(engine)
    expect(state.voices).toEqual([VOICE])
    expect(state.status).toEqual(STATUS)
    // The rack's own report: what typing, MIDI and the MCP play now.
    expect(selectActiveEngine(state)).toBe('fm')
  })

  it('shows no server status while SC is off', () => {
    const state = synced(3, { state: { ...APP, sessionState: 'off', booted: false } })
    expect(state.status).toBeNull()
  })

  it('takes the storage notice: none while saving works, main’s reason when it does not (#41)', () => {
    expect(selectStorage(INITIAL_INSTRUMENT_STATE)).toBeNull()
    expect(selectStorage(synced(2))).toBeNull()
    const storage = { kind: 'memory', detail: 'could not open' } as const
    expect(selectStorage(synced(2, { storage }))).toEqual(storage)
  })

  it('a storage event puts the notice up after the snapshot (a save failed since launch)', () => {
    const storage = { kind: 'unsaved', detail: 'A save failed' } as const
    const state = applyEvent(synced(2), { seq: 3, kind: 'storage', storage })
    expect(selectStorage(state)).toEqual(storage)
  })

  it('a storage event with no notice takes it down: a later save landed (#41 review)', () => {
    const storage = { kind: 'unsaved', detail: 'A save failed' } as const
    const failed = applyEvent(synced(2), { seq: 3, kind: 'storage', storage })
    expect(selectStorage(applyEvent(failed, { seq: 4, kind: 'storage', storage: null }))).toBeNull()
  })

  it('takes the device notice from the snapshot: a prompt up before this window loaded (#65)', () => {
    expect(selectDeviceNotice(INITIAL_INSTRUMENT_STATE)).toBeNull()
    expect(selectDeviceNotice(synced(2))).toBeNull()
    const deviceNotice = {
      kind: 'missingAtBoot',
      device: 'BlackHole 16ch',
      reason: 'missing',
      fallback: 'MacBook Pro Speakers',
    } as const
    expect(selectDeviceNotice(synced(2, { deviceNotice }))).toEqual(deviceNotice)
  })

  it('a deviceNotice event puts the notice up, and one with none takes it down (#65)', () => {
    const deviceNotice = { kind: 'disconnected', device: 'BlackHole 16ch' } as const
    const up = applyEvent(synced(2), { seq: 3, kind: 'deviceNotice', deviceNotice })
    expect(selectDeviceNotice(up)).toEqual(deviceNotice)
    const down = applyEvent(up, { seq: 4, kind: 'deviceNotice', deviceNotice: null })
    expect(selectDeviceNotice(down)).toBeNull()
  })

  it('an unchanged device notice keeps its reference: the notice does not re-render', () => {
    const deviceNotice = { kind: 'startFailed', device: null } as const
    const up = applyEvent(synced(2), { seq: 3, kind: 'deviceNotice', deviceNotice })
    const again = applyEvent(up, {
      seq: 4,
      kind: 'deviceNotice',
      deviceNotice: { ...deviceNotice },
    })
    expect(selectDeviceNotice(again)).toBe(selectDeviceNotice(up))
  })

  it('ignores a snapshot older than what the store already applied', () => {
    const state = synced(10)
    expect(applySnapshot(state, snapshot(9, { voices: [VOICE] }))).toBe(state)
  })
})

describe('applyEvent', () => {
  it('drops an event whose seq is not newer than the last one applied — the snapshot already holds it', () => {
    const state = synced(10)
    const stale = { kind: 'voices', voices: [VOICE] } as const
    expect(applyEvent(state, at(10, stale))).toBe(state)
    expect(applyEvent(state, at(9, stale))).toBe(state)
    expect(applyEvent(state, at(11, stale)).voices).toEqual([VOICE])
  })

  it('applies a newer event and records its seq, so a replay of it is dropped', () => {
    const once = applyEvent(synced(10), at(11, { kind: 'voices', voices: [VOICE] }))
    expect(once.seq).toBe(11)
    expect(applyEvent(once, at(11, { kind: 'voices', voices: [] }))).toBe(once)
  })

  it('takes the active engine from whichever of the state and engine events is newer', () => {
    const fm = rackState((state) => {
      ;(state as { activeEngine: string }).activeEngine = 'fm'
    })
    let state = synced(10)
    state = applyEvent(state, at(11, { kind: 'engine', state: fm }))
    expect(selectActiveEngine(state)).toBe('fm')
    state = applyEvent(
      state,
      at(12, { kind: 'state', state: { ...APP, activeEngine: 'additive' } }),
    )
    expect(selectActiveEngine(state)).toBe('additive')
    state = applyEvent(state, at(13, { kind: 'engine', state: fm }))
    expect(selectActiveEngine(state)).toBe('fm')
  })

  it('clears the server status when SC goes down, and keeps it while it stays up', () => {
    let state = synced(10)
    state = applyEvent(state, at(11, { kind: 'state', state: { ...APP, masterVolumeDb: -6 } }))
    expect(state.status).toEqual(STATUS)
    state = applyEvent(state, at(12, { kind: 'state', state: { ...APP, booted: false } }))
    expect(state.status).toBeNull()
    state = applyEvent(state, at(13, { kind: 'status', status: { ...STATUS, numSynths: 5 } }))
    expect(state.status?.numSynths).toBe(5)
  })

  it('takes each voices event as the whole voice set', () => {
    let state = synced(10, { voices: [VOICE, { ...VOICE, nodeId: 2, note: 64 }] })
    state = applyEvent(state, at(11, { kind: 'voices', voices: [{ ...VOICE, state: 'released' }] }))
    expect(state.voices).toEqual([{ ...VOICE, state: 'released' }])
  })

  it('applies a params event to its engine at once, before the next engine event', () => {
    const state = applyEvent(
      synced(10),
      at(11, { kind: 'params', engine: 'fm', params: { index: 7.5 }, origin: 'mcp' }),
    )
    expect(selectParam(state, 'fm', 'index')).toBe(7.5)
  })

  it('keeps unchanged branches by reference, so their selectors stay stable', () => {
    const state = synced(10)
    const same = applyEvent(state, at(11, { kind: 'engine', state: rackState() }))
    expect(same.rack).toBe(state.rack)

    const turned = applyEvent(same, at(12, cutoffIs(1234)))
    expect(turned.rack).not.toBe(state.rack)
    expect(turned.rack?.params.subtractive).not.toBe(state.rack?.params.subtractive)
    expect(turned.rack?.params.fm).toBe(state.rack?.params.fm)
    expect(turned.rack?.presets).toBe(state.rack?.presets)

    const again = applyEvent(state, at(11, { kind: 'state', state: { ...APP } }))
    expect(selectApp(again)).toBe(selectApp(state))
    const voices = applyEvent(state, at(11, { kind: 'voices', voices: [] }))
    expect(voices.voices).toBe(state.voices)
  })

  it('leaves the instrument state untouched by meter and post events (other stores take them)', () => {
    const state = synced(10)
    expect(applyEvent(state, at(11, { kind: 'meter', meter: { peaks: [1], rms: [1] } }))).toBe(
      state,
    )
    expect(applyEvent(state, at(12, { kind: 'post', line: 'x' }))).toBe(state)
  })
})

describe('drag-echo suppression (a local value over main’s)', () => {
  it('shows the drag’s value while it is held, whatever late echoes and engine events say', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 500, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = editParam(state, 'subtractive', 'cutoff', 700, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = editParam(state, 'subtractive', 'cutoff', 900, true)

    // Main echoes the 500 and the 700 back, and its throttled engine events lag behind.
    state = applyAll(state, [uiEcho(500), cutoffIs(500), uiEcho(700), cutoffIs(700)], 11)

    expect(cutoff(state)).toBe(900)
  })

  it('after the release, keeps the dragged value until main has echoed every send, then shows main’s', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 500, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = releaseParam(state, 'subtractive', 'cutoff')

    state = applyAll(state, [uiEcho(500), cutoffIs(500)], 11)
    expect(cutoff(state)).toBe(900) // the 500 is an echo of an earlier send: no snap back

    state = applyEvent(state, at(13, uiEcho(900)))
    expect(state.local).toEqual({})
    // Claude moves it next: shown at once, nothing local in the way.
    state = applyEvent(
      state,
      at(14, { kind: 'params', engine: 'subtractive', params: { cutoff: 2000 }, origin: 'mcp' }),
    )
    expect(cutoff(state)).toBe(2000)
  })

  it('does not count Claude’s or a preset’s change as an echo of the drag', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = releaseParam(state, 'subtractive', 'cutoff')

    state = applyEvent(
      state,
      at(11, { kind: 'params', engine: 'subtractive', params: { cutoff: 2000 }, origin: 'mcp' }),
    )
    state = applyEvent(
      state,
      at(12, { kind: 'params', engine: 'subtractive', params: { cutoff: 300 }, origin: 'preset' }),
    )
    expect(cutoff(state)).toBe(900)

    // Main ran the drag's send after them: its value is main's last word.
    state = applyEvent(state, at(13, uiEcho(900)))
    expect(cutoff(state)).toBe(900)
    expect(state.local).toEqual({})
  })

  it('shows main’s latest value once settled, even when Claude moved it after the drag’s send', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, false)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = applyAll(
      state,
      [
        uiEcho(900),
        { kind: 'params', engine: 'subtractive', params: { cutoff: 2000 }, origin: 'mcp' },
      ],
      11,
    )
    expect(cutoff(state)).toBe(2000)
  })

  it('keeps a value still waiting for its frame when an earlier send is echoed', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 500, false)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = editParam(state, 'subtractive', 'cutoff', 900, false) // queued, not sent yet

    state = applyAll(state, [uiEcho(500), cutoffIs(500)], 11)

    expect(cutoff(state)).toBe(900)
  })

  it('lets go of a send main refused: no echo will come for it', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = releaseParam(state, 'subtractive', 'cutoff')

    state = paramsFailed(state, [paramKey('subtractive', 'cutoff')])

    expect(state.local).toEqual({})
    expect(cutoff(state)).toBe(state.rack?.params.subtractive.cutoff)
  })

  it('keeps a held knob where the hand is, every send echoed, until the release lets go at once', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = applyEvent(state, at(11, uiEcho(900)))
    // Claude moves it while the hand still holds it (not moving): the hand wins until it lets go.
    state = applyEvent(
      state,
      at(12, { kind: 'params', engine: 'subtractive', params: { cutoff: 2000 }, origin: 'mcp' }),
    )
    expect(cutoff(state)).toBe(900)

    state = releaseParam(state, 'subtractive', 'cutoff')
    expect(state.local).toEqual({})
    expect(cutoff(state)).toBe(2000)
  })

  it('masks only the dragged param: others move with main during the drag', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = applyEvent(
      state,
      at(11, { kind: 'params', engine: 'subtractive', params: { res: 0.7 }, origin: 'mcp' }),
    )
    state = applyEvent(state, at(12, uiEcho(400)))
    expect(selectParam(state, 'subtractive', 'res')).toBe(0.7)
    expect(cutoff(state)).toBe(900)
  })
})

describe('selectors', () => {
  it('selectParam is undefined before the snapshot, then main’s value', () => {
    expect(selectParam(INITIAL_INSTRUMENT_STATE, 'fm', 'index')).toBeUndefined()
    const state = synced(10, {
      engine: rackState((s) => {
        ;(s.params.fm as Record<string, number>).index = 4
      }),
    })
    expect(selectParam(state, 'fm', 'index')).toBe(4)
  })

  it('engineParamsSelector hands back the same object until one of that engine’s params changes', () => {
    const fmParams = engineParamsSelector('fm')
    let state = synced(10)
    const first = fmParams(state)
    expect(first?.index).toBe(state.rack?.params.fm.index)
    expect(fmParams(state)).toBe(first)

    state = applyAll(state, [cutoffIs(1234), { kind: 'voices', voices: [VOICE] }], 11)
    expect(fmParams(state)).toBe(first)

    state = applyEvent(
      state,
      at(13, { kind: 'params', engine: 'fm', params: { index: 9 }, origin: 'mcp' }),
    )
    const changed = fmParams(state)
    expect(changed).not.toBe(first)
    expect(changed?.index).toBe(9)
  })

  it('engineParamsSelector shows a local value, stably, and main’s again once it settles', () => {
    const subtractive = engineParamsSelector('subtractive')
    let state = editParam(synced(10), 'subtractive', 'cutoff', 900, true)
    const edited = subtractive(state)
    expect(edited?.cutoff).toBe(900)
    expect(edited?.res).toBe(state.rack?.params.subtractive.res)
    expect(subtractive(state)).toBe(edited)
    expect(subtractive(applyEvent(state, at(11, { kind: 'voices', voices: [VOICE] })))).toBe(edited)
    // Another engine's local edit leaves this engine's merge as it was.
    expect(subtractive(editParam(state, 'fm', 'index', 3, true))).toBe(edited)

    state = releaseParam(
      paramsSent(state, [paramKey('subtractive', 'cutoff')]),
      'subtractive',
      'cutoff',
    )
    state = applyEvent(state, at(12, uiEcho(900)))
    expect(subtractive(state)).toBe(state.rack?.params.subtractive)
  })
})

describe('live panel selectors (#27)', () => {
  const voice = (
    engine: RackVoice['engine'],
    note: number,
    state: RackVoice['state'],
  ): RackVoice => ({ engine, nodeId: 1_500_000_000 + note, source: 'typing', note, state })
  const withVoices = (seq: number, voices: readonly RackVoice[], from = synced(10)) =>
    applyEvent(from, at(seq, { kind: 'voices', voices }))

  it('ringingEnginesSelector: every engine with a voice still sounding, in rail order', () => {
    const ringing = ringingEnginesSelector()
    expect(ringing(synced(10))).toEqual([])
    const state = withVoices(11, [
      voice('physical', 60, 'released'),
      voice('fm', 62, 'held'),
      voice('fm', 64, 'sustained'),
      voice('subtractive', 65, 'stolen'),
    ])
    expect(ringing(state)).toEqual(['subtractive', 'fm', 'physical'])
  })

  it('voiceCountsSelector: each engine’s sounding voices in rail order, the same array until a count changes', () => {
    const counts = voiceCountsSelector()
    expect(counts(synced(10)).every((count) => count === 0)).toBe(true)
    const state = withVoices(11, [
      voice('fm', 62, 'held'),
      voice('fm', 64, 'sustained'),
      voice('subtractive', 65, 'released'),
    ])
    const first = counts(state)
    expect(first).toHaveLength(ENGINE_IDS.length)
    expect(first[ENGINE_IDS.indexOf('fm')]).toBe(2)
    expect(first[ENGINE_IDS.indexOf('subtractive')]).toBe(1)
    expect(first[ENGINE_IDS.indexOf('drum')]).toBe(0)
    // Other notes, the same counts: nothing to re-render.
    const again = withVoices(12, [
      voice('fm', 70, 'held'),
      voice('fm', 71, 'held'),
      voice('subtractive', 40, 'held'),
    ])
    expect(counts(again)).toBe(first)
  })

  it('ringingEnginesSelector hands back the same array until the set of ringing engines changes', () => {
    const ringing = ringingEnginesSelector()
    let state = withVoices(11, [voice('fm', 62, 'held')])
    const first = ringing(state)
    expect(ringing(state)).toBe(first)
    // Another voice on the same engine, or a knob event: the same engines ring.
    state = withVoices(12, [voice('fm', 62, 'released'), voice('fm', 67, 'held')], state)
    expect(ringing(state)).toBe(first)
    state = applyEvent(state, at(13, cutoffIs(500)))
    expect(ringing(state)).toBe(first)
    expect(ringing(withVoices(14, [], state))).toEqual([])
  })

  it('keyboardNotesSelector: held notes filled, pedal-sustained ones outlined, sorted, once each', () => {
    const notes = keyboardNotesSelector()
    expect(notes(synced(10))).toEqual({ held: [], sustained: [] })
    const state = withVoices(11, [
      voice('fm', 67, 'held'),
      voice('subtractive', 60, 'held'),
      { ...voice('subtractive', 60, 'held'), nodeId: 1 },
      voice('fm', 48, 'sustained'),
      // A note held again while its last voice still sustains shows as held.
      voice('fm', 67, 'sustained'),
      voice('fm', 72, 'released'),
      voice('fm', 74, 'stolen'),
    ])
    expect(notes(state)).toEqual({ held: [60, 67], sustained: [48] })
  })

  it('keyboardNotesSelector hands back the same value until the lit notes change', () => {
    const notes = keyboardNotesSelector()
    let state = withVoices(11, [voice('fm', 60, 'held')])
    const first = notes(state)
    expect(notes(state)).toBe(first)
    state = withVoices(12, [voice('fm', 60, 'held'), voice('fm', 61, 'released')], state)
    expect(notes(state)).toBe(first)
    expect(notes(withVoices(13, [voice('fm', 60, 'sustained')], state))).toEqual({
      held: [],
      sustained: [60],
    })
  })

  it('selectMod: the mod wheel as main holds it, 0 before the snapshot', () => {
    expect(selectMod(INITIAL_INSTRUMENT_STATE)).toBe(0)
    const moved = rackState((s) => {
      ;(s as { mod: number }).mod = 0.4
    })
    expect(selectMod(synced(10, { engine: moved }))).toBe(0.4)
  })
})

describe('the perform event (#58, 50.9)', () => {
  it('replaces the app state’s perform; the rest of the app state keeps its reference', () => {
    const state = applySnapshot(INITIAL_INSTRUMENT_STATE, {
      seq: 1,
      state: APP,
      engine: rackState(),
      voices: [],
      sequencer: emptySeqSnapshot(),
      status: null,
      postLog: [],
      storage: null,
      deviceNotice: null,
      clock: CLOCK,
    })
    const perform = {
      engine: 'subtractive' as const,
      performance: { ...DEFAULT_PERFORMANCE, arp: { ...DEFAULT_PERFORMANCE.arp, on: true } },
      transpose: 3,
    }
    const next = applyEvent(state, { kind: 'perform', perform, seq: 2 })
    expect(selectApp(next).perform).toEqual(perform)
    expect(selectApp(next).clock).toBe(selectApp(state).clock)
    expect(next.seq).toBe(2)
    // Already applied (the snapshot held it): dropped.
    expect(applyEvent(next, { kind: 'perform', perform: APP.perform, seq: 2 })).toBe(next)
  })

  it('starts from the defaults before the snapshot', () => {
    expect(selectApp(INITIAL_INSTRUMENT_STATE).perform).toEqual({
      engine: 'subtractive',
      performance: DEFAULT_PERFORMANCE,
      transpose: 0,
    })
  })
})

describe('the seq event (#136)', () => {
  const synced = applySnapshot(INITIAL_INSTRUMENT_STATE, {
    seq: 1,
    state: APP,
    engine: rackState(),
    voices: [],
    sequencer: emptySeqSnapshot(),
    status: null,
    postLog: [],
    storage: null,
    deviceNotice: null,
    clock: CLOCK,
  })

  it('starts stopped on the first slot, and the snapshot sets it', () => {
    expect(INITIAL_INSTRUMENT_STATE.sequencer.playing).toBe(false)
    const playing = { ...emptySeqSnapshot(), playing: true, current: 4 }
    const next = applySnapshot(synced, {
      seq: 2,
      state: APP,
      engine: rackState(),
      voices: [],
      sequencer: playing,
      status: null,
      postLog: [],
      storage: null,
      deviceNotice: null,
      clock: CLOCK,
    })
    expect(next.sequencer).toMatchObject({ playing: true, current: 4 })
  })

  it('replaces the slice whole; the rest keeps its reference; a repeat is dropped', () => {
    const sequencer = { ...emptySeqSnapshot(), playing: true, queued: 2 }
    const next = applyEvent(synced, { kind: 'seq', sequencer, seq: 2 })
    expect(next.sequencer).toEqual(sequencer)
    expect(next.app).toBe(synced.app)
    expect(next.rack).toBe(synced.rack)
    expect(next.seq).toBe(2)
    expect(applyEvent(next, { kind: 'seq', sequencer: emptySeqSnapshot(), seq: 2 })).toBe(next)
    // An equal slice keeps its reference.
    const same = applyEvent(next, { kind: 'seq', sequencer: { ...sequencer }, seq: 3 })
    expect(same.sequencer).toBe(next.sequencer)
  })
})

describe('the mix and mod events (#95)', () => {
  it('replace the app state’s mix or mod; the rest keeps its reference; a repeat is dropped', () => {
    const state = applySnapshot(INITIAL_INSTRUMENT_STATE, {
      seq: 1,
      state: APP,
      engine: rackState(),
      voices: [],
      sequencer: emptySeqSnapshot(),
      status: null,
      postLog: [],
      storage: null,
      deviceNotice: null,
      clock: CLOCK,
    })
    const mix = {
      ...defaultMixState(),
      strips: { ...defaultMixState().strips, fm: { ...defaultMixState().strips.fm, levelDb: -6 } },
    }
    const withMix = applyEvent(state, { kind: 'mix', mix, seq: 2 })
    expect(selectApp(withMix).mix).toEqual(mix)
    expect(selectApp(withMix).mod).toBe(selectApp(state).mod)
    expect(selectApp(withMix).perform).toBe(selectApp(state).perform)
    const mod = { ...DEFAULT_MODULATION, macros: [1, 0, 0, 0, 0, 0, 0, 0] }
    const withMod = applyEvent(withMix, { kind: 'mod', mod, seq: 3 })
    expect(selectApp(withMod).mod).toEqual(mod)
    expect(selectApp(withMod).mix).toBe(selectApp(withMix).mix)
    expect(applyEvent(withMod, { kind: 'mix', mix: APP.mix, seq: 3 })).toBe(withMod)
  })

  it('a mix event that changes only delta listen lands, and the strips keep their objects (#174)', () => {
    const state = applyEvent(INITIAL_INSTRUMENT_STATE, {
      kind: 'mix',
      mix: defaultMixState(),
      seq: 1,
    })
    const listening = { ...defaultMixState(), delta: { engine: 'fm', slot: 2 } } as const
    const on = applyEvent(state, { kind: 'mix', mix: listening, seq: 2 })
    expect(selectApp(on).mix.delta).toEqual({ engine: 'fm', slot: 2 })
    expect(selectApp(on).mix.strips).toBe(selectApp(state).mix.strips)
    const off = applyEvent(on, { kind: 'mix', mix: defaultMixState(), seq: 3 })
    expect(selectApp(off).mix.delta).toBeNull()
  })

  it('start from the defaults before the snapshot', () => {
    expect(selectApp(INITIAL_INSTRUMENT_STATE).mix).toEqual(defaultMixState())
    expect(selectApp(INITIAL_INSTRUMENT_STATE).mod).toEqual(DEFAULT_MODULATION)
  })
})

describe('performance strip selectors (#60)', () => {
  const arpVoice = (nodeId: number, note: number, engine: RackVoice['engine'] = 'subtractive') =>
    ({ engine, nodeId, source: 'arp', note, state: 'held' }) satisfies RackVoice

  it("selectPerform: the active engine's block and the transpose, as the perform event leaves them", () => {
    const state = synced(10)
    expect(selectPerform(state)).toBe(state.app.perform)
    const arpOn = {
      engine: 'subtractive' as const,
      performance: { ...DEFAULT_PERFORMANCE, arp: { ...DEFAULT_PERFORMANCE.arp, on: true } },
      transpose: -12,
    }
    const after = applyEvent(state, at(11, { kind: 'perform', perform: arpOn }))
    expect(selectPerform(after)).toEqual(arpOn)
  })

  it('arpStepSelector: one dot on per new arp step of the active engine, stable in between', () => {
    const steps = arpStepSelector()
    let state = synced(10)
    expect(steps(state).step).toBeNull()
    state = applyEvent(state, at(11, { kind: 'voices', voices: [arpVoice(1, 60)] }))
    const first = steps(state)
    expect(first.step).toBe(0)
    // Read again, or after a knob event: the same object.
    expect(steps(state)).toBe(first)
    state = applyEvent(state, at(12, cutoffIs(500)))
    expect(steps(state)).toBe(first)
    state = applyEvent(state, at(13, { kind: 'voices', voices: [arpVoice(2, 64)] }))
    expect(steps(state).step).toBe(1)
    // Another engine's arp voice is not this engine's step.
    state = applyEvent(state, at(14, { kind: 'voices', voices: [arpVoice(3, 67, 'fm')] }))
    expect(steps(state).step).toBeNull()
  })
})

describe('own origin, per page (#110)', () => {
  const echo = (origin: 'ui' | 'surface' | 'mcp' | 'midi' | 'preset', cutoff = 900): IpcEvent => ({
    kind: 'params',
    engine: 'subtractive',
    params: { cutoff },
    origin,
  })
  /** One send of a dragged value, still to be echoed. */
  function sent(): InstrumentState {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, false)
    return paramsSent(state, [paramKey('subtractive', 'cutoff')])
  }

  it('on the Mac page the `ui` echo is its own and settles the send', () => {
    const state = applyEvent(sent(), at(11, echo('ui')), 'ui')
    expect(state.local).toEqual({})
  })

  it('on the Mac page the surface’s, Claude’s, MIDI’s and a preset’s moves are someone else’s', () => {
    for (const origin of ['surface', 'mcp', 'midi', 'preset'] as const) {
      const state = applyEvent(sent(), at(11, echo(origin, 2000)), 'ui')
      // The send is still owed its echo, and the local value still shows.
      expect(state.local['subtractive.cutoff']?.inFlight).toBe(1)
      expect(cutoff(state)).toBe(900)
    }
  })

  it('on the surface page the `surface` echo is its own and settles the send', () => {
    const state = applyEvent(sent(), at(11, echo('surface')), 'surface')
    expect(state.local).toEqual({})
  })

  it('on the surface page the Mac’s `ui` moves, Claude’s and a preset’s are someone else’s', () => {
    for (const origin of ['ui', 'mcp', 'midi', 'preset'] as const) {
      const state = applyEvent(sent(), at(11, echo(origin, 2000)), 'surface')
      expect(state.local['subtractive.cutoff']?.inFlight).toBe(1)
      expect(cutoff(state)).toBe(900)
    }
  })

  it('a held param on the surface ignores the Mac’s change until the finger lets go', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = applyEvent(state, at(11, echo('surface', 900)), 'surface')
    state = applyEvent(state, at(12, echo('ui', 2000)), 'surface')
    expect(cutoff(state)).toBe(900)

    state = releaseParam(state, 'subtractive', 'cutoff')
    // Released and echoed: the last move from anywhere is main's, and shows.
    expect(state.local).toEqual({})
    expect(cutoff(state)).toBe(2000)
  })

  it('a held param on the Mac ignores the surface’s change until the hand lets go', () => {
    let state = synced(10)
    state = editParam(state, 'subtractive', 'cutoff', 900, true)
    state = paramsSent(state, [paramKey('subtractive', 'cutoff')])
    state = applyEvent(state, at(11, echo('ui', 900)), 'ui')
    state = applyEvent(state, at(12, echo('surface', 2000)), 'ui')
    expect(cutoff(state)).toBe(900)

    state = releaseParam(state, 'subtractive', 'cutoff')
    expect(cutoff(state)).toBe(2000)
  })

  it('names the page’s own origin: `ui` unless the document says it is the surface', () => {
    expect(ownOrigin()).toBe('ui')
  })
})
