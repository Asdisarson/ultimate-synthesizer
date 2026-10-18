import { describe, expect, it, vi } from 'vitest'
import type { IpcEvent, UiSnapshot } from '../../../shared/ipc-contract.js'
import { FakeFrames } from './fake-frames.js'
import {
  applyEvent,
  applySnapshot,
  INITIAL_INSTRUMENT_STATE,
  type InstrumentState,
  selectParam,
} from './instrument.js'
import { createParamEditor } from './param-editor.js'
import { createStore } from './store.js'

const RACK_PARAMS = {
  subtractive: { cutoff: 800, res: 0.2 },
  fm: { index: 2 },
}

function setup(send = vi.fn(async (_cmd: unknown) => ({}))) {
  const store = createStore<InstrumentState>(
    applySnapshot(INITIAL_INSTRUMENT_STATE, {
      seq: 1,
      state: INITIAL_INSTRUMENT_STATE.app,
      engine: { activeEngine: 'subtractive', params: RACK_PARAMS } as never,
      voices: [],
      status: null,
      postLog: [],
    } satisfies UiSnapshot),
  )
  const frames = new FakeFrames()
  const editor = createParamEditor(store, send, frames)
  let seq = 1
  const fromMain = (event: IpcEvent) =>
    store.update((state) => applyEvent(state, { ...event, seq: ++seq }))
  const echo = (engine: string, params: Record<string, number>) =>
    fromMain({ kind: 'params', engine: engine as never, params, origin: 'ui' })
  const shown = (engine: 'subtractive' | 'fm', id: string) =>
    selectParam(store.getState(), engine, id)
  return { store, frames, editor, send, echo, fromMain, shown }
}

describe('createParamEditor', () => {
  it('shows a drag at once and sends at most once per frame, with the latest value, one command per engine', () => {
    const { frames, editor, send, shown } = setup()
    editor.drag('subtractive', 'cutoff', 500)
    editor.drag('subtractive', 'cutoff', 700)
    editor.drag('subtractive', 'res', 0.4)
    editor.drag('fm', 'index', 5)
    expect(shown('subtractive', 'cutoff')).toBe(700)
    expect(send).not.toHaveBeenCalled()

    frames.frame()

    expect(send.mock.calls).toEqual([
      [{ op: 'setParams', engine: 'subtractive', params: { cutoff: 700, res: 0.4 } }],
      [{ op: 'setParams', engine: 'fm', params: { index: 5 } }],
    ])
  })

  it('keeps the dragged value while the echoes of its earlier sends come back', () => {
    const { frames, editor, echo, shown } = setup()
    editor.drag('subtractive', 'cutoff', 500)
    frames.frame()
    editor.drag('subtractive', 'cutoff', 900)

    echo('subtractive', { cutoff: 500 })

    expect(shown('subtractive', 'cutoff')).toBe(900)
  })

  it('sends the last value at once on release, and shows main’s value again once it is echoed', () => {
    const { frames, editor, send, echo, fromMain, shown } = setup()
    editor.drag('subtractive', 'cutoff', 500)
    frames.frame()
    editor.drag('subtractive', 'cutoff', 900)

    editor.release('subtractive', 'cutoff')

    expect(send).toHaveBeenLastCalledWith({
      op: 'setParams',
      engine: 'subtractive',
      params: { cutoff: 900 },
    })
    expect(frames.pending.size).toBe(0)
    echo('subtractive', { cutoff: 500 })
    expect(shown('subtractive', 'cutoff')).toBe(900)
    echo('subtractive', { cutoff: 900 })
    fromMain({ kind: 'params', engine: 'subtractive', params: { cutoff: 1500 }, origin: 'mcp' })
    expect(shown('subtractive', 'cutoff')).toBe(1500)
  })

  it('sets a one-off value (a click) the same way: shown at once, sent with the frame', () => {
    const { frames, editor, send, echo, shown } = setup()
    editor.set('fm', 'index', 3)
    expect(shown('fm', 'index')).toBe(3)
    frames.frame()
    expect(send).toHaveBeenCalledExactlyOnceWith({
      op: 'setParams',
      engine: 'fm',
      params: { index: 3 },
    })
    echo('fm', { index: 3 })
    expect(shown('fm', 'index')).toBe(3)
  })

  it('clamps a value into its param’s range before showing or sending it', () => {
    const { frames, editor, send, shown } = setup()
    editor.drag('subtractive', 'cutoff', 99_000)
    expect(shown('subtractive', 'cutoff')).toBe(18_000)
    frames.frame()
    expect(send).toHaveBeenCalledExactlyOnceWith({
      op: 'setParams',
      engine: 'subtractive',
      params: { cutoff: 18_000 },
    })
  })

  it('refuses a param its engine lacks', () => {
    const { editor } = setup()
    expect(() => editor.drag('fm', 'cutoff', 1)).toThrow(/fm.*cutoff/)
  })

  it('lets a refused send go — main’s value shows — and reports it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const send = vi.fn(async () => {
      throw new Error('the instrument is disposed')
    })
    const { editor, store, shown } = setup(send)
    editor.drag('subtractive', 'cutoff', 900)
    editor.release('subtractive', 'cutoff')

    await vi.waitFor(() => expect(store.getState().local).toEqual({}))
    expect(shown('subtractive', 'cutoff')).toBe(800)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('the instrument is disposed'))
    errors.mockRestore()
  })

  it('dispose drops what waits for its frame, unsent', () => {
    const { frames, editor, send } = setup()
    editor.drag('fm', 'index', 5)
    editor.dispose()
    frames.frame()
    expect(send).not.toHaveBeenCalled()
  })

  it('setAll (Init) goes out at once, after what waits — a queued knob value never lands after it', () => {
    const { frames, editor, send, shown } = setup()
    editor.set('subtractive', 'cutoff', 500)
    editor.set('fm', 'index', 5)

    editor.setAll('subtractive', { cutoff: 100, res: 0 })

    expect(send.mock.calls).toEqual([
      [{ op: 'setParams', engine: 'subtractive', params: { cutoff: 500 } }],
      [{ op: 'setParams', engine: 'fm', params: { index: 5 } }],
      [{ op: 'setParams', engine: 'subtractive', params: { cutoff: 100, res: 0 } }],
    ])
    frames.frame()
    expect(send).toHaveBeenCalledTimes(3)
    expect(shown('subtractive', 'cutoff')).toBe(100)
  })

  it('setAll is counted like any send: an earlier echo does not settle it, its own does', () => {
    const { frames, editor, echo, shown } = setup()
    editor.drag('subtractive', 'cutoff', 500)
    frames.frame()
    editor.release('subtractive', 'cutoff')

    editor.setAll('subtractive', { cutoff: 100, res: 0 })
    // The knob's echo arrives first: Init's value stays shown.
    echo('subtractive', { cutoff: 500 })
    expect(shown('subtractive', 'cutoff')).toBe(100)

    echo('subtractive', { cutoff: 100, res: 0 })
    expect(shown('subtractive', 'cutoff')).toBe(100)
    // Settled: main's value shows again.
    echo('subtractive', { cutoff: 640 })
    expect(shown('subtractive', 'cutoff')).toBe(640)
  })

  it('flush sends what waits now', () => {
    const { editor, send } = setup()
    editor.set('fm', 'index', 5)
    editor.flush()
    expect(send).toHaveBeenCalledWith({ op: 'setParams', engine: 'fm', params: { index: 5 } })
  })
})
