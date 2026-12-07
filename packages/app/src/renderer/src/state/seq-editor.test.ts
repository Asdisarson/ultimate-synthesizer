import {
  emptyPattern,
  emptySeqSnapshot,
  type SeqParams,
  type SeqState,
  type Step,
  withStep,
} from '@usyn/sc-core/engines'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withNoteToggled } from '../lib/sequencer-view.js'
import { FakeFrames } from './fake-frames.js'
import { INITIAL_INSTRUMENT_STATE, type InstrumentState } from './instrument.js'
import { buildStepsRequest, createSeqEditor, overlayKey, type SeqEditSends } from './seq-editor.js'
import { createStore } from './store.js'

const EMPTY: Step = { notes: [], probability: 1, nudge: 0 }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function answer(): SeqState {
  return { ...emptySeqSnapshot(), pattern: emptyPattern(), position: null } as SeqState
}

function setup(sends?: Partial<SeqEditSends>) {
  const store = createStore<InstrumentState>({
    ...INITIAL_INSTRUMENT_STATE,
    sequencer: { ...emptySeqSnapshot(), pattern: emptyPattern() },
  })
  const frames = new FakeFrames()
  const calls: SeqParams[] = []
  const seq = vi.fn(async (params: SeqParams) => {
    calls.push(params)
    return answer()
  })
  const editor = createSeqEditor(store, { seq, ...sends }, frames)
  return { store, frames, calls, seq, editor }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createSeqEditor', () => {
  it('shows an edit at once and sends nothing until the frame', () => {
    const { editor, frames, seq } = setup()
    const { step } = editor.change('fm', 2, (s) => withNoteToggled(s, 60))
    expect(editor.read('fm', 2)).toBe(step)
    expect(seq).not.toHaveBeenCalled()
    frames.frame()
    expect(seq).toHaveBeenCalledTimes(1)
  })

  it('folds a frame of edits into one request, a step touched twice once', () => {
    const { editor, frames, calls } = setup()
    editor.change('fm', 2, (s) => withNoteToggled(s, 60))
    editor.change('fm', 2, (s) => withNoteToggled(s, 64))
    editor.change('fm', 5, (s) => withNoteToggled(s, 60))
    frames.frame()
    expect(calls).toHaveLength(1)
    const edits = calls[0]?.steps ?? []
    expect(edits).toHaveLength(2)
    const first = edits[0]
    expect(first).toMatchObject({ op: 'step', index: 2 })
    // built over the overlay: both notes survive
    expect(first && 'notes' in first ? (first.notes ?? []).map((n) => n.note) : []).toEqual([
      60, 64,
    ])
  })

  it('sends a step that holds nothing as a clear', () => {
    const { editor, frames, calls } = setup()
    editor.change('fm', 1, (s) => withNoteToggled(s, 60))
    editor.change('fm', 1, (s) => withNoteToggled(s, 60))
    frames.frame()
    expect(calls[0]?.steps?.[0]).toMatchObject({ op: 'clearStep', index: 1 })
  })

  it('keeps the overlay while a drag is held and after sends, drops it on release', async () => {
    const { editor, frames } = setup()
    const { target } = editor.change('fm', 0, (s) => withNoteToggled(s, 60), true)
    frames.frame()
    await settle()
    expect(overlayKey(target) in editor.overlay.getState()).toBe(true)
    editor.release(target)
    await settle()
    expect(overlayKey(target) in editor.overlay.getState()).toBe(false)
  })

  it('drops a click’s overlay once main has answered', async () => {
    const hold = deferred<SeqState>()
    const { editor, frames } = setup({ seq: () => hold.promise })
    const { target } = editor.change('fm', 0, (s) => withNoteToggled(s, 60))
    frames.frame()
    expect(overlayKey(target) in editor.overlay.getState()).toBe(true)
    hold.resolve(answer())
    await settle()
    expect(overlayKey(target) in editor.overlay.getState()).toBe(false)
  })

  it('applies main’s answer to the mirror', async () => {
    const reply = { ...answer(), playing: true }
    const { editor, frames, store } = setup({ seq: async () => reply })
    editor.change('fm', 0, (s) => withNoteToggled(s, 60))
    frames.frame()
    await settle()
    expect(store.getState().sequencer.playing).toBe(true)
  })

  it('drops the overlay and logs when main refuses', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { editor, frames } = setup({
      seq: async () => {
        throw new Error('refused')
      },
    })
    const { target } = editor.change('fm', 0, (s) => withNoteToggled(s, 60), true)
    frames.frame()
    await settle()
    expect(overlayKey(target) in editor.overlay.getState()).toBe(false)
    expect(error).toHaveBeenCalled()
  })

  it('sends waiting step edits before another request', async () => {
    const { editor, calls } = setup()
    editor.change('fm', 0, (s) => withNoteToggled(s, 60))
    await editor.request({ transport: { play: true } } as SeqParams, 'transport')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.steps).toBeDefined()
    expect(calls[1]?.transport).toBeDefined()
  })

  it('answers null and logs when a one-off request is refused', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { editor } = setup({
      seq: async () => {
        throw new Error('no')
      },
    })
    expect(await editor.request({ mutes: { fm: true } } as SeqParams, 'mutes')).toBeNull()
    expect(error).toHaveBeenCalled()
  })

  it('reads main’s step when there is no overlay', () => {
    const base = emptyPattern()
    const { store, editor } = setup()
    const step = withNoteToggled(EMPTY, 67)
    store.update((s) => ({
      ...s,
      sequencer: {
        ...s.sequencer,
        pattern: {
          ...base,
          tracks: {
            ...base.tracks,
            fm: withStep(base.tracks.fm, 3, step),
          },
        },
      },
    }))
    expect(editor.read('fm', 3).notes[0]?.note).toBe(67)
  })
})

describe('createSeqEditor: the target a gesture was given (#137 review)', () => {
  it('keeps the slot a change was given when main\u2019s live slot moves mid-drag, and releases exactly that overlay', async () => {
    const { editor, frames, store } = setup()
    const { target } = editor.change('fm', 0, (s) => withNoteToggled(s, 60), true)
    expect(target.slot).toBe(0)
    store.update((s) => ({ ...s, sequencer: { ...s.sequencer, current: 3 } }))
    const next = editor.change('fm', 0, (s) => withNoteToggled(s, 64), true, target.slot)
    expect(next.target).toEqual(target)
    frames.frame()
    await settle()
    expect(Object.keys(editor.overlay.getState())).toEqual([overlayKey(target)])
    editor.release(next.target)
    await settle()
    expect(editor.overlay.getState()).toEqual({})
  })

  it('reads a step of the slot it is asked about', () => {
    const { editor, store } = setup()
    editor.change('fm', 2, (s) => withNoteToggled(s, 60), true, 0)
    store.update((s) => ({ ...s, sequencer: { ...s.sequencer, current: 5 } }))
    expect(editor.read('fm', 2, 0).notes).toHaveLength(1)
    expect(editor.read('fm', 2).notes).toHaveLength(0)
  })
})

describe('createSeqEditor: requests answer in the order they were sent (#137 review)', () => {
  it('sends the next request only after the last one answered, so a late answer never lands over a newer one', async () => {
    const first = deferred<SeqState>()
    const second = deferred<SeqState>()
    const order: string[] = []
    const answers = [first, second]
    const { editor, store } = setup({
      seq: (params) => {
        order.push(Object.keys(params).join(','))
        const next = answers.shift()
        return (next ?? deferred<SeqState>()).promise
      },
    })
    const a = editor.request({ mutes: { fm: true } } as SeqParams)
    const b = editor.request({ record: true } as SeqParams)
    await settle()
    expect(order).toEqual(['mutes'])
    first.resolve({ ...answer(), playing: false })
    await a
    await settle()
    expect(order).toEqual(['mutes', 'record'])
    second.resolve({ ...answer(), recordArmed: true })
    await b
    expect(store.getState().sequencer.recordArmed).toBe(true)
  })
})

describe('buildStepsRequest', () => {
  it('is null for an empty batch', () => {
    expect(buildStepsRequest(new Map())).toBeNull()
  })
})
