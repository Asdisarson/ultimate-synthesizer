import { describe, expect, it } from 'vitest'
import { createParamHistory, HISTORY_QUIET_MS, paramsDiff } from './param-history.js'

const Q = HISTORY_QUIET_MS

describe('param history (#221)', () => {
  it('a run of changes followed by a quiet moment is one step', () => {
    const history = createParamHistory<'fm'>()
    history.observe('fm', { cutoff: 100, res: 0 }, 0)
    expect(history.canUndo('fm')).toBe(false)
    // A drag: many values, then quiet.
    history.observe('fm', { cutoff: 120, res: 0 }, 10)
    history.observe('fm', { cutoff: 150, res: 0 }, 40)
    history.observe('fm', { cutoff: 200, res: 0 }, 60)
    expect(history.settle(100)).toBe(false)
    expect(history.settle(60 + Q)).toBe(true)
    expect(history.undo('fm', 1000)).toEqual({ cutoff: 100 })
    expect(history.canUndo('fm')).toBe(false)
    expect(history.canRedo('fm')).toBe(true)
  })

  it("undo then redo returns the exact values, and the undo's own echo is no new step", () => {
    const history = createParamHistory<'fm'>()
    history.observe('fm', { a: 1, b: 1 }, 0)
    history.observe('fm', { a: 2, b: 1 }, 10)
    history.settle(10 + Q)
    history.observe('fm', { a: 2, b: 5 }, 1000)
    history.settle(1000 + Q)
    expect(history.undo('fm', 2000)).toEqual({ b: 1 })
    history.observe('fm', { a: 2, b: 1 }, 2010) // main's echo
    expect(history.settle(2010 + Q)).toBe(false)
    expect(history.undo('fm', 3000)).toEqual({ a: 1 })
    history.observe('fm', { a: 1, b: 1 }, 3010)
    expect(history.redo('fm', 4000)).toEqual({ a: 2 })
    history.observe('fm', { a: 2, b: 1 }, 4010)
    expect(history.redo('fm', 5000)).toEqual({ b: 5 })
    expect(history.redo('fm', 6000)).toBeNull()
  })

  it('an undo right after a change takes that change back, quiet or not', () => {
    const history = createParamHistory<'fm'>()
    history.observe('fm', { a: 1 }, 0)
    history.observe('fm', { a: 9 }, 10)
    expect(history.canUndo('fm')).toBe(true)
    expect(history.undo('fm', 20)).toEqual({ a: 1 })
  })

  it('a new change after an undo drops the redo', () => {
    const history = createParamHistory<'fm'>()
    history.observe('fm', { a: 1 }, 0)
    history.observe('fm', { a: 2 }, 10)
    history.settle(10 + Q)
    history.undo('fm', 1000)
    history.observe('fm', { a: 1 }, 1010)
    history.observe('fm', { a: 7 }, 2000)
    expect(history.canRedo('fm')).toBe(false)
    history.settle(2000 + Q)
    expect(history.redo('fm', 3000)).toBeNull()
    expect(history.undo('fm', 3000)).toEqual({ a: 1 })
  })

  it('a value that comes back to where it was is no step', () => {
    const history = createParamHistory<'fm'>()
    history.observe('fm', { a: 1 }, 0)
    history.observe('fm', { a: 2 }, 10)
    history.observe('fm', { a: 1 }, 20)
    expect(history.settle(20 + Q)).toBe(false)
    expect(history.canUndo('fm')).toBe(false)
  })

  it('each engine has its own history, and the oldest steps fall off at the limit', () => {
    const history = createParamHistory<'fm' | 'drum'>(Q, 3)
    history.observe('fm', { a: 0 }, 0)
    history.observe('drum', { k: 0 }, 0)
    for (let i = 1; i <= 5; i++) {
      history.observe('fm', { a: i }, i * 1000)
      history.settle(i * 1000 + Q)
    }
    expect(history.canUndo('drum')).toBe(false)
    expect(history.undo('fm', 9000)).toEqual({ a: 4 })
    expect(history.undo('fm', 9001)).toEqual({ a: 3 })
    expect(history.undo('fm', 9002)).toEqual({ a: 2 })
    expect(history.undo('fm', 9003)).toBeNull()
  })

  it('paramsDiff is what changed, at its new value', () => {
    expect(paramsDiff({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual({ b: 3 })
    expect(paramsDiff({ a: 1 }, { a: 1 })).toEqual({})
  })
})
