import { getEngine } from '@usyn/sc-core/engines'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isRollLocked,
  roll,
  rollCommand,
  rollSpread,
  setRollSpread,
  toggleRollLock,
} from './roll.js'

const fm = getEngine('fm')

afterEach(() => setRollSpread('medium'))

describe('roll commands (#142)', () => {
  it('mutate carries the session’s Spread; randomize and back carry none; none names locks', () => {
    expect(rollCommand(fm, 'mutate')).toEqual({
      op: 'randomize',
      engine: 'fm',
      mode: 'mutate',
      spread: 0.15,
    })
    setRollSpread('wild')
    expect(rollSpread()).toBe('wild')
    expect(rollCommand(fm, 'mutate')).toEqual({
      op: 'randomize',
      engine: 'fm',
      mode: 'mutate',
      spread: 0.35,
    })
    expect(rollCommand(fm, 'mutate', 'subtle')).toMatchObject({ spread: 0.05 })
    expect(rollCommand(fm, 'randomize')).toEqual({
      op: 'randomize',
      engine: 'fm',
      mode: 'randomize',
    })
    expect(rollCommand(fm, 'back')).toEqual({ op: 'randomize', engine: 'fm', mode: 'back' })
  })

  it('flushes the param editor before it sends', async () => {
    const order: string[] = []
    const deps = {
      editor: { flush: vi.fn(() => void order.push('flush')) },
      send: vi.fn(async () => void order.push('send')),
    }
    await roll(fm, 'randomize', deps)
    expect(order).toEqual(['flush', 'send'])
    expect(deps.send).toHaveBeenCalledWith({ op: 'randomize', engine: 'fm', mode: 'randomize' })
  })
})

describe('roll locks in the window (#142)', () => {
  it('an engine starts with the envelope and the amp locked', () => {
    expect(isRollLocked({}, 'fm', 'env')).toBe(true)
    expect(isRollLocked({}, 'fm', 'amp')).toBe(true)
    expect(isRollLocked({}, 'fm', 'tone')).toBe(false)
  })

  it('a toggle writes the engine’s whole list in panel order, and leaves the other engines’', () => {
    const others = { physical: ['source'] } as const
    const locked = toggleRollLock(others, 'fm', 'tone')
    expect(locked).toEqual({ physical: ['source'], fm: ['tone', 'env', 'amp'] })
    expect(toggleRollLock(locked, 'fm', 'env')).toEqual({
      physical: ['source'],
      fm: ['tone', 'amp'],
    })
  })

  it('an engine back at the defaults leaves the record', () => {
    const locked = toggleRollLock({}, 'fm', 'tone')
    expect(toggleRollLock(locked, 'fm', 'tone')).toEqual({})
    // Every group unlocked is the engine's own choice, kept.
    const open = toggleRollLock(toggleRollLock({}, 'fm', 'env'), 'fm', 'amp')
    expect(open).toEqual({ fm: [] })
    expect(isRollLocked(open, 'fm', 'env')).toBe(false)
  })
})
