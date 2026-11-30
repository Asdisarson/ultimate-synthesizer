import { describe, expect, it } from 'vitest'
import { getEngine } from './catalog.js'
import { MidiLearn } from './midi-learn.js'
import type { InsertType } from './mix/inserts.js'
import { type LearnTarget, learnTargetKey } from './mix/midi-learn.js'
import { fromNorm } from './param-math.js'

const cutoff: LearnTarget = { kind: 'param', engine: 'subtractive', param: 'cutoff' }
const res: LearnTarget = { kind: 'param', engine: 'subtractive', param: 'res' }
const pan: LearnTarget = { kind: 'strip', engine: 'fm', control: 'pan' }
const macro: LearnTarget = { kind: 'macro', index: 2 }
const drive: LearnTarget = { kind: 'insert', engine: 'fm', slot: 1, param: 'driveDb' }
const CUTOFF = getEngine('subtractive').params.find((p) => p.id === 'cutoff') ?? null
if (!CUTOFF) throw new Error('no cutoff')

/** The rack as the learner sees it: knob values it reads and writes. */
function rack(initial: Record<string, number> = {}) {
  const values = new Map<string, number>(Object.entries(initial))
  const applied: { target: LearnTarget; value: number }[] = []
  const inserts = new Map<string, InsertType>([['fm:1', 'drive']])
  const learn = new MidiLearn({
    valueOf: (target) => {
      if (target.kind === 'insert' && !inserts.has(`${target.engine}:${target.slot}`)) return null
      return values.get(learnTargetKey(target)) ?? 0
    },
    apply: (target, value) => {
      // The rack rounds an int param and clamps everything.
      const stored =
        target.kind === 'param' && target.param === 'partials' ? Math.round(value) : value
      values.set(learnTargetKey(target), stored)
      applied.push({ target, value: stored })
      return stored
    },
    insertType: (engine, slot) => inserts.get(`${engine}:${slot}`) ?? null,
  })
  return { learn, values, applied, inserts }
}

describe('MidiLearn (#93)', () => {
  it('starts empty; a learn arms the knob and the next learnable CC binds it', () => {
    const { learn } = rack({ 'param:subtractive:cutoff': 2000 })
    expect(learn.state()).toEqual({ mappings: [], learning: null })
    learn.learn(cutoff)
    expect(learn.state().learning).toEqual(cutoff)
    expect(learn.controlChange(1, 74, 64)).toEqual({
      kind: 'bound',
      mapping: { channel: 1, controller: 74, target: cutoff },
    })
    expect(learn.state()).toEqual({
      mappings: [{ channel: 1, controller: 74, target: cutoff }],
      learning: null,
    })
  })

  it('the wheel, the pedal and channel-mode messages never bind: the knob keeps waiting', () => {
    const { learn } = rack()
    learn.learn(macro)
    for (const cc of [1, 64, 66, 67, 120, 121, 123, 127]) {
      expect(learn.controlChange(1, cc, 100)).toEqual({ kind: 'none' })
      expect(learn.state().learning).toEqual(macro)
    }
    expect(learn.controlChange(16, 0, 0).kind).toBe('bound')
  })

  it('an engine switch disarms a param knob of another engine, and nothing else', () => {
    const { learn } = rack()
    learn.learn(cutoff)
    learn.disarmUnless('subtractive')
    expect(learn.state().learning).toEqual(cutoff)
    learn.disarmUnless('fm')
    expect(learn.state().learning).toBeNull()
    learn.learn(pan) // a strip knob belongs to no panel: an engine switch leaves it waiting
    learn.disarmUnless('subtractive')
    expect(learn.state().learning).toEqual(pan)
  })

  it('learning null disarms; a second learn re-arms another knob', () => {
    const { learn } = rack()
    learn.learn(cutoff)
    learn.learn(null)
    expect(learn.state().learning).toBeNull()
    expect(learn.controlChange(1, 74, 0)).toEqual({ kind: 'none' })
    learn.learn(cutoff)
    learn.learn(pan)
    expect(learn.state().learning).toEqual(pan)
  })

  it('refuses what is not a knob: an unknown param, a choice, a toggle, an empty insert slot', () => {
    const { learn } = rack()
    expect(() => learn.learn({ kind: 'param', engine: 'subtractive', param: 'nope' })).toThrow(
      /no param/,
    )
    expect(() => learn.learn({ kind: 'param', engine: 'physical', param: 'model' })).toThrow(
      /not a knob/,
    )
    expect(() => learn.learn({ kind: 'param', engine: 'sampler', param: 'loop' })).toThrow(
      /not a knob/,
    )
    expect(() => learn.learn({ kind: 'insert', engine: 'fm', slot: 3, param: 'driveDb' })).toThrow(
      /no param/,
    )
    expect(() => learn.learn({ kind: 'macro', index: 9 } as LearnTarget)).toThrow()
    expect(learn.state().learning).toBeNull()
  })

  it('refuses an insert’s pick (the waveshaper’s curve); its knobs learn as any insert knob (#140)', () => {
    const { learn, inserts } = rack()
    inserts.set('fm:1', 'shaper')
    expect(() => learn.learn({ kind: 'insert', engine: 'fm', slot: 1, param: 'curve' })).toThrow(
      /not a knob/,
    )
    expect(learn.state().learning).toBeNull()
    learn.learn({ kind: 'insert', engine: 'fm', slot: 1, param: 'bias' })
    expect(learn.state().learning).toEqual({ kind: 'insert', engine: 'fm', slot: 1, param: 'bias' })
  })

  it('refuses the resonator’s ratio sets, a pick; its root learns as any insert knob (#175)', () => {
    const { learn, inserts } = rack()
    inserts.set('fm:1', 'resonator')
    expect(() => learn.learn({ kind: 'insert', engine: 'fm', slot: 1, param: 'ratios' })).toThrow(
      /not a knob/,
    )
    expect(learn.state().learning).toBeNull()
    learn.learn({ kind: 'insert', engine: 'fm', slot: 1, param: 'rootHz' })
    expect(learn.state().learning).toEqual({
      kind: 'insert',
      engine: 'fm',
      slot: 1,
      param: 'rootHz',
    })
  })

  it('a bound controller moves its knob along the param’s curve, after pickup', () => {
    const { learn, applied } = rack({ 'param:subtractive:cutoff': 2000 })
    learn.learn(cutoff)
    learn.controlChange(1, 74, 64) // binds; ≈ 750 Hz, below the knob: no jump
    expect(applied).toEqual([])
    expect(learn.controlChange(1, 74, 80)).toEqual({ kind: 'none' }) // still below
    const top = learn.controlChange(1, 74, 127) // crosses 2000 on the way to 18 kHz
    expect(top).toEqual({ kind: 'moved', target: cutoff, value: 18_000 })
    const mid = learn.controlChange(1, 74, 100)
    expect(mid).toEqual({ kind: 'moved', target: cutoff, value: fromNorm(CUTOFF, 100 / 127) })
    expect(applied.map((a) => a.value)).toEqual([18_000, fromNorm(CUTOFF, 100 / 127)])
  })

  it('a knob moved by another hand drops the controller until it crosses again', () => {
    const { learn, values } = rack({ 'param:subtractive:cutoff': 30 })
    learn.learn(cutoff)
    learn.controlChange(1, 74, 0) // binds at 30 Hz = the knob: caught at once
    expect(learn.controlChange(1, 74, 64).kind).toBe('moved')
    values.set('param:subtractive:cutoff', 18_000) // the mouse
    expect(learn.controlChange(1, 74, 100)).toEqual({ kind: 'none' })
    expect(learn.controlChange(1, 74, 127)).toEqual({
      kind: 'moved',
      target: cutoff,
      value: 18_000,
    })
  })

  it('the rack’s rounding is what the pickup remembers (an int param keeps the controller)', () => {
    const partials: LearnTarget = { kind: 'param', engine: 'additive', param: 'partials' }
    const { learn } = rack({ 'param:additive:partials': 1 })
    learn.learn(partials)
    learn.controlChange(1, 20, 0) // at the bottom = the knob: caught
    expect(learn.controlChange(1, 20, 64).kind).toBe('moved')
    expect(learn.controlChange(1, 20, 65).kind).toBe('moved')
  })

  it('a new mapping replaces the one on its controller and the one on its knob', () => {
    const { learn } = rack()
    learn.learn(cutoff)
    learn.controlChange(1, 74, 0)
    learn.learn(res)
    learn.controlChange(1, 74, 0) // same controller, another knob
    expect(learn.state().mappings).toEqual([{ channel: 1, controller: 74, target: res }])
    learn.learn(res)
    learn.controlChange(2, 10, 0) // same knob, another controller
    expect(learn.state().mappings).toEqual([{ channel: 2, controller: 10, target: res }])
    // The old controller moves nothing now.
    expect(learn.controlChange(1, 74, 127)).toEqual({ kind: 'none' })
  })

  it('unlearn drops the knob’s mapping; an unmapped knob is nothing', () => {
    const { learn } = rack()
    learn.learn(macro)
    learn.controlChange(3, 50, 0)
    learn.unlearn(pan)
    expect(learn.state().mappings).toHaveLength(1)
    learn.unlearn(macro)
    expect(learn.state().mappings).toEqual([])
    expect(learn.controlChange(3, 50, 127)).toEqual({ kind: 'none' })
    // Unlearn on a knob re-armed to learn another frees it outright: nothing binds it next.
    learn.learn(cutoff)
    learn.controlChange(1, 74, 0)
    learn.learn(cutoff)
    learn.unlearn(cutoff)
    expect(learn.state()).toEqual({ mappings: [], learning: null })
    expect(learn.controlChange(1, 20, 0)).toEqual({ kind: 'none' })
  })

  it('strip, insert and macro knobs travel their own ranges', () => {
    const { learn, applied } = rack()
    learn.learn(pan)
    learn.controlChange(1, 10, 0) // pan's bottom is −1; the knob is at 0: waits
    learn.controlChange(1, 10, 127) // crosses: +1
    learn.learn(drive)
    learn.controlChange(1, 11, 0) // driveDb 0..36; the knob reads 0: caught
    learn.controlChange(1, 11, 127)
    learn.learn(macro)
    learn.controlChange(1, 12, 0)
    learn.controlChange(1, 12, 127)
    expect(applied.map((a) => [learnTargetKey(a.target), a.value])).toEqual([
      ['strip:fm:pan', 1],
      ['insert:fm:1:driveDb', 0],
      ['insert:fm:1:driveDb', 36],
      ['macro:2', 0],
      ['macro:2', 1],
    ])
  })

  it('a mapping to an insert param sits dormant while the slot has no such param, and wakes with it', () => {
    const { learn, inserts, applied } = rack()
    learn.learn(drive)
    learn.controlChange(1, 11, 0)
    inserts.delete('fm:1')
    expect(learn.controlChange(1, 11, 127)).toEqual({ kind: 'none' })
    expect(learn.state().mappings).toHaveLength(1)
    inserts.set('fm:1', 'drive')
    expect(learn.controlChange(1, 11, 0).kind).toBe('moved')
    expect(applied.at(-1)?.value).toBe(0)
  })

  it('a loaded mapping onto an insert’s pick stays dormant: a controller never throws on it (#140)', () => {
    const { learn, inserts, values, applied } = rack()
    inserts.set('fm:1', 'shaper')
    const curve = { kind: 'insert', engine: 'fm', slot: 1, param: 'curve' } as const
    values.set(learnTargetKey(curve), 0)
    learn.load([{ channel: 1, controller: 20, target: curve }])
    expect(learn.controlChange(1, 20, 127)).toEqual({ kind: 'none' })
    expect(applied).toEqual([])
  })

  it('load replaces every mapping, the last on a controller or a knob winning, and refuses a bad one', () => {
    const { learn, inserts } = rack()
    learn.learn(macro)
    learn.controlChange(1, 1, 0)
    learn.load([
      { channel: 1, controller: 74, target: cutoff },
      { channel: 1, controller: 74, target: res },
      { channel: 2, controller: 20, target: res },
    ])
    expect(learn.state().mappings).toEqual([{ channel: 2, controller: 20, target: res }])
    expect(() => learn.load([{ channel: 1, controller: 64, target: cutoff }])).toThrow()
    expect(() => learn.load([{ channel: 1, controller: 66, target: cutoff }])).toThrow()
    expect(() =>
      learn.load([
        { channel: 1, controller: 7, target: { kind: 'param', engine: 'fm', param: 'x' } },
      ]),
    ).toThrow(/no param/)
    expect(learn.state().mappings).toEqual([{ channel: 2, controller: 20, target: res }])
    // A mapping to an insert param loads whatever the slot holds now: dormant until the insert is back.
    learn.learn(null) // the macro knob was still waiting (CC1 never binds): a load leaves that alone
    inserts.delete('fm:1')
    learn.load([{ channel: 1, controller: 11, target: drive }])
    expect(learn.state().mappings).toEqual([{ channel: 1, controller: 11, target: drive }])
    expect(learn.controlChange(1, 11, 127)).toEqual({ kind: 'none' })
    inserts.set('fm:1', 'drive')
    expect(learn.controlChange(1, 11, 0).kind).toBe('moved')
  })
})
