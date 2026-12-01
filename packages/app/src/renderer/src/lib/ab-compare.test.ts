import { describe, expect, it } from 'vitest'
import { AB_START, copyGroup, flipAb, pasteGroup } from './ab-compare.js'

describe('A/B compare (#220)', () => {
  it('the first flip changes nothing: B starts as a copy of A', () => {
    const { state, set } = flipAb(AB_START, { cutoff: 2000, res: 0.2 })
    expect(set).toEqual({})
    expect(state).toEqual({ active: 'B', other: { cutoff: 2000, res: 0.2 } })
  })

  it('each slot keeps what it had when left, and a flip sets only what differs', () => {
    const a = { cutoff: 2000, res: 0.2 }
    let { state } = flipAb(AB_START, a)
    // Edited on B, then back to A.
    const b = { cutoff: 500, res: 0.2 }
    const back = flipAb(state, b)
    expect(back.set).toEqual({ cutoff: 2000 })
    expect(back.state).toEqual({ active: 'A', other: b })
    state = back.state
    // And to B again: exactly what it had.
    const again = flipAb(state, a)
    expect(again.set).toEqual({ cutoff: 500 })
    expect(again.state.active).toBe('B')
  })
})

describe('the group clipboard (#220)', () => {
  const tone = ['cutoff', 'res', 'envAmt']

  it("copies a group's values and pastes those that differ into the same group", () => {
    const clip = copyGroup('tone', 'Subtractive', tone, {
      cutoff: 800,
      res: 0.6,
      envAmt: 0.1,
      level: -3,
    })
    expect(clip.values).toEqual({ cutoff: 800, res: 0.6, envAmt: 0.1 })
    expect(pasteGroup(clip, 'tone', tone, { cutoff: 2000, res: 0.6, envAmt: 0.3 })).toEqual({
      cutoff: 800,
      envAmt: 0.1,
    })
  })

  it('pastes nothing into another group, with no clip, or when nothing differs', () => {
    const clip = copyGroup('tone', 'Subtractive', tone, { cutoff: 800, res: 0.6, envAmt: 0.1 })
    expect(pasteGroup(clip, 'env', ['attack'], { attack: 0.1 })).toBeNull()
    expect(pasteGroup(null, 'tone', tone, { cutoff: 1 })).toBeNull()
    expect(pasteGroup(clip, 'tone', tone, { cutoff: 800, res: 0.6, envAmt: 0.1 })).toBeNull()
  })

  it('across engines sets only the params the group has there', () => {
    const clip = copyGroup('tone', 'Subtractive', tone, { cutoff: 800, res: 0.6, envAmt: 0.1 })
    expect(pasteGroup(clip, 'tone', ['cutoff', 'bright'], { cutoff: 2000, bright: 0.5 })).toEqual({
      cutoff: 800,
    })
  })
})
