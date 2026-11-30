import { describe, expect, it } from 'vitest'
import {
  assignmentRequestSchema,
  DEFAULT_MODULATION,
  followerPatchSchema,
  LFO_COUNT,
  lfoHz,
  lfoPatchSchema,
  MACRO_COUNT,
  sourceIsUnipolar,
  sourceKey,
  targetKey,
} from './modulation.js'

describe('modulation state (#92)', () => {
  it('starts with four 1 Hz sine LFOs, the follower on subtractive, eight macros at 0 and no assignments', () => {
    expect(DEFAULT_MODULATION.lfos).toHaveLength(LFO_COUNT)
    expect(DEFAULT_MODULATION.lfos[0]).toEqual({ shape: 'sine', rateHz: 1, sync: null })
    expect(DEFAULT_MODULATION.follower.engine).toBe('subtractive')
    expect(DEFAULT_MODULATION.macros).toEqual(Array(MACRO_COUNT).fill(0))
    expect(DEFAULT_MODULATION.assignments).toEqual([])
  })

  it('validates patches: shapes, rates, divisions, engines, depths, unknown fields', () => {
    expect(lfoPatchSchema.safeParse({ shape: 'sine', sync: '1/4' }).success).toBe(true)
    expect(lfoPatchSchema.safeParse({ sync: null }).success).toBe(true)
    expect(lfoPatchSchema.safeParse({ shape: 'noise' }).success).toBe(false)
    for (const shape of ['smooth', 'drift', 'lorenz']) {
      expect(lfoPatchSchema.safeParse({ shape }).success, shape).toBe(true)
    }
    expect(lfoPatchSchema.safeParse({ rateHz: 50 }).success).toBe(false)
    expect(lfoPatchSchema.safeParse({ sync: '1/5' }).success).toBe(false)
    expect(followerPatchSchema.safeParse({ engine: 'fm', attackMs: 5 }).success).toBe(true)
    expect(followerPatchSchema.safeParse({ engine: 'nope' }).success).toBe(false)
    expect(
      assignmentRequestSchema.safeParse({
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
        depth: 0.5,
      }).success,
    ).toBe(true)
    expect(
      assignmentRequestSchema.safeParse({
        source: { kind: 'lfo', index: 4 },
        target: { kind: 'strip', engine: 'fm', control: 'pan' },
        depth: 1,
      }).success,
    ).toBe(false)
    expect(
      assignmentRequestSchema.safeParse({
        source: { kind: 'macro', index: 7 },
        target: { kind: 'insert', engine: 'fm', slot: 4, param: 'driveDb' },
        depth: 1,
      }).success,
    ).toBe(false)
    expect(
      assignmentRequestSchema.safeParse({
        source: { kind: 'follower' },
        target: { kind: 'strip', engine: 'fm', control: 'on' },
        depth: 1,
      }).success,
    ).toBe(false)
  })

  it('keys targets and sources, and tells unipolar sources from the LFOs', () => {
    expect(targetKey({ kind: 'param', engine: 'fm', param: 'index' })).toBe('param:fm:index')
    expect(targetKey({ kind: 'insert', engine: 'fm', slot: 2, param: 'mix' })).toBe(
      'insert:fm:2:mix',
    )
    expect(targetKey({ kind: 'strip', engine: 'fm', control: 'pan' })).toBe('strip:fm:pan')
    expect(sourceKey({ kind: 'lfo', index: 3 })).toBe('lfo:3')
    expect(sourceKey({ kind: 'follower' })).toBe('follower')
    expect(sourceIsUnipolar({ kind: 'macro', index: 0 })).toBe(true)
    expect(sourceIsUnipolar({ kind: 'lfo', index: 0 })).toBe(false)
  })

  it('an LFO synced to a division runs one cycle per division at the tempo', () => {
    expect(lfoHz({ shape: 'sine', rateHz: 3, sync: null }, 120)).toBe(3)
    expect(lfoHz({ shape: 'sine', rateHz: 3, sync: '1/4' }, 120)).toBeCloseTo(2)
    expect(lfoHz({ shape: 'sine', rateHz: 3, sync: '1/1' }, 60)).toBeCloseTo(0.25)
  })
})
