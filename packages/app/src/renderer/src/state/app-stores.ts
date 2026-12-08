/**
 * The window's stores — one of each, for the app's lifetime — and the hooks
 * components read them with. `startStores()` runs once, before the first
 * render (main.tsx): StrictMode's double mount must not subscribe twice.
 *
 *   instrument  main's mirror: app state, rack, voices, status (+ local edits)
 *   meter       20 Hz meter frames, isolated from everything else
 *   log         the post window's 1000-line ring
 *   input       how the window plays: the typing octave, velocity and layout (app settings)
 *   typingHeld  the notes musical typing holds now (the strip lights them at once)
 *   hold        Hold on or off, and the notes it keeps (#165; session state, not saved)
 *   midi        Web MIDI: its status and the connected inputs (the MIDI indicator)
 *   midiHeld    the notes MIDI holds down now (the strip lights them at once)
 *   k2          the Xone:K2 layout: whether a K2 is taken, and the strips its columns hold
 *   mouseHeld   the note a mouse press on the strip's keys holds now (#167, lit the same way)
 *   layout      what the user's keyboard layout types on each typing key (strip labels)
 *   view        what the panel area shows: the engine panel, or the mixer and its tab (#96)
 *   seqView     what the Sequencer view has selected: the track, the step, the page (#137)
 *   seqEditor   the Sequencer view's step edits over main's pattern, one `seq` request a frame
 *   playhead    where each track is while the transport plays (read at most 4 a second, then carried on the beat grid)
 *   bench       the Bench's patch as main reports it, and the view's own focus (#236)
 */
import type { MeterFrame } from '@usyn/sc-core'
import {
  type ClockState,
  type EngineCommandInput,
  type EngineId,
  emptyPattern,
  type MixSet,
  type ModSet,
  mappingFor,
  SLICE_ENGINE,
} from '@usyn/sc-core/engines'
import type { TypingLayout } from '../../../shared/ipc-contract.js'
import { K2_IDLE, type K2Status } from '../input/k2-controller.js'
import { K2_SOURCE, type K2Action } from '../input/k2-layout.js'
import { type KeyboardLayout, readLayout } from '../input/keyboard-layout.js'
import type { MidiStatus, WebMidiSinks } from '../input/use-web-midi.js'
import type { MidiDevice } from '../input/web-midi.js'
import { usyn } from '../usyn-client.js'
import { type BenchOverrides, type BenchViewState, createBenchEditor } from './bench.js'
import { createHoldReset, type HoldReset, onSessionEnd, tapUnlessMidiClock } from './hold.js'
import {
  createInputActions,
  INITIAL_INPUT_STATE,
  type InputState,
  selectMidiClockOut,
  selectMidiInput,
  selectTypingLayout,
  selectTypingOctave,
  selectTypingVelocity,
  selectXoneK2,
} from './input.js'
import { engineParamsSelector, type InstrumentState, withMix } from './instrument.js'
import { createMirrorStores, storesTarget } from './mirror.js'
import { createMixEditor, type MixOverrides } from './mix-editor.js'
import { createParamEditor } from './param-editor.js'
import { createScopeWatch } from './scope-watch.js'
import { createSeqEditor, type StepOverlay } from './seq-editor.js'
import { createPlayhead, type Heads, type Playhead } from './seq-playhead.js'
import { createSeqViewActions, INITIAL_SEQ_VIEW_STATE, type SeqViewState } from './seq-view.js'
import { shareEqual } from './share.js'
import { createStore, useStore } from './store.js'
import { createSurfaceStore, type SurfaceState } from './surface-status.js'
import { syncWithMain } from './sync.js'
import { createUndo } from './undo.js'
import { createViewActions, INITIAL_VIEW_STATE, type ViewState } from './view.js'

export const mirror = createMirrorStores()
export const inputStore = createStore<InputState>(INITIAL_INPUT_STATE)
export const inputActions = createInputActions(inputStore, usyn)

/** The control surface's status (#98): the Mac window's alone, read in `startStores` only. */
export const surface = createSurfaceStore(usyn)

/** The engine panel or the mixer (#96): the window's own, never main's. */
export const viewStore = createStore<ViewState>(INITIAL_VIEW_STATE)
export const viewActions = createViewActions(viewStore)
/** Main's one scope switch, shared by every place the window shows the scope. */
export const scopeWatch = createScopeWatch((on) => usyn.scope(on))

/** Mixer knob and fader edits: shown at once, one `mix` and one `mod` set per frame at most (#96). */
export const mixEditor = createMixEditor(mirror.instrument, {
  mix: (set: MixSet) => usyn.mix(set),
  mod: (set: ModSet) => usyn.mod(set),
})

const NO_PATTERN = emptyPattern()

/** What the Sequencer view has selected (#137): the window's own, never main's. */
export const seqViewStore = createStore<SeqViewState>(INITIAL_SEQ_VIEW_STATE)
export const seqViewActions = createSeqViewActions(seqViewStore)

/** The Sequencer view's step edits: shown at once, one `seq` request per frame at most (#137). */
export const seqEditor = createSeqEditor(mirror.instrument, { seq: (params) => usyn.seq(params) })

/** The playhead: `seq` position reads at most four a second while it is on, carried forward by the clock between them. */
export const playhead: Playhead = createPlayhead({
  read: () => usyn.seq({}),
  clock: () => mirror.clock.getState(),
  now: () => performance.timeOrigin + performance.now(),
  pattern: () => mirror.instrument.getState().sequencer.pattern ?? NO_PATTERN,
  visibility:
    typeof document === 'undefined'
      ? undefined
      : {
          hidden: () => document.hidden,
          onChange: (listener) => {
            document.addEventListener('visibilitychange', listener)
            return () => document.removeEventListener('visibilitychange', listener)
          },
        },
})

/**
 * The Bench (#236): main's patch and the view's edits. An engine's Bench amount
 * is the mix's, so it goes out as a `mix` set.
 */
export const benchEditor = createBenchEditor({
  bench: (command) => usyn.bench(command),
  // The answer goes into the mirror before the knob lets go of its own value, as the mixer's does.
  input: (amounts) =>
    usyn
      .mix({
        action: 'set',
        strips: Object.fromEntries(
          Object.entries(amounts).map(([engine, toBench]) => [engine, { toBench }]),
        ),
      })
      .then((mix) => mirror.instrument.update((current) => withMix(current, mix))),
})

/** A change main refused or could not take: logged; the mixer keeps showing main's state. */
function sent(what: string, promise: Promise<unknown>): void {
  promise.catch((err: unknown) => {
    console.error(`[usyn] could not set the ${what}: ${err instanceof Error ? err.message : err}`)
  })
}

/** The mixer's one-off changes (a toggle, a pick, an assignment, a learn): fire and forget. */
export const mixActions = {
  mix: (set: Omit<MixSet, 'action'>): void => sent('mix', usyn.mix({ action: 'set', ...set })),
  mod: (set: Omit<ModSet, 'action'>): void =>
    sent('modulation', usyn.mod({ action: 'set', ...set })),
  /** A MIDI learn command (#93): learn (null disarms), unlearn. */
  learn: (cmd: EngineCommandInput): void => sent(`MIDI learn (${cmd.op})`, usyn.engine(cmd)),
}

/**
 * The velocity curve MIDI notes play through (#168): main's state shows what holds. A
 * refusal is logged, and the returned promise rejects with it, so the fixed velocity
 * field can put back what it showed.
 */
export const velocityCurveActions = {
  set: (
    patch: Omit<Extract<EngineCommandInput, { op: 'velocityCurve' }>, 'op'>,
  ): Promise<unknown> => {
    const reply = usyn.engine({ op: 'velocityCurve', ...patch })
    sent('velocity curve', reply)
    return reply
  },
}

/**
 * The notes musical typing holds, in pitch order: the strip lights them the
 * moment a key goes down — before main reports the voice, and with SC off,
 * when the rack plays nothing (#28).
 */
export const typingHeldStore = createStore<readonly number[]>([])
export const showTypingHeld = (notes: readonly number[]): void => typingHeldStore.set(notes)

/**
 * Hold (#165): backslash or the strip's tag flips it, and musical typing listens. Session
 * state, never saved: a new window starts with it off.
 */
export const holdStore = createStore<boolean>(false)
export const toggleHold = (): void => holdStore.set(!holdStore.getState())
/** The notes Hold keeps, in pitch order: the strip shows them in their own state. */
export const holdNotesStore = createStore<readonly number[]>([])
export const showHoldNotes = (notes: readonly number[]): void => holdNotesStore.set(notes)

/**
 * Musical typing releases what Hold keeps (the typing source's `releaseSource`) on Panic
 * (`forgetHold`, App.tsx) and SC stopping. Hold itself stays on.
 */
const holdResetSignal = createHoldReset()
export const holdReset: HoldReset = holdResetSignal
export const forgetHold = (): void => holdResetSignal.fire()
onSessionEnd(mirror.instrument, forgetHold)

/**
 * Backquote's tap of tap tempo (#165), the Tap button's own path. Under MIDI clock the
 * button is disabled, and so is the key: the external clock sets the tempo.
 */
export function tapTempo(): void {
  tapUnlessMidiClock(mirror.clock.getState(), mirror.instrument.getState(), () => {
    usyn.tapClock().catch((err: unknown) => {
      console.error(`[usyn] could not tap the tempo: ${err instanceof Error ? err.message : err}`)
    })
  })
}

/** Web MIDI as the window has it: whether it plays, and the inputs connected now. */
export interface MidiState {
  readonly status: MidiStatus
  /** Why it is unavailable (no Web MIDI, or access refused); null otherwise. */
  readonly reason: string | null
  readonly devices: readonly MidiDevice[]
  /** The outputs connected now, for the clock out picker (#134). */
  readonly outputs: readonly MidiDevice[]
}

export const midiStore = createStore<MidiState>({
  status: 'pending',
  reason: null,
  devices: [],
  outputs: [],
})

/** The notes MIDI holds down, in pitch order: lit at once, SC up or not (like typing's). */
export const midiHeldStore = createStore<readonly number[]>([])

/** The note a mouse press on the strip's keys holds (#167): lit at once, SC up or not. */
export const mouseHeldStore = createStore<readonly number[]>([])
export const showMouseHeld = (notes: readonly number[]): void => mouseHeldStore.set(notes)

/** The Xone:K2 layout as the window shows it: the mixer marks the page's strips. */
export const k2Store = createStore<K2Status>(K2_IDLE)

/** The active engine's params as the window shows them, one memoized selector an engine. */
const k2ParamSelectors = new Map<EngineId, ReturnType<typeof engineParamsSelector>>()
function k2Params(engine: EngineId): ReturnType<typeof engineParamsSelector> {
  let selector = k2ParamSelectors.get(engine)
  if (!selector) {
    selector = engineParamsSelector(engine)
    k2ParamSelectors.set(engine, selector)
  }
  return selector
}

/** What a K2 control asks for, sent the way the window's own controls send it. */
function k2Act(action: K2Action): void {
  switch (action.type) {
    case 'edit':
      mixEditor.set(action.edit, action.value)
      return
    case 'strip':
      mixActions.mix({ strips: { [action.engine]: action.change } })
      return
    case 'select':
      sent('active engine', usyn.engine({ op: 'select', engine: action.engine }))
      return
    case 'volume':
      sent('volume', usyn.setVolume(action.db))
      return
    case 'seq':
      sent('sequencer', seqEditor.request(action.params, 'the K2'))
      return
    case 'tempo':
      sent('tempo', usyn.setClock({ bpm: action.bpm }))
      return
    case 'tap':
      tapTempo()
      return
    case 'param':
      paramEditor.set(action.engine, action.id, action.value)
      return
    case 'perform':
      sent('performance', usyn.perform({ action: 'set', performance: action.patch }))
      return
    case 'transpose':
      sent('transpose', usyn.perform({ action: 'set', transpose: action.semitones }))
      return
    case 'arp':
      sent('arp', usyn.setArp(action.patch))
      return
    case 'hold':
      toggleHold()
      return
    case 'octave':
      inputActions.setOctave(action.octave)
      return
    case 'note':
      sent(
        'K2 pad',
        usyn.engine(
          action.on
            ? { op: 'noteOn', note: action.note, velocity: action.velocity, source: K2_SOURCE }
            : { op: 'noteOff', note: action.note, source: K2_SOURCE },
        ),
      )
      return
    case 'pad':
      sent(
        'K2 pad',
        usyn.engine(
          action.on
            ? {
                op: 'pad',
                degree: action.degree,
                on: true,
                octave: action.octave,
                velocity: action.velocity,
                source: K2_SOURCE,
              }
            : { op: 'pad', degree: action.degree, on: false, source: K2_SOURCE },
        ),
      )
      return
    case 'releaseNotes':
      sent('K2 pads', usyn.engine({ op: 'releaseSource', source: K2_SOURCE }))
      return
  }
}

const midiActivityListeners = new Set<() => void>()

/**
 * A MIDI message arrived. Not a store: the indicator's LED blinks from it
 * straight in the DOM, so a stream of messages re-renders nothing.
 */
export const midiActivity = {
  subscribe(listener: () => void): () => void {
    midiActivityListeners.add(listener)
    return () => {
      midiActivityListeners.delete(listener)
    }
  },
}

// MIDI's flush of its waiting bend and mod while it is connected; nothing before or after.
let flushMidiWheelsNow: () => void = () => {}

/**
 * Musical typing calls it before each bend or mod it sends (#163): MIDI's wheel values wait for
 * the next frame, and an older one sent after a key's would win over the last mover.
 */
export const flushMidiWheels = (): void => flushMidiWheelsNow()

/** Where Web MIDI (input/use-web-midi.ts) reads its input choice and reports to — one, stable object. */
export const midiSinks: WebMidiSinks = {
  wheels: {
    register: (flush) => {
      flushMidiWheelsNow = flush
      return () => {
        if (flushMidiWheelsNow === flush) flushMidiWheelsNow = () => {}
      }
    },
  },
  selection: {
    get: () => selectMidiInput(inputStore.getState()),
    subscribe: (listener) => inputStore.subscribe(listener),
  },
  // MIDI clock out (#134): the saved output, and main's grid for it.
  clockOutSelection: {
    get: () => selectMidiClockOut(inputStore.getState()),
    subscribe: (listener) => inputStore.subscribe(listener),
  },
  clockOutGrid: {
    get: () => mirror.clockOut.getState(),
    subscribe: (listener) => mirror.clockOut.subscribe(listener),
  },
  onOutputs: (outputs) => {
    const state = midiStore.getState()
    const shared = shareEqual(state.outputs, outputs)
    if (shared !== state.outputs) midiStore.set({ ...state, outputs: shared })
  },
  // The mirror's clock: unknown (undefined) until main's snapshot is in.
  clockSource: {
    get: () => mirror.clock.getState()?.source,
    subscribe: (listener) => mirror.clock.subscribe(listener),
  },
  onStatus: (status, reason) => {
    const state = midiStore.getState()
    if (state.status !== status || state.reason !== reason) {
      midiStore.set({ ...state, status, reason })
    }
  },
  onDevices: (devices) => {
    const state = midiStore.getState()
    const shared = shareEqual(state.devices, devices)
    if (shared !== state.devices) midiStore.set({ ...state, devices: shared })
  },
  // A controller crosses to main only for a knob that learned it, or while one waits (#93);
  // before the snapshot, every one does (nothing is known yet).
  ccWanted: (channel, controller) => {
    const learn = mirror.instrument.getState().rack?.midiLearn
    return !learn || learn.learning !== null || mappingFor(learn, channel, controller) !== undefined
  },
  onActivity: () => {
    for (const listener of [...midiActivityListeners]) listener()
  },
  onHeld: (notes) => midiHeldStore.set(notes),
  k2: {
    setting: {
      get: () => selectXoneK2(inputStore.getState()),
      subscribe: (listener) => inputStore.subscribe(listener),
    },
    onChannel: (channel) => inputActions.setXoneK2({ channel }),
    view: {
      get: () => {
        const state = mirror.instrument.getState()
        const { rack, activeEngine, app, sequencer } = state
        const clock = mirror.clock.getState()
        return {
          strips: rack?.strips ?? null,
          macros: rack?.modulation.macros ?? null,
          activeEngine,
          masterVolumeDb: app.masterVolumeDb,
          seq: sequencer,
          clock: clock ? { bpm: clock.bpm, internal: clock.source === 'internal' } : null,
          params: k2Params(activeEngine)(state) ?? null,
          perform: app.perform,
          hold: holdStore.getState(),
          octave: selectTypingOctave(inputStore.getState()),
          slices: rack?.slices?.[SLICE_ENGINE]?.points.length ?? 0,
        }
      },
      subscribe: (listener) => {
        const offInstrument = mirror.instrument.subscribe(listener)
        const offClock = mirror.clock.subscribe(listener)
        const offHold = holdStore.subscribe(listener)
        const offInput = inputStore.subscribe(listener)
        return () => {
          offInstrument()
          offClock()
          offHold()
          offInput()
        }
      },
    },
    act: k2Act,
    onStatus: (status) => k2Store.set(status),
  },
}

/** Null until the Keyboard API answers, and if it never does: the strip shows US labels. */
export const layoutStore = createStore<KeyboardLayout | null>(null)

/** Read the keyboard layout again; an unchanged one keeps its reference. */
async function loadLayout(): Promise<void> {
  // Chromium's Keyboard API; TypeScript's DOM lib doesn't declare it.
  const layout = await readLayout((navigator as { keyboard?: unknown }).keyboard)
  // A failed read keeps the last layout read: the user's keyboard did not change.
  if (layout) layoutStore.set(shareEqual(layoutStore.getState(), layout))
}

/** Knob edits: shown at once, sent to main at most once per frame (the engine panel's controls). */
export const paramEditor = createParamEditor(mirror.instrument, (cmd) => usyn.engine(cmd))

/** Undo and redo for the knobs (#221): the Mac's; the surface page keeps no history. */
const undo = createUndo({
  instrument: mirror.instrument,
  flush: () => paramEditor.flush(),
  send: (cmd) => usyn.engine(cmd),
})
export const undoStore = undo.store
export const undoActions = undo.actions

/** The typing octave now, read outside React (musical typing's key handlers). */
export const readTypingOctave = (): number => selectTypingOctave(inputStore.getState())

/** The typing velocity now, read the same way (C / V and every typed note, #163). */
export const readTypingVelocity = (): number => selectTypingVelocity(inputStore.getState())

/** The typing layout now, read the same way (which note each playing key starts, #166). */
export const readTypingLayout = (): TypingLayout => selectTypingLayout(inputStore.getState())

export function useInstrument<T>(selector: (state: InstrumentState) => T): T {
  return useStore(mirror.instrument, selector)
}

export function useSurface<T>(selector: (state: SurfaceState) => T): T {
  return useStore(surface.store, selector)
}

export function useInput<T>(selector: (state: InputState) => T): T {
  return useStore(inputStore, selector)
}

export function useSeqView<T>(selector: (state: SeqViewState) => T): T {
  return useStore(seqViewStore, selector)
}

/** The step overlay: the steps the view shows over main's while an edit is in flight. */
export function useStepOverlay(): StepOverlay {
  return useStore(seqEditor.overlay, itself)
}

/** Where the tracks' playheads are now. */
export function usePlayheads<T>(selector: (heads: Heads) => T): T {
  return useStore(playhead.heads, selector)
}

export function useView<T>(selector: (state: ViewState) => T): T {
  return useStore(viewStore, selector)
}

/** The value the mixer shows for an edit key: the window's own while a drag holds it, else undefined. */
export function useMixOverride(key: string): number | undefined {
  return useStore(mixEditor.overrides, (overrides: MixOverrides) => overrides[key])
}

export function useBench<T>(selector: (state: BenchViewState) => T): T {
  return useStore(benchEditor.store, selector)
}

/** The value the Bench view shows for an edit key while a drag holds it. */
export function useBenchOverride(key: string): number | undefined {
  return useStore(benchEditor.overrides, (overrides: BenchOverrides) => overrides[key])
}

const itself = <T>(value: T): T => value

/** The clock as its last `clock` event had it (beat, lock, tempo); null before the snapshot. */
export function useClock(): ClockState | null {
  return useStore(mirror.clock, itself)
}

export function useMeterFrame(): MeterFrame | null {
  return useStore(mirror.meter, itself)
}

export function useLogLines(): readonly string[] {
  return useStore(mirror.log, itself)
}

/** How many error lines the window has seen in the post log (the Code button's badge). */
export function useErrorCount(): number {
  return useStore(mirror.errors, itself)
}

/** Mirror main into the stores and read the settings — once, before the first render. */
export function startStores(): void {
  const base = storesTarget(mirror)
  syncWithMain(
    usyn,
    {
      snapshot: base.snapshot,
      // The surface's status is its own store's: the instrument's reducer never hears of it.
      // So is the Bench's patch: the Bench view's store.
      event: (event) => {
        if (event.kind === 'surface') surface.apply(event.surface)
        else if (event.kind === 'bench') benchEditor.apply(event.patch, event.name)
        else base.event(event)
      },
    },
    (err) => {
      console.error(`[usyn] could not read the instrument's state from main: ${errorText(err)}`)
    },
  )
  void surface.load()
  void benchEditor.load()
  inputActions.load().catch((err: unknown) => {
    console.error(`[usyn] could not read the settings: ${errorText(err)}`)
  })
  // The layout can change while the window is in the background (an input-source
  // switch): read it again each time the window comes back.
  void loadLayout()
  window.addEventListener('focus', () => void loadLayout())
}

/**
 * The control surface's start (#98): mirror the Mac, and nothing else. It has
 * no settings to read and no keyboard to play, so neither is asked for.
 */
export function startSurfaceStores(): void {
  syncWithMain(usyn, storesTarget(mirror), (err) => {
    console.error(`[usyn] could not read the instrument's state from the Mac: ${errorText(err)}`)
  })
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
