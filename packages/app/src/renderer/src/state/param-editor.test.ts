import { type ClockState, emptySeqSnapshot } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import type { IpcEvent, ParamOrigin, UiSnapshot } from '../../../shared/ipc-contract.js'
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

const RACK_PARAMS = {
  subtractive: { cutoff: 800, res: 0.2 },
  fm: { index: 2 },
}

/** `own`: the origin this page's echoes come back with — `ui` the Mac window's, `surface` the iPad's (#110). */
function setup(send = vi.fn(async (_cmd: unknown) => ({})), own: ParamOrigin = 'ui') {
  const store = createStore<InstrumentState>(
    applySnapshot(INITIAL_INSTRUMENT_STATE, {
      seq: 1,
      state: INITIAL_INSTRUMENT_STATE.app,
      engine: { activeEngine: 'subtractive', params: RACK_PARAMS } as never,
      voices: [],
      sequencer: emptySeqSnapshot(),
      status: null,
      postLog: [],
      storage: null,
      deviceNotice: null,
      clock: CLOCK,
    } satisfies UiSnapshot),
  )
  const frames = new FakeFrames()
  const editor = createParamEditor(store, send, frames)
  let seq = 1
  const fromMain = (event: IpcEvent) =>
    store.update((state) => applyEvent(state, { ...event, seq: ++seq }, own))
  const echo = (engine: string, params: Record<string, number>) =>
    fromMain({ kind: 'params', engine: engine as never, params, origin: own })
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

  it('flush sends what waits now', () => {
    const { editor, send } = setup()
    editor.set('fm', 'index', 5)
    editor.flush()
    expect(send).toHaveBeenCalledWith({ op: 'setParams', engine: 'fm', params: { index: 5 } })
  })
})

describe('a held control over the other screen’s changes (#110)', () => {
  const other = (fromMain: (event: IpcEvent) => void, origin: ParamOrigin, cutoff: number) =>
    fromMain({ kind: 'params', engine: 'subtractive', params: { cutoff }, origin })

  for (const [page, own, theirs] of [
    ['the Mac window', 'ui', 'surface'],
    ['the control surface', 'surface', 'ui'],
  ] as const) {
    it(`on ${page}, a drag ignores a change from ${theirs} and from Claude until it lets go, then the last move shows`, () => {
      const { frames, editor, echo, fromMain, shown } = setup(undefined, own)
      editor.drag('subtractive', 'cutoff', 500)
      frames.frame()
      editor.drag('subtractive', 'cutoff', 900)
      other(fromMain, theirs, 2000)
      other(fromMain, 'mcp', 3000)
      expect(shown('subtractive', 'cutoff')).toBe(900)

      editor.release('subtractive', 'cutoff')
      echo('subtractive', { cutoff: 500 })
      echo('subtractive', { cutoff: 900 })
      expect(shown('subtractive', 'cutoff')).toBe(900)
      // Main's last word after the drag's send is the other screen's move.
      other(fromMain, theirs, 2500)
      expect(shown('subtractive', 'cutoff')).toBe(2500)
    })

    it(`on ${page}, the other screen’s echo is not its own: the drag’s send still owes one`, () => {
      const { frames, editor, store, fromMain } = setup(undefined, own)
      editor.drag('subtractive', 'cutoff', 500)
      frames.frame()
      editor.release('subtractive', 'cutoff')
      other(fromMain, theirs, 2000)
      expect(store.getState().local['subtractive.cutoff']?.inFlight).toBe(1)
    })
  }
})
