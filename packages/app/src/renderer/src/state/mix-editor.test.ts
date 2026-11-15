import {
  DEFAULT_MODULATION,
  defaultMixState,
  type MixSet,
  type MixState,
  type ModSet,
  type ModState,
  mixParamsSchema,
  modParamsSchema,
} from '@usyn/sc-core/engines'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UiSnapshot } from '../../../shared/ipc-contract.js'
import { FakeFrames } from './fake-frames.js'
import {
  applyEvent,
  applySnapshot,
  INITIAL_INSTRUMENT_STATE,
  type InstrumentState,
} from './instrument.js'
import {
  buildMixSet,
  buildModSet,
  createMixEditor,
  editKey,
  type MixEdit,
  type MixEditorSends,
} from './mix-editor.js'
import { createStore } from './store.js'

const LEVEL: MixEdit = { kind: 'strip', engine: 'fm', control: 'levelDb' }
const LEVEL_KEY = 'strip:fm:levelDb'

function mixAnswer(levelDb: number): MixState {
  const mix = defaultMixState()
  return { ...mix, strips: { ...mix.strips, fm: { ...mix.strips.fm, levelDb } } }
}

/** A send whose answer the test resolves by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

function setup(sends?: Partial<MixEditorSends>) {
  const store = createStore<InstrumentState>(
    applySnapshot(INITIAL_INSTRUMENT_STATE, {
      seq: 1,
      state: INITIAL_INSTRUMENT_STATE.app,
      engine: { activeEngine: 'fm', params: { fm: {} } } as never,
      voices: [],
      status: null,
      postLog: [],
      storage: null,
      deviceNotice: null,
    } as unknown as UiSnapshot),
  )
  const mix = vi.fn(async (_set: MixSet) => mixAnswer(-6))
  const mod = vi.fn(
    async (_set: ModSet): Promise<ModState> => ({ ...DEFAULT_MODULATION, macros: [0.5] }),
  )
  const frames = new FakeFrames()
  const editor = createMixEditor(store, { mix, mod, ...sends }, frames)
  return { store, editor, frames, mix, mod }
}

afterEach(() => vi.restoreAllMocks())

describe('createMixEditor', () => {
  it('shows a drag at once in the overrides and sends nothing before a frame', () => {
    const { editor, frames, mix, mod } = setup()
    editor.drag(LEVEL, -6)
    expect(editor.overrides.getState()).toEqual({ [LEVEL_KEY]: -6 })
    expect(mix).not.toHaveBeenCalled()
    expect(mod).not.toHaveBeenCalled()
    frames.frame()
    expect(mix).toHaveBeenCalledTimes(1)
  })

  it('folds every mix edit of a frame into one mix set the wire accepts', () => {
    const { editor, frames, mix, mod } = setup()
    editor.drag({ kind: 'strip', engine: 'fm', control: 'levelDb' }, -6)
    editor.drag({ kind: 'strip', engine: 'fm', control: 'pan' }, 0.5)
    editor.drag({ kind: 'strip', engine: 'subtractive', control: 'levelDb' }, -3)
    editor.drag({ kind: 'insert', engine: 'fm', slot: 1, param: 'rateHz' }, 0.3)
    editor.drag({ kind: 'reverb', field: 'size' }, 0.8)
    editor.drag({ kind: 'master', field: 'highDb' }, -3)
    frames.frame()

    expect(mix).toHaveBeenCalledTimes(1)
    expect(mod).not.toHaveBeenCalled()
    const sent = mix.mock.calls[0]?.[0]
    expect(sent).toEqual({
      action: 'set',
      strips: { fm: { levelDb: -6, pan: 0.5 }, subtractive: { levelDb: -3 } },
      inserts: { fm: [{ slot: 1, params: { rateHz: 0.3 } }] },
      returns: { reverb: { size: 0.8 } },
      master: { highDb: -3 },
    })
    expect(mixParamsSchema.safeParse(sent).success).toBe(true)
  })

  it('sends a macro, an LFO rate, a follower time and a depth as one mod set the wire accepts', () => {
    const { editor, frames, mix, mod } = setup()
    const target = { kind: 'strip', engine: 'fm', control: 'pan' } as const
    editor.drag({ kind: 'macro', index: 2 }, 0.4)
    editor.drag({ kind: 'lfoRate', index: 1 }, 2.5)
    editor.drag({ kind: 'follower', field: 'attackMs' }, 20)
    editor.drag({ kind: 'depth', source: { kind: 'lfo', index: 0 }, target }, 0.5)
    frames.frame()

    expect(mix).not.toHaveBeenCalled()
    expect(mod).toHaveBeenCalledTimes(1)
    const sent = mod.mock.calls[0]?.[0]
    expect(sent).toEqual({
      action: 'set',
      macros: [{ index: 2, value: 0.4 }],
      lfos: [{ index: 1, rateHz: 2.5 }],
      follower: { attackMs: 20 },
      assign: [{ source: { kind: 'lfo', index: 0 }, target, depth: 0.5 }],
    })
    expect(modParamsSchema.safeParse(sent).success).toBe(true)
  })

  it('sends one mix set and one mod set when a frame holds both kinds', () => {
    const { editor, frames, mix, mod } = setup()
    editor.drag(LEVEL, -6)
    editor.drag({ kind: 'macro', index: 0 }, 0.5)
    frames.frame()
    expect(mix).toHaveBeenCalledTimes(1)
    expect(mod).toHaveBeenCalledTimes(1)
  })

  it('keeps the latest value of a key within a frame', () => {
    const { editor, frames, mix } = setup()
    editor.drag(LEVEL, -20)
    editor.drag(LEVEL, -9)
    frames.frame()
    expect(mix.mock.calls).toEqual([[{ action: 'set', strips: { fm: { levelDb: -9 } } }]])
  })

  it('sends at once on release and drops the override only after the send resolves', async () => {
    const answer = deferred<MixState>()
    const send = vi.fn(() => answer.promise)
    const { editor, frames } = setup({ mix: send })
    editor.drag(LEVEL, -6)
    editor.release(LEVEL)
    expect(send).toHaveBeenCalledTimes(1)
    expect(frames.pending.size).toBe(0)
    expect(editor.overrides.getState()).toEqual({ [LEVEL_KEY]: -6 })

    answer.resolve(mixAnswer(-6))
    await settle()
    expect(editor.overrides.getState()).toEqual({})
  })

  it('lands the answered state in the store before the override goes', async () => {
    const answer = deferred<MixState>()
    const { editor, store } = setup({ mix: vi.fn(() => answer.promise) })
    const seen: number[] = []
    editor.overrides.subscribe(() => {
      if (!(LEVEL_KEY in editor.overrides.getState())) {
        seen.push(store.getState().app.mix.strips.fm.levelDb)
      }
    })
    editor.drag(LEVEL, -6)
    editor.release(LEVEL)
    answer.resolve(mixAnswer(-6))
    await settle()
    expect(store.getState().app.mix.strips.fm.levelDb).toBe(-6)
    expect(seen).toEqual([-6])
  })

  it('holds the override while the drag is held, even after a send resolves', async () => {
    const { editor, frames, store } = setup()
    editor.drag(LEVEL, -6)
    frames.frame()
    await settle()
    expect(store.getState().app.mix.strips.fm.levelDb).toBe(-6)
    expect(editor.overrides.getState()).toEqual({ [LEVEL_KEY]: -6 })
    editor.release(LEVEL)
    expect(editor.overrides.getState()).toEqual({})
  })

  it('drops the override, logs once and leaves the store alone when a send is refused', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { editor, frames, store } = setup({
      mix: vi.fn(async () => {
        throw new Error('slot 1 is empty')
      }),
    })
    const before = store.getState()
    editor.drag(LEVEL, -6)
    frames.frame()
    await settle()
    expect(editor.overrides.getState()).toEqual({})
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]?.[0]).toContain('slot 1 is empty')
    expect(store.getState()).toBe(before)
  })

  it('keeps a one-off set only until the answer', async () => {
    const answer = deferred<MixState>()
    const { editor, frames } = setup({ mix: vi.fn(() => answer.promise) })
    editor.set(LEVEL, -6)
    expect(editor.overrides.getState()).toEqual({ [LEVEL_KEY]: -6 })
    frames.frame()
    expect(editor.overrides.getState()).toEqual({ [LEVEL_KEY]: -6 })
    answer.resolve(mixAnswer(-6))
    await settle()
    expect(editor.overrides.getState()).toEqual({})
  })
})

describe('a held control over the other screen’s changes (#110)', () => {
  /** What the mixer shows for the level: the editor's override over main's state. */
  const shown = (
    editor: ReturnType<typeof setup>['editor'],
    store: ReturnType<typeof setup>['store'],
  ) => editor.overrides.getState()[LEVEL_KEY] ?? store.getState().app.mix.strips.fm.levelDb
  /** The `mix` event main broadcasts whoever made the change (it carries no origin). */
  const remote = (store: ReturnType<typeof setup>['store'], levelDb: number, seq: number) =>
    store.update((state) => applyEvent(state, { kind: 'mix', mix: mixAnswer(levelDb), seq }))

  it('shows the finger’s value while a remote change lands, and the last move once it lets go', async () => {
    const { editor, frames, store } = setup()
    editor.drag(LEVEL, -6)
    frames.frame()
    await settle()
    remote(store, -20, 100)
    // The remote value is main's now, but the held fader keeps showing the finger's.
    expect(store.getState().app.mix.strips.fm.levelDb).toBe(-20)
    expect(shown(editor, store)).toBe(-6)

    editor.drag(LEVEL, -4)
    expect(shown(editor, store)).toBe(-4)

    editor.release(LEVEL)
    frames.frame()
    await settle()
    // Every send answered: the override is gone and main's value shows. The editor's own
    // answer (-6, from the stub) was the last word main spoke.
    expect(editor.overrides.getState()).toEqual({})
    expect(shown(editor, store)).toBe(store.getState().app.mix.strips.fm.levelDb)
  })

  it('shows a remote change made after the release at once', async () => {
    const { editor, frames, store } = setup()
    editor.drag(LEVEL, -6)
    frames.frame()
    editor.release(LEVEL)
    await settle()
    remote(store, -30, 100)
    expect(shown(editor, store)).toBe(-30)
  })

  it('holds a knob the same way: a macro dragged ignores the other screen’s value until release', async () => {
    const { editor, frames, store } = setup()
    const macro: MixEdit = { kind: 'macro', index: 0 }
    editor.drag(macro, 0.9)
    frames.frame()
    await settle()
    store.update((state) =>
      applyEvent(state, { kind: 'mod', mod: { ...DEFAULT_MODULATION, macros: [0.1] }, seq: 100 }),
    )
    expect(editor.overrides.getState()['macro:0']).toBe(0.9)
    editor.release(macro)
    expect(editor.overrides.getState()).toEqual({})
    expect(store.getState().app.mod.macros[0]).toBe(0.1)
  })
})

describe('editKey', () => {
  it('gives every kind of edit its own key', () => {
    const target = { kind: 'param', engine: 'fm', param: 'index' } as const
    const edits: MixEdit[] = [
      LEVEL,
      { kind: 'strip', engine: 'fm', control: 'pan' },
      { kind: 'insert', engine: 'fm', slot: 1, param: 'rateHz' },
      { kind: 'reverb', field: 'size' },
      { kind: 'delay', field: 'feedback' },
      { kind: 'master', field: 'highDb' },
      { kind: 'macro', index: 3 },
      { kind: 'lfoRate', index: 3 },
      { kind: 'follower', field: 'attackMs' },
      { kind: 'depth', source: { kind: 'macro', index: 0 }, target },
    ]
    const keys = edits.map(editKey)
    expect(new Set(keys).size).toBe(edits.length)
    expect(keys).toContain('insert:fm:1:rateHz')
    expect(keys).toContain('lfo:3:rateHz')
    expect(keys).toContain('depth:param:fm:index')
  })
})

describe('buildMixSet and buildModSet', () => {
  it('return no set for a batch of the other kind', () => {
    const modBatch = new Map([
      ['macro:0', { edit: { kind: 'macro', index: 0 } as MixEdit, value: 0.5 }],
    ])
    expect(buildMixSet(modBatch)).toEqual({ set: null, keys: [] })
    const mixBatch = new Map([[LEVEL_KEY, { edit: LEVEL, value: -6 }]])
    expect(buildModSet(mixBatch)).toEqual({ set: null, keys: [] })
  })
})
