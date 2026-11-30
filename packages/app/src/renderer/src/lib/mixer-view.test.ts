import {
  type Assignment,
  DEFAULT_MODULATION,
  DEFAULT_STRIP,
  defaultInsertParams,
  defaultMixState,
  ENGINES,
  type MixState,
  type ModulationState,
  STRIP_MOD_CONTROLS,
  targetKey,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { stripParam } from './mixer-params.js'
import {
  assignmentOn,
  assignmentsOf,
  formatPan,
  modRing,
  ownerLabel,
  sendsSummary,
  sourceLabel,
  sourceShort,
  targetChoices,
  targetLabel,
} from './mixer-view.js'

const mix: MixState = (() => {
  const state = defaultMixState()
  const fm = [...state.inserts.fm]
  fm[1] = { type: 'chorus', bypass: false, params: defaultInsertParams('chorus') }
  return { ...state, inserts: { ...state.inserts, fm } }
})()

const onIndex = { kind: 'param', engine: 'fm', param: 'index' } as const
const onRate = { kind: 'insert', engine: 'fm', slot: 1, param: 'rateHz' } as const
const onPan = { kind: 'strip', engine: 'fm', control: 'pan' } as const

const a1: Assignment = { id: 'a1', source: { kind: 'lfo', index: 0 }, target: onIndex, depth: 0.5 }
const a2: Assignment = {
  id: 'a2',
  source: { kind: 'macro', index: 2 },
  target: onRate,
  depth: 0.25,
}
const a3: Assignment = { id: 'a3', source: { kind: 'follower' }, target: onPan, depth: 0.1 }
const mod: ModulationState = {
  ...DEFAULT_MODULATION,
  macros: [0, 0, 0.8, 0, 0, 0, 0, 0],
  assignments: [a1, a2, a3],
}

describe('mixer view words', () => {
  it('names each source kind in full and in short, one-based', () => {
    expect(sourceLabel({ kind: 'lfo', index: 0 })).toBe('LFO 1')
    expect(sourceLabel({ kind: 'follower' })).toBe('Follower')
    expect(sourceLabel({ kind: 'macro', index: 2 })).toBe('Macro 3')
    expect(sourceShort({ kind: 'lfo', index: 0 })).toBe('L1')
    expect(sourceShort({ kind: 'follower' })).toBe('Fol')
    expect(sourceShort({ kind: 'macro', index: 2 })).toBe('M3')
  })

  it('reads a param target as engine label then param label', () => {
    expect(targetLabel(onIndex, mix)).toBe('FM · Index')
  })

  it('reads an insert target with the slot one-based and the filled slot type short', () => {
    expect(targetLabel(onRate, mix)).toBe('FM · Chorus 2 · Rate')
  })

  it('falls back to the slot number and raw param id when the slot is empty', () => {
    expect(targetLabel({ kind: 'insert', engine: 'fm', slot: 2, param: 'rateHz' }, mix)).toBe(
      'FM · Slot 3 · rateHz',
    )
  })

  it('reads a strip target by its control word', () => {
    expect(targetLabel({ kind: 'strip', engine: 'fm', control: 'sendReverb' }, mix)).toBe(
      'FM · Reverb send',
    )
    expect(targetLabel({ kind: 'strip', engine: 'subtractive', control: 'levelDb' }, mix)).toBe(
      'Subtractive · Level',
    )
  })

  it('formats sends as rounded percents and pan with a sign and a typographic minus', () => {
    expect(sendsSummary({ ...DEFAULT_STRIP, sendReverb: 0.35 })).toBe(
      'Reverb 35% · Delay 0% · Drive 0%',
    )
    expect(formatPan(0)).toBe('0%')
    expect(formatPan(0.4)).toBe('+40%')
    expect(formatPan(-0.2)).toBe('−20%')
  })
})

describe('mixer view targets and assignments', () => {
  it('lists per engine the strip controls, then continuous params, then filled slots params, with unique keys', () => {
    const choices = targetChoices(mix)
    expect(new Set(choices.map((c) => c.key)).size).toBe(choices.length)
    expect(choices.every((c) => c.key === targetKey(c.target))).toBe(true)

    let at = 0
    for (const engine of ENGINES) {
      const mine = choices.filter((c) => c.target.engine === engine.id)
      expect(choices.slice(at, at + mine.length)).toEqual(mine)
      at += mine.length
      const kinds = mine.map((c) => c.target.kind)
      expect(
        mine
          .slice(0, STRIP_MOD_CONTROLS.length)
          .map((c) => (c.target.kind === 'strip' ? c.target.control : '')),
      ).toEqual([...STRIP_MOD_CONTROLS])
      const params = mine.map((c) => (c.target.kind === 'param' ? c.target.param : null))
      const continuous = engine.params.filter((p) => p.kind === 'continuous').map((p) => p.id)
      expect(params.filter((p) => p !== null)).toEqual(continuous)
      const firstInsert = kinds.indexOf('insert')
      if (firstInsert !== -1) expect(firstInsert).toBeGreaterThan(kinds.lastIndexOf('param'))
    }
    const inserts = choices.filter((c) => c.target.kind === 'insert')
    expect(inserts.length).toBe(Object.keys(defaultInsertParams('chorus')).length)
    expect(inserts.every((c) => c.target.engine === 'fm')).toBe(true)
  })

  it('offers an insert’s knobs but never its pick: the waveshaper’s curve is no target (#140)', () => {
    const state = defaultMixState()
    const fm = [...state.inserts.fm]
    fm[0] = { type: 'shaper', bypass: false, params: defaultInsertParams('shaper') }
    const choices = targetChoices({ ...state, inserts: { ...state.inserts, fm } })
    const params = choices.flatMap((c) => (c.target.kind === 'insert' ? [c.target.param] : []))
    // The dry/wet mix (#174) is a knob like the rest.
    expect(params).toEqual(['driveDb', 'bias', 'toneHz', 'outDb', 'mix'])
  })

  it('offers the resonator’s root, decay and trim but never its ratio sets (#175)', () => {
    const state = defaultMixState()
    const fm = [...state.inserts.fm]
    fm[0] = { type: 'resonator', bypass: false, params: defaultInsertParams('resonator') }
    const choices = targetChoices({ ...state, inserts: { ...state.inserts, fm } })
    const params = choices.flatMap((c) => (c.target.kind === 'insert' ? [c.target.param] : []))
    expect(params).toEqual(['rootHz', 'decayMs', 'outDb', 'mix'])
  })

  it('finds the assignment by target, not by id, and nothing for an unassigned target', () => {
    expect(assignmentOn(mod, { ...onIndex })).toBe(a1)
    expect(assignmentOn(mod, onRate)).toBe(a2)
    expect(assignmentOn(mod, { kind: 'param', engine: 'fm', param: 'ratio' })).toBeUndefined()
  })

  it('collects the assignments of one source and no other LFO or macro', () => {
    expect(assignmentsOf(mod, { kind: 'lfo', index: 0 })).toEqual([a1])
    expect(assignmentsOf(mod, { kind: 'lfo', index: 1 })).toEqual([])
    expect(assignmentsOf(mod, { kind: 'macro', index: 2 })).toEqual([a2])
    expect(assignmentsOf(mod, { kind: 'follower' })).toEqual([a3])
  })
})

describe('mixer view mod ring', () => {
  const pan = stripParam('pan').def
  const ring = (a: Assignment) => modRing(pan, 0, a, mod)

  it('reaches from the base up by the depth for a unipolar macro and shows its knob value', () => {
    const r = ring({ ...a2, target: onPan, depth: 0.25 })
    expect(r?.reach[0]).toBeCloseTo(0.5)
    expect(r?.reach[1]).toBeCloseTo(0.75)
    expect(r?.amount).toBeCloseTo(0.8)
  })

  it('reaches both ways around the base for a bipolar LFO and rests the dot at 0.5', () => {
    const r = ring({ ...a1, target: onPan, depth: 0.25 })
    expect(r?.reach[0]).toBeCloseTo(0.25)
    expect(r?.reach[1]).toBeCloseTo(0.75)
    expect(r?.amount).toBe(0.5)
  })

  it('clamps the reach to the knob range and rests the follower dot at 0', () => {
    const r = ring({ ...a3, target: onPan, depth: 0.9 })
    expect(r?.reach[1]).toBe(1)
    expect(r?.amount).toBe(0)
  })

  it('offers a return’s and the master’s filled insert slots as targets, named by their chain (#190)', () => {
    const mix = defaultMixState()
    const inserts = {
      ...mix.inserts,
      master: [...mix.inserts.master],
      reverb: [...mix.inserts.reverb],
    }
    inserts.master[1] = { type: 'drive', bypass: false, params: defaultInsertParams('drive') }
    inserts.reverb[0] = { type: 'eq', bypass: false, params: defaultInsertParams('eq') }
    const choices = targetChoices({ ...mix, inserts })
    const master = choices.filter((c) => c.target.engine === 'master')
    expect(master.map((c) => c.label)).toEqual([
      'Master · Drive 2 · Drive',
      'Master · Drive 2 · Tone',
      'Master · Drive 2 · Output',
      'Master · Drive 2 · Mix',
    ])
    expect(choices.find((c) => c.target.engine === 'reverb')?.label).toBe('Reverb · EQ 1 · Low')
    expect(ownerLabel('master')).toBe('Master')
    expect(ownerLabel('fm')).toBe('FM')
  })
})
