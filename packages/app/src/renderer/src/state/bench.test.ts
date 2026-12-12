import type { BenchCommandInput, BenchPatch, BenchResult } from '@usyn/sc-core/bench'
import { EMPTY_PATCH } from '@usyn/sc-core/bench'
import { describe, expect, it, vi } from 'vitest'
import { benchCommands, createBenchEditor, focusIn } from './bench.js'
import { FakeFrames } from './fake-frames.js'

const processor = (id: string) => ({
  id,
  type: 'comb' as const,
  params: { decay: 3 },
  bypass: false,
  snapshots: [],
  locks: [],
})
const patchOf = (...ids: string[]): BenchPatch => ({
  ...EMPTY_PATCH,
  processors: ids.map(processor),
  modulators: [{ id: 'm9', type: 'lever', params: {} }],
})

async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function setup(answer: (command: BenchCommandInput) => BenchResult | Error) {
  const frames = new FakeFrames()
  const bench = vi.fn(async (command: BenchCommandInput) => {
    const result = answer(command)
    if (result instanceof Error) throw result
    return result
  })
  const input = vi.fn(async () => ({}))
  const editor = createBenchEditor({ bench, input }, frames)
  return { editor, frames, bench, input }
}

describe('the Bench view’s state', () => {
  it('reads the patch, its name and the saved names, and focuses the first processor', async () => {
    const { editor } = setup(() => ({
      patch: patchOf('p1', 'p2'),
      name: 'Dusk',
      patches: ['Dusk'],
    }))
    await editor.load()
    expect(editor.store.getState()).toMatchObject({ name: 'Dusk', patches: ['Dusk'], focus: 'p1' })
  })

  it('keeps the focus while its module stays, and moves it when it goes', () => {
    expect(focusIn(patchOf('p1', 'p2'), 'p2')).toBe('p2')
    expect(focusIn(patchOf('p1'), 'p2')).toBe('p1')
    expect(focusIn(EMPTY_PATCH, 'p2')).toBeNull()
  })

  it('a processor just added takes the focus; an event from main keeps it', async () => {
    const { editor } = setup(() => ({ patch: patchOf('p1', 'p2'), id: 'p2' }))
    editor.apply(patchOf('p1'), null)
    await editor.run({ op: 'add', type: 'comb' })
    expect(editor.store.getState().focus).toBe('p2')
    editor.apply(patchOf('p1', 'p2', 'p3'), 'Dusk')
    expect(editor.store.getState()).toMatchObject({ focus: 'p2', name: 'Dusk' })
  })

  it('a drag is shown at once and sent as one set per module per frame', async () => {
    const { editor, frames, bench } = setup(() => ({ patch: patchOf('p1') }))
    const decay = { kind: 'param', id: 'p1', param: 'decay' } as const
    editor.drag(decay, 5)
    editor.drag(decay, 6)
    editor.drag({ kind: 'param', id: 'p1', param: 'mix' }, 0.2)
    expect(editor.overrides.getState()['param:p1:decay']).toBe(6)
    expect(bench).not.toHaveBeenCalled()
    frames.frame()
    expect(bench).toHaveBeenCalledTimes(1)
    expect(bench).toHaveBeenCalledWith({ op: 'set', id: 'p1', params: { decay: 6, mix: 0.2 } })
    await settle()
    // Still held: the window's value stays over main's until the knob lets go.
    expect(editor.overrides.getState()['param:p1:decay']).toBe(6)
    editor.release(decay)
    expect(editor.overrides.getState()['param:p1:decay']).toBeUndefined()
  })

  it('a depth, the level and an engine’s amount go out as their own requests', () => {
    const batch = new Map([
      ['a', { edit: { kind: 'depth', id: 'c1' } as const, value: -0.5 }],
      ['b', { edit: { kind: 'level' } as const, value: 0.8 }],
      ['c', { edit: { kind: 'input', engine: 'fm' } as const, value: 1 }],
    ])
    const { commands, inputs } = benchCommands(batch)
    expect(commands.map((c) => c.command)).toEqual([
      { op: 'depth', id: 'c1', depth: -0.5 },
      { op: 'level', level: 0.8 },
    ])
    expect(inputs?.amounts).toEqual({ fm: 1 })
  })

  it('Connect waits for a knob, then connects and lets go', async () => {
    const { editor, bench } = setup(() => ({ patch: patchOf('p1', 'p2'), id: 'c2' }))
    editor.apply(patchOf('p1', 'p2'), null)
    editor.focus('p2')
    editor.connectTo('p1', 'decay')
    expect(bench).not.toHaveBeenCalled()
    editor.connecting('m9')
    editor.connectTo('p1', 'decay')
    expect(editor.store.getState().connecting).toBeNull()
    expect(bench).toHaveBeenCalledWith({
      op: 'connect',
      from: 'm9',
      to: { module: 'p1', param: 'decay' },
    })
    await settle()
    // A connection's id never takes the focus: it stays on the second processor.
    expect(editor.store.getState().focus).toBe('p2')
  })

  it('a refusal is shown and the patch stays; the next change main takes clears it', async () => {
    let refuse = true
    const { editor } = setup(() => (refuse ? new Error('no module p9') : { patch: patchOf('p1') }))
    expect(await editor.run({ op: 'remove', id: 'p9' })).toBeNull()
    expect(editor.store.getState().error).toBe('no module p9')
    refuse = false
    await editor.run({ op: 'get' })
    expect(editor.store.getState().error).toBeNull()
  })

  it('a waiting Connect ends when its modulator leaves the patch', () => {
    const { editor } = setup(() => ({ patch: EMPTY_PATCH }))
    editor.apply(patchOf('p1'), null)
    editor.connecting('m9')
    editor.apply({ ...patchOf('p1'), modulators: [] }, null)
    expect(editor.store.getState().connecting).toBeNull()
  })
})
