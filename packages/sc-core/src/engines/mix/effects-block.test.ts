import { describe, expect, it } from 'vitest'
import { ENGINES, getEngine } from '../catalog.js'
import {
  DEFAULT_EFFECTS,
  isDefaultEffects,
  isGlobalTarget,
  isPresetTarget,
  normalizeEffects,
  normalizeInsert,
  presetEffects,
  sameEffects,
  storedAssignment,
} from './effects-block.js'
import { applyInsertPatch, defaultInsertParams } from './inserts.js'
import { assignmentRequestSchema } from './modulation.js'

const subtractive = getEngine('subtractive')

const CHORUS = {
  type: 'chorus',
  bypass: false,
  params: { ...defaultInsertParams('chorus'), rateHz: 0.3 },
} as const

describe('normalizeEffects (#94)', () => {
  it('nothing, or junk, is the default block: four empty slots, no sends, no assignments', () => {
    expect(normalizeEffects(subtractive, undefined)).toEqual(DEFAULT_EFFECTS)
    expect(normalizeEffects(subtractive, 'drive')).toEqual(DEFAULT_EFFECTS)
    expect(normalizeEffects(subtractive, { inserts: 3, sends: null, assignments: {} })).toEqual(
      DEFAULT_EFFECTS,
    )
    expect(isDefaultEffects(DEFAULT_EFFECTS)).toBe(true)
  })

  it('each slot on its own: a known type keeps its params clamped and the rest at their defaults; anything else is empty', () => {
    const block = normalizeEffects(subtractive, {
      inserts: [
        { type: 'chorus', bypass: true, params: { rateHz: 0.3, depthMs: 99, mix: 'x', bogus: 1 } },
        { type: 'reverb' },
        'drive',
        null,
        { type: 'drive' },
      ],
    })
    expect(block.inserts).toHaveLength(4)
    expect(block.inserts[0]).toEqual({
      type: 'chorus',
      bypass: true,
      params: { ...defaultInsertParams('chorus'), rateHz: 0.3, depthMs: 10 },
    })
    expect(block.inserts[1]).toBeNull()
    expect(block.inserts[2]).toBeNull()
    expect(block.inserts[3]).toBeNull()
  })

  it('a short list leaves the later slots empty; bypass is false unless stored true', () => {
    const block = normalizeEffects(subtractive, { inserts: [{ type: 'tape', bypass: 'yes' }] })
    expect(block.inserts.map((insert) => insert?.type ?? null)).toEqual(['tape', null, null, null])
    expect(block.inserts[0]?.bypass).toBe(false)
  })

  it('sends are clamped into 0..1, missing ones 0', () => {
    expect(
      normalizeEffects(subtractive, { sends: { reverb: 1.5, delay: -1, drive: 0 } }).sends,
    ).toEqual({
      reverb: 1,
      delay: 0,
      drive: 0,
    })
    // A block stored before the drive return (#189) has no drive send: 0.
    expect(normalizeEffects(subtractive, { sends: { reverb: 0.2, delay: 0.1 } }).sends).toEqual({
      reverb: 0.2,
      delay: 0.1,
      drive: 0,
    })
    expect(normalizeEffects(subtractive, { sends: { drive: 7 } }).sends.drive).toBe(1)
    expect(normalizeEffects(subtractive, { sends: { reverb: 0.3 } }).sends).toEqual({
      reverb: 0.3,
      delay: 0,
      drive: 0,
    })
  })

  it('keeps the assignments the engine, its inserts or its sends can take, one per target, depth clamped', () => {
    const cutoff = { kind: 'param', engine: 'subtractive', param: 'cutoff' }
    const block = normalizeEffects(subtractive, {
      inserts: [{ type: 'chorus' }],
      assignments: [
        { source: { kind: 'lfo', index: 0 }, target: cutoff, depth: 2 },
        { source: { kind: 'macro', index: 1 }, target: cutoff, depth: 0.5 }, // a second on cutoff
        {
          source: { kind: 'follower' },
          target: { kind: 'insert', engine: 'subtractive', slot: 0, param: 'rateHz' },
          depth: -0.5,
        },
        {
          source: { kind: 'lfo', index: 1 },
          target: { kind: 'insert', engine: 'subtractive', slot: 1, param: 'rateHz' }, // an empty slot
          depth: 0.5,
        },
        {
          source: { kind: 'lfo', index: 1 },
          target: { kind: 'strip', engine: 'subtractive', control: 'sendReverb' },
          depth: 0.5,
        },
        {
          source: { kind: 'lfo', index: 1 },
          target: { kind: 'strip', engine: 'subtractive', control: 'levelDb' }, // the mix's
          depth: 0.5,
        },
        { source: { kind: 'lfo', index: 1 }, target: { ...cutoff, engine: 'fm' }, depth: 0.5 }, // another engine's
        {
          source: { kind: 'lfo', index: 1 },
          target: { kind: 'param', engine: 'subtractive', param: 'nope' },
          depth: 0.5,
        },
        { source: { kind: 'lfo', index: 9 }, target: cutoff, depth: 0.5 }, // no such LFO
        { target: cutoff, depth: 0.5 }, // no source
        'junk',
      ],
    })
    expect(block.assignments).toEqual([
      { source: { kind: 'lfo', index: 0 }, target: cutoff, depth: 1 },
      {
        source: { kind: 'follower' },
        target: { kind: 'insert', engine: 'subtractive', slot: 0, param: 'rateHz' },
        depth: -0.5,
      },
      {
        source: { kind: 'lfo', index: 1 },
        target: { kind: 'strip', engine: 'subtractive', control: 'sendReverb' },
        depth: 0.5,
      },
    ])
  })

  it('an insert param that is a pick (the shaper curve) takes no assignment', () => {
    const block = normalizeEffects(subtractive, {
      inserts: [{ type: 'shaper' }],
      assignments: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'insert', engine: 'subtractive', slot: 0, param: 'curve' },
          depth: 0.5,
        },
      ],
    })
    expect(block.assignments).toEqual([])
  })

  it('a param that is not continuous (a choice, a toggle, a whole number) takes no assignment', () => {
    const physical = getEngine('physical')
    const block = normalizeEffects(physical, {
      assignments: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'physical', param: 'model' },
          depth: 0.5,
        },
      ],
    })
    expect(block.assignments).toEqual([])
  })
})

describe('normalizeInsert', () => {
  it('is what the insert patch would build from the same type and params', () => {
    expect(normalizeInsert({ type: 'drive', params: { driveDb: 20 } })).toEqual(
      applyInsertPatch(null, { type: 'drive', params: { driveDb: 20 } }),
    )
  })

  it('rounds a stored pick to a whole index and clamps it into its words (#140)', () => {
    expect(normalizeInsert({ type: 'shaper', params: { curve: 1.4 } })?.params.curve).toBe(1)
    expect(normalizeInsert({ type: 'shaper', params: { curve: 99 } })?.params.curve).toBe(4)
    expect(normalizeInsert({ type: 'shaper', params: { curve: 'fold' } })?.params.curve).toBe(0)
    // The resonator's ratio sets (#175) are a pick like the curve.
    expect(normalizeInsert({ type: 'resonator', params: { ratios: 2.4 } })?.params.ratios).toBe(2)
    expect(normalizeInsert({ type: 'resonator', params: { ratios: 99 } })?.params.ratios).toBe(4)
  })

  it('an insert stored before every type had a mix (#174) loads at the mix it always sounded at, and is the same processing', () => {
    // Stored before #174: no `mix` on a drive or a compressor; the chorus's was its own.
    const drive = normalizeInsert({ type: 'drive', bypass: false, params: { driveDb: 20 } })
    expect(drive?.params.mix).toBe(1)
    const compressor = normalizeInsert({ type: 'compressor', params: { ratio: 8 } })
    expect(compressor?.params.mix).toBe(1)
    expect(normalizeInsert({ type: 'chorus', params: {} })?.params.mix).toBe(0.5)
    expect(normalizeInsert({ type: 'chorus', params: { mix: 0.8 } })?.params.mix).toBe(0.8)
    const stored = normalizeEffects(subtractive, {
      inserts: [{ type: 'drive', bypass: false, params: { driveDb: 20 } }],
    })
    const live = {
      ...DEFAULT_EFFECTS,
      inserts: [
        applyInsertPatch(null, { type: 'drive', params: { driveDb: 20 } }),
        null,
        null,
        null,
      ],
    }
    expect(sameEffects(stored, live)).toBe(true)
  })
})

describe('isPresetTarget / isGlobalTarget', () => {
  it.each([
    [{ kind: 'param', engine: 'fm', param: 'index' }, 'fm', true, false],
    [{ kind: 'param', engine: 'fm', param: 'index' }, 'subtractive', false, false],
    [{ kind: 'insert', engine: 'fm', slot: 0, param: 'mix' }, 'fm', true, false],
    [{ kind: 'strip', engine: 'fm', control: 'sendReverb' }, 'fm', true, false],
    [{ kind: 'strip', engine: 'fm', control: 'sendDelay' }, 'fm', true, false],
    [{ kind: 'strip', engine: 'fm', control: 'levelDb' }, 'fm', false, true],
    [{ kind: 'strip', engine: 'fm', control: 'pan' }, 'fm', false, true],
    // A return's or the master's insert (#190) is the mix's, never a preset's.
    [{ kind: 'insert', engine: 'master', slot: 0, param: 'mix' }, 'fm', false, true],
    [{ kind: 'insert', engine: 'reverb', slot: 2, param: 'driveDb' }, 'subtractive', false, true],
  ] as const)('%o on %s: preset %s, global %s', (target, engine, preset, global) => {
    expect(isPresetTarget(engine, target)).toBe(preset)
    expect(isGlobalTarget(target)).toBe(global)
  })
})

describe('sameEffects', () => {
  it('compares slot by slot, send by send and assignment by target, whatever the order or the ids', () => {
    const a = normalizeEffects(subtractive, {
      inserts: [CHORUS],
      sends: { reverb: 0.2 },
      assignments: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
          depth: 0.5,
        },
        {
          source: { kind: 'macro', index: 0 },
          target: { kind: 'param', engine: 'subtractive', param: 'res' },
          depth: 0.2,
        },
      ],
    })
    const b = normalizeEffects(subtractive, {
      ...a,
      assignments: [...a.assignments].reverse(),
    })
    expect(sameEffects(a, b)).toBe(true)
    expect(sameEffects(a, { ...a, sends: { reverb: 0.2, delay: 0.1, drive: 0 } })).toBe(false)
    expect(sameEffects(a, { ...a, inserts: [{ ...CHORUS, bypass: true }, null, null, null] })).toBe(
      false,
    )
    expect(sameEffects(a, { ...a, assignments: a.assignments.slice(1) })).toBe(false)
    expect(
      sameEffects(a, {
        ...a,
        assignments: [
          { ...(a.assignments[0] as (typeof a.assignments)[0]), depth: 0.4 },
          ...a.assignments.slice(1),
        ],
      }),
    ).toBe(false)
    expect(isDefaultEffects(a)).toBe(false)
  })

  it('storedAssignment drops the id', () => {
    expect(
      storedAssignment({
        id: 'a1',
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'fm', param: 'index' },
        depth: 0.1,
      }),
    ).toEqual({
      source: { kind: 'lfo', index: 0 },
      target: { kind: 'param', engine: 'fm', param: 'index' },
      depth: 0.1,
    })
  })
})

describe('the factory presets’ effects blocks', () => {
  const withEffects = ENGINES.flatMap((engine) =>
    engine.presets.filter((preset) => preset.effects).map((preset) => [engine, preset] as const),
  )

  it('a few presets carry one', () => {
    expect(withEffects.map(([engine, preset]) => `${engine.id}/${preset.name}`)).toEqual([
      'subtractive/Warm Pad',
      'fm/Bell',
      'wavetable/Morph Pad',
      'additive/Shimmer Choir',
      'physical/Nylon Pluck',
      'vowel/Choir Ah',
      'vowel/Ooh Pad',
      'vowel/Vox Lead',
      'drum/Tight Kit',
      'organ/Jazz Trio',
      'organ/Full Gospel',
      'organ/Soft Flutes',
      'fm4/Tine Piano',
      'fm4/Glass Bells',
    ])
  })

  it.each(withEffects.map(([engine, preset]) => [engine.id, preset.name, engine, preset] as const))(
    '%s / %s: every insert, send and assignment is one the rack would take as written',
    (_engine, _name, engine, preset) => {
      const effects = preset.effects as NonNullable<typeof preset.effects>
      for (const insert of effects.inserts ?? []) {
        if (insert === null) continue
        expect(() => applyInsertPatch(null, insert)).not.toThrow()
      }
      for (const amount of Object.values(effects.sends ?? {})) {
        expect(amount).toBeGreaterThanOrEqual(0)
        expect(amount).toBeLessThanOrEqual(1)
      }
      for (const assignment of effects.assignments ?? []) {
        expect(assignmentRequestSchema.safeParse(assignment).success).toBe(true)
        expect(isPresetTarget(engine.id, assignment.target)).toBe(true)
      }
      // The tolerant load keeps all of it: nothing is clamped or dropped.
      const block = presetEffects(engine, preset)
      expect(block.inserts.filter(Boolean)).toHaveLength(
        (effects.inserts ?? []).filter(Boolean).length,
      )
      expect(block.sends).toEqual({
        reverb: effects.sends?.reverb ?? 0,
        delay: effects.sends?.delay ?? 0,
        drive: effects.sends?.drive ?? 0,
      })
      expect(block.assignments).toEqual(effects.assignments ?? [])
      expect(isDefaultEffects(block)).toBe(false)
    },
  )

  it('a preset without one loads the default block', () => {
    const acid = subtractive.presets.find((preset) => preset.name === 'Acid Bass')
    expect(acid?.effects).toBeUndefined()
    expect(presetEffects(subtractive, acid as NonNullable<typeof acid>)).toBe(DEFAULT_EFFECTS)
  })
})
