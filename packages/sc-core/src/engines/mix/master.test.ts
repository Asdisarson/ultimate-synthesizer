import { describe, expect, it } from 'vitest'
import {
  applyMasterPatch,
  DEFAULT_MASTER_SECTION,
  isDefaultMasterSection,
  MASTER_RANGES,
  masterPatchSchema,
} from './master.js'

describe('master section state (#89)', () => {
  it('starts transparent: flat EQ, compressor at ratio 1 with no makeup', () => {
    expect(DEFAULT_MASTER_SECTION).toEqual({
      lowDb: 0,
      lowHz: 200,
      midDb: 0,
      midHz: 1000,
      highDb: 0,
      highHz: 5000,
      compThresholdDb: 0,
      compRatio: 1,
      compAttackMs: 10,
      compReleaseMs: 100,
      compMakeupDb: 0,
      // The mix as wide as it is (#188).
      width: 1,
    })
    expect(isDefaultMasterSection(DEFAULT_MASTER_SECTION)).toBe(true)
  })

  it('every default sits inside its range', () => {
    for (const [key, [min, max]] of Object.entries(MASTER_RANGES)) {
      const value = DEFAULT_MASTER_SECTION[key as keyof typeof DEFAULT_MASTER_SECTION]
      expect(value).toBeGreaterThanOrEqual(min)
      expect(value).toBeLessThanOrEqual(max)
    }
  })

  it('takes a patch of any of its fields and keeps the rest', () => {
    const next = applyMasterPatch(DEFAULT_MASTER_SECTION, { highDb: -6, compRatio: 4 })
    expect(next).toEqual({ ...DEFAULT_MASTER_SECTION, highDb: -6, compRatio: 4 })
    expect(isDefaultMasterSection(next)).toBe(false)
  })

  it('refuses a value outside its range, an unknown field or an undefined one', () => {
    expect(masterPatchSchema.safeParse({ lowDb: 15.5 }).success).toBe(false)
    expect(masterPatchSchema.safeParse({ compRatio: 0.5 }).success).toBe(false)
    expect(masterPatchSchema.safeParse({ midHz: 10 }).success).toBe(false)
    expect(masterPatchSchema.safeParse({ volumeDb: 0 }).success).toBe(false)
    expect(masterPatchSchema.safeParse({ lowDb: undefined }).success).toBe(false)
    expect(masterPatchSchema.safeParse({ lowDb: Number.NaN }).success).toBe(false)
    expect(masterPatchSchema.safeParse({ lowDb: -15, compThresholdDb: -60 }).success).toBe(true)
  })
})
