/**
 * The instrument as the window mirrors it: main's app state, the engine
 * rack's state (active engine, every engine's params, wheels, pedal), the
 * voices and the server status — main is the source of truth (#2), and every
 * change reaches the window as an event, whoever made it: the window itself,
 * MIDI, a preset, or Claude over the MCP.
 *
 * Pure: `applySnapshot` and `applyEvent` turn main's snapshot and events into
 * a new state. Each event carries main's `seq`; one not newer than the last
 * applied is already in this state (the snapshot held it) and is dropped.
 * Unchanged branches keep their references (shareEqual), so selectors stay
 * stable and a component re-renders only for its own slice.
 *
 * The window's own param edits sit over main's values as `local` entries
 * (drag-echo suppression): while a knob is dragged, the echoes of its earlier
 * sends — and main's throttled engine events, which lag behind the drag —
 * must not pull it back. An entry stays until the drag is released, nothing
 * waits to be sent, and main has echoed every send (a `params` event from this
 * page's own origin naming it, or a refusal); then main's value shows again.
 * The Mac window's own origin is `ui`, the control surface's (#98) is `surface`:
 * each page hears the other's moves, and Claude's, as someone else's.
 */
import type { RackState, RackVoice, ServerStatus } from '@usyn/sc-core'
import {
  DEFAULT_CLOCK_SETTINGS,
  DEFAULT_MODULATION,
  DEFAULT_PERFORMANCE,
  defaultMixState,
  ENGINE_IDS,
  ENGINES,
  type EngineId,
  emptySeqSnapshot,
  type SeqSnapshot,
} from '@usyn/sc-core/engines'
import type {
  AppUiState,
  DeviceNotice,
  ParamOrigin,
  SequencedEvent,
  StorageNotice,
  UiSnapshot,
} from '../../../shared/ipc-contract.js'
import { type ArpStep, INITIAL_ARP_STEP, nextArpStep } from '../lib/perform-strip.js'
import { isSurface } from '../lib/surface-mode.js'
import { shareEqual } from './share.js'

/** The window's own value for one param, over main's. */
export interface LocalParam {
  readonly value: number
  /** A gesture (a knob drag) still holds it. */
  readonly held: boolean
  /** Waiting for its frame: edited but not sent yet. */
  readonly queued: boolean
  /** Sends main has not echoed yet. */
  readonly inFlight: number
}

export interface InstrumentState {
  /** The seq of the snapshot or event applied last; events start at 1. */
  readonly seq: number
  readonly app: AppUiState
  /** The engine typing, MIDI and the MCP play: the newer of the state and engine events' report. */
  readonly activeEngine: EngineId
  /** Null until the snapshot arrives. */
  readonly rack: RackState | null
  /** The full current voice set (each voices event replaces it). */
  readonly voices: readonly RackVoice[]
  /** Null while SC is down. */
  readonly status: ServerStatus | null
  /** The window's own param values over main's, by `paramKey`. */
  readonly local: Readonly<Record<string, LocalParam>>
  /** The sequencer's transport and pattern (#136): main's, replaced whole by each `seq` event; no position. */
  readonly sequencer: SeqSnapshot
  /** Why engine state and presets aren't saved this session (the snapshot's); null: they are. */
  readonly storage: StorageNotice | null
  /** What's wrong with the audio output (#65): main's notice, shown by the session pill; null: nothing. */
  readonly deviceNotice: DeviceNotice | null
}

export const INITIAL_INSTRUMENT_STATE: InstrumentState = {
  seq: 0,
  app: {
    sessionState: 'off',
    booted: false,
    masterVolumeDb: 0,
    masterMono: false,
    masterMonoNote: null,
    lastEval: null,
    activeEngine: 'subtractive',
    perform: { engine: 'subtractive', performance: DEFAULT_PERFORMANCE, transpose: 0 },
    clock: { ...DEFAULT_CLOCK_SETTINGS, locked: true, running: true, sync: 'internal' },
    mix: defaultMixState(),
    mod: DEFAULT_MODULATION,
  },
  activeEngine: 'subtractive',
  rack: null,
  voices: [],
  status: null,
  sequencer: emptySeqSnapshot(),
  local: {},
  storage: null,
  deviceNotice: null,
}

/** `engine.param` — how a param is named outside its engine (as the MCP names it). */
export function paramKey(engine: EngineId, id: string): string {
  return `${engine}.${id}`
}

export function applySnapshot(state: InstrumentState, snapshot: UiSnapshot): InstrumentState {
  if (snapshot.seq < state.seq) return state
  const app = shareEqual(state.app, snapshot.state)
  const rack = shareEqual(state.rack, snapshot.engine)
  return {
    ...state,
    seq: snapshot.seq,
    app,
    activeEngine: rack.activeEngine,
    rack,
    voices: shareEqual(state.voices, snapshot.voices),
    sequencer: shareEqual(state.sequencer, snapshot.sequencer),
    status: app.booted ? shareEqual(state.status, snapshot.status) : null,
    storage: shareEqual(state.storage, snapshot.storage),
    deviceNotice: shareEqual(state.deviceNotice, snapshot.deviceNotice),
  }
}

/**
 * The origin this page's own param edits come back with: `ui` for the Mac
 * window, `surface` for the control surface (a surface never sends as `ui`:
 * the Mac would take its moves for its own echoes).
 */
export function ownOrigin(): ParamOrigin {
  return isSurface() ? 'surface' : 'ui'
}

/**
 * `own` is the origin that settles the page's own sends; the page's default.
 * An echo from the other screen, Claude or a preset never does: it is someone
 * else's change, held off while a finger holds the param.
 */
export function applyEvent(
  state: InstrumentState,
  event: SequencedEvent,
  own: ParamOrigin = ownOrigin(),
): InstrumentState {
  if (event.seq <= state.seq) return state
  const { seq } = event
  switch (event.kind) {
    case 'state': {
      const app = shareEqual(state.app, event.state)
      // A stopped server sends no more status: don't leave its last one up.
      const status = state.app.booted && !app.booted ? null : state.status
      return { ...state, seq, app, activeEngine: app.activeEngine, status }
    }
    case 'engine': {
      const rack = shareEqual(state.rack, event.state)
      return { ...state, seq, rack, activeEngine: rack.activeEngine }
    }
    case 'voices':
      return { ...state, seq, voices: shareEqual(state.voices, event.voices) }
    case 'storage':
      return { ...state, seq, storage: shareEqual(state.storage, event.storage) }
    case 'deviceNotice':
      return { ...state, seq, deviceNotice: shareEqual(state.deviceNotice, event.deviceNotice) }
    case 'perform':
      // The active engine's block and the transpose (50.9): the app state carries them.
      return {
        ...state,
        seq,
        app: { ...state.app, perform: shareEqual(state.app.perform, event.perform) },
      }
    case 'mix':
      // The mix (#95): the app state carries it; the rack state carries the same holders.
      return { ...withMix(state, event.mix), seq }
    case 'mod':
      return { ...withMod(state, event.mod), seq }
    case 'seq':
      return { ...state, seq, sequencer: shareEqual(state.sequencer, event.sequencer) }
    case 'status':
      return { ...state, seq, status: shareEqual(state.status, event.status) }
    case 'params': {
      const { rack } = state
      const params = rack && { ...rack.params[event.engine], ...event.params }
      return {
        ...state,
        seq,
        rack:
          rack && shareEqual(rack, { ...rack, params: { ...rack.params, [event.engine]: params } }),
        local:
          event.origin === own
            ? settle(state.local, Object.keys(event.params), event.engine)
            : state.local,
      }
    }
    default:
      // post, meter and scope: the log, meter and scope stores take them.
      return state
  }
}

/** The window moved a param: show `value` now; it waits for its frame to be sent. */
export function editParam(
  state: InstrumentState,
  engine: EngineId,
  id: string,
  value: number,
  held: boolean,
): InstrumentState {
  const key = paramKey(engine, id)
  const inFlight = state.local[key]?.inFlight ?? 0
  return { ...state, local: { ...state.local, [key]: { value, held, queued: true, inFlight } } }
}

/** The gesture let go: main's value shows again once every send is echoed. */
export function releaseParam(
  state: InstrumentState,
  engine: EngineId,
  id: string,
): InstrumentState {
  const key = paramKey(engine, id)
  const entry = state.local[key]
  if (!entry) return state
  return { ...state, local: put(state.local, key, { ...entry, held: false }) }
}

/** These params' queued values went out in one send each: each owes one echo. */
export function paramsSent(state: InstrumentState, keys: readonly string[]): InstrumentState {
  let local = state.local
  for (const key of keys) {
    const entry = local[key]
    if (entry) local = put(local, key, { ...entry, queued: false, inFlight: entry.inFlight + 1 })
  }
  return local === state.local ? state : { ...state, local }
}

/** Main refused a send: no echo will come for it. */
export function paramsFailed(state: InstrumentState, keys: readonly string[]): InstrumentState {
  const local = keys.reduce((acc, key) => echoed(acc, key), state.local)
  return local === state.local ? state : { ...state, local }
}

function settle(
  local: InstrumentState['local'],
  ids: readonly string[],
  engine: EngineId,
): InstrumentState['local'] {
  return ids.reduce((acc, id) => echoed(acc, paramKey(engine, id)), local)
}

function echoed(local: InstrumentState['local'], key: string): InstrumentState['local'] {
  const entry = local[key]
  if (!entry) return local
  return put(local, key, { ...entry, inFlight: Math.max(0, entry.inFlight - 1) })
}

/** Set an entry — or drop it once nothing holds, queues or awaits it. */
function put(
  local: InstrumentState['local'],
  key: string,
  entry: LocalParam,
): InstrumentState['local'] {
  if (entry.held || entry.queued || entry.inFlight > 0) return { ...local, [key]: entry }
  const { [key]: _dropped, ...rest } = local
  return rest
}

export const selectApp = (state: InstrumentState): AppUiState => state.app
export const selectActiveEngine = (state: InstrumentState): EngineId => state.activeEngine
export const selectStatus = (state: InstrumentState): ServerStatus | null => state.status
export const selectVoices = (state: InstrumentState): readonly RackVoice[] => state.voices
export const selectStorage = (state: InstrumentState): StorageNotice | null => state.storage
export const selectDeviceNotice = (state: InstrumentState): DeviceNotice | null =>
  state.deviceNotice
/** The active engine's performance block and the global transpose (50.9), as main reports them. */
export const selectPerform = (state: InstrumentState): AppUiState['perform'] => state.app.perform

/** The mod wheel, 0..1, as main holds it (0 before the snapshot). */
export const selectMod = (state: InstrumentState): number => state.rack?.mod ?? 0

/** The mix (#95): strips, insert slots, returns and the master section, as main reports them. */
export const selectMix = (state: InstrumentState): AppUiState['mix'] => state.app.mix
/** The modulation (#95): LFOs, follower, macro knobs and assignments (not the wheel: `selectMod`). */
export const selectModulation = (state: InstrumentState): AppUiState['mod'] => state.app.mod
/** MIDI learn (#93): the mappings and the knob waiting for a controller; undefined before the snapshot. */
export const selectMidiLearn = (state: InstrumentState): RackState['midiLearn'] | undefined =>
  state.rack?.midiLearn

/** The mix as main answered a request with it: the same as its `mix` event, applied whichever lands first. */
export function withMix(state: InstrumentState, mix: AppUiState['mix']): InstrumentState {
  const shared = shareEqual(state.app.mix, mix)
  return shared === state.app.mix ? state : { ...state, app: { ...state.app, mix: shared } }
}

/** The sequencer as main answered a request with it: the same as its `seq` event, applied whichever lands first. */
export function withSequencer(state: InstrumentState, sequencer: SeqSnapshot): InstrumentState {
  const shared = shareEqual(state.sequencer, sequencer)
  return shared === state.sequencer ? state : { ...state, sequencer: shared }
}

export const selectSequencer = (state: InstrumentState): SeqSnapshot => state.sequencer

/** The transport's two flags, as one stable object per pair of values (the playhead host re-renders for these alone). */
const TRANSPORTS = {
  stopped: { playing: false, countingIn: false },
  playing: { playing: true, countingIn: false },
  counting: { playing: true, countingIn: true },
  waiting: { playing: false, countingIn: true },
} as const
export const selectSequencerTransport = (
  state: InstrumentState,
): { readonly playing: boolean; readonly countingIn: boolean } => {
  const { playing, countingIn } = state.sequencer
  return playing
    ? countingIn
      ? TRANSPORTS.counting
      : TRANSPORTS.playing
    : countingIn
      ? TRANSPORTS.waiting
      : TRANSPORTS.stopped
}

export function withMod(state: InstrumentState, mod: AppUiState['mod']): InstrumentState {
  const shared = shareEqual(state.app.mod, mod)
  return shared === state.app.mod ? state : { ...state, app: { ...state.app, mod: shared } }
}

/**
 * Memoize a selector over the voice set: it recomputes only when a voices
 * event replaced the set, and hands back its last value while that equals it.
 */
function voicesSelector<T>(
  compute: (voices: readonly RackVoice[]) => T,
): (state: InstrumentState) => T {
  let lastVoices: readonly RackVoice[] | undefined
  let last: T | undefined
  return (state) => {
    if (state.voices !== lastVoices || last === undefined) {
      lastVoices = state.voices
      last = shareEqual(last, compute(state.voices))
    }
    return last
  }
}

/**
 * Every engine with a voice still sounding — held, sustained, or ringing out
 * after its release — in rail order. The rail dots the ones not active: an
 * engine switched away from while its notes ring out.
 */
export function ringingEnginesSelector(): (state: InstrumentState) => readonly EngineId[] {
  return voicesSelector((voices) => {
    const ringing = new Set(voices.map((voice) => voice.engine))
    return ENGINE_IDS.filter((id) => ringing.has(id))
  })
}

/**
 * How many voices each engine is sounding — held, sustained or ringing out —
 * in rail order (`ENGINE_IDS`). The same array until a count changes.
 */
export function voiceCountsSelector(): (state: InstrumentState) => readonly number[] {
  return voicesSelector((voices) => {
    const counts = new Map<EngineId, number>()
    for (const voice of voices) counts.set(voice.engine, (counts.get(voice.engine) ?? 0) + 1)
    return ENGINE_IDS.map((id) => counts.get(id) ?? 0)
  })
}

/** One engine's sounding voices, as the envelope's live dot needs them: the node and whether its key is still down. */
export interface EngineVoice {
  readonly nodeId: number
  readonly gated: boolean
}

export function engineVoicesSelector(
  engine: EngineId,
): (state: InstrumentState) => readonly EngineVoice[] {
  return voicesSelector((voices) =>
    voices
      .filter((voice) => voice.engine === engine)
      .map((voice) => ({
        nodeId: voice.nodeId,
        gated: voice.state === 'held' || voice.state === 'sustained',
      })),
  )
}

/**
 * What sounds each note, for a lit key's tooltip (#217): the engines and
 * sources of its voices, e.g. "Subtractive · typing". Keyed by MIDI note.
 */
export function noteDetailsSelector(): (state: InstrumentState) => ReadonlyMap<number, string> {
  let lastVoices: readonly RackVoice[] | undefined
  let last: ReadonlyMap<number, string> = new Map()
  return (state) => {
    if (state.voices === lastVoices) return last
    lastVoices = state.voices
    const lines = new Map<number, Set<string>>()
    for (const voice of state.voices) {
      const label = ENGINES.find((engine) => engine.id === voice.engine)?.label ?? voice.engine
      const set = lines.get(voice.note) ?? new Set<string>()
      set.add(`${label} · ${voice.source}`)
      lines.set(voice.note, set)
    }
    const next = new Map([...lines].map(([note, set]) => [note, [...set].join(', ')]))
    const same =
      next.size === last.size && [...next].every(([note, text]) => last.get(note) === text)
    if (!same) last = next
    return last
  }
}

/** The notes the keyboard strip lights: held ones (filled) and pedal-sustained ones (outlined). */
export interface KeyboardNotes {
  readonly held: readonly number[]
  readonly sustained: readonly number[]
}

export function keyboardNotesSelector(): (state: InstrumentState) => KeyboardNotes {
  return voicesSelector((voices) => {
    const notesIn = (state: RackVoice['state']) =>
      new Set(voices.filter((voice) => voice.state === state).map((voice) => voice.note))
    const held = notesIn('held')
    const sustained = [...notesIn('sustained')].filter((note) => !held.has(note))
    const sorted = (notes: Iterable<number>) => [...notes].sort((a, b) => a - b)
    return { held: sorted(held), sustained: sorted(sustained) }
  })
}

/** A param as the window shows it: its local value, else main's; undefined before the snapshot. */
export function selectParam(
  state: InstrumentState,
  engine: EngineId,
  id: string,
): number | undefined {
  return state.local[paramKey(engine, id)]?.value ?? state.rack?.params[engine]?.[id]
}

/**
 * A selector for one engine's params as the window shows them (local values
 * over main's). It hands back the same object until one of them changes: main's
 * own object while nothing is local, else one memoized merge.
 */
export function engineParamsSelector(
  engine: EngineId,
): (state: InstrumentState) => Readonly<Record<string, number>> | undefined {
  const prefix = paramKey(engine, '')
  let lastParams: Readonly<Record<string, number>> | undefined
  let lastLocal: InstrumentState['local'] | undefined
  let lastMerged: Readonly<Record<string, number>> | undefined
  return (state) => {
    const params = state.rack?.params[engine]
    const local = Object.keys(state.local).filter((key) => key.startsWith(prefix))
    if (!params || local.length === 0) return params
    if (params === lastParams && state.local === lastLocal) return lastMerged
    const merged = { ...params }
    for (const key of local) merged[key.slice(prefix.length)] = state.local[key]?.value as number
    lastParams = params
    lastLocal = state.local
    lastMerged = shareEqual(lastMerged, merged)
    return lastMerged
  }
}

/**
 * The arp's step window on the performance strip (47.10): it moves one dot on
 * per new arp voice of the active engine. Stateful across calls (it counts
 * steps), but a re-read of the same voices hands back the same object.
 */
export function arpStepSelector(): (state: InstrumentState) => ArpStep {
  let last = INITIAL_ARP_STEP
  let lastVoices: readonly RackVoice[] | undefined
  let lastEngine: EngineId | undefined
  return (state) => {
    if (state.voices !== lastVoices || state.activeEngine !== lastEngine) {
      lastVoices = state.voices
      lastEngine = state.activeEngine
      last = nextArpStep(last, state.voices, state.activeEngine)
    }
    return last
  }
}
