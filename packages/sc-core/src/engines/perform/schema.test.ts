import { describe, expect, it } from 'vitest'
import { DEFAULT_ARP_SETTINGS } from './arp.js'
import {
  applyPerformancePatch,
  DEFAULT_PERFORMANCE,
  isDefaultPerformance,
  normalizePerformance,
  type PerformanceBlock,
  performancePatchSchema,
  performanceSchema,
  samePerformance,
} from './schema.js'

/** A block with every field off its default. */
const FULL: PerformanceBlock = {
  voiceMode: 'legato',
  glide: 0.35,
  scale: { root: 2, name: 'dorian' },
  stepWheel: true,
  chord: { shape: 'user', spread: 2, user: [0, 2, 4, -7] },
  arp: {
    on: true,
    mode: 'downUp',
    octaves: 3,
    division: '1/8t',
    gate: 0.8,
    swing: 0.62,
    latch: true,
    pattern: [
      { kind: 'play', accent: true },
      { kind: 'tie', accent: false },
      { kind: 'rest', accent: false },
      { kind: 'play', accent: false },
    ],
  },
}

describe('the performance block (50.2)', () => {
  it('defaults: poly, no glide, chromatic, no chord, arp off', () => {
    expect(DEFAULT_PERFORMANCE).toEqual({
      voiceMode: 'poly',
      glide: 0,
      scale: { root: 0, name: 'chromatic' },
      stepWheel: false,
      chord: { shape: 'none', spread: 0, user: [0] },
      arp: DEFAULT_ARP_SETTINGS,
    })
    expect(performanceSchema.parse(DEFAULT_PERFORMANCE)).toEqual(DEFAULT_PERFORMANCE)
    expect(isDefaultPerformance(DEFAULT_PERFORMANCE)).toBe(true)
    expect(isDefaultPerformance(FULL)).toBe(false)
  })

  it('the full schema accepts a whole block and refuses an unknown field', () => {
    expect(performanceSchema.parse(FULL)).toEqual(FULL)
    expect(performanceSchema.safeParse({ ...FULL, extra: 1 }).success).toBe(false)
    expect(performanceSchema.safeParse({ ...FULL, arp: { ...FULL.arp, gate: 2 } }).success).toBe(
      false,
    )
  })

  it('a patch changes the fields it names and keeps the rest; the arp and chord field by field', () => {
    const patch = performancePatchSchema.parse({
      glide: 1,
      chord: { spread: 1 },
      arp: { on: true, division: '1/32' },
    })
    expect(applyPerformancePatch(DEFAULT_PERFORMANCE, patch)).toEqual({
      ...DEFAULT_PERFORMANCE,
      glide: 1,
      chord: { ...DEFAULT_PERFORMANCE.chord, spread: 1 },
      arp: { ...DEFAULT_ARP_SETTINGS, on: true, division: '1/32' },
    })
    expect(performancePatchSchema.safeParse({ arp: { mode: 'sideways' } }).success).toBe(false)
    expect(performancePatchSchema.safeParse({ tempo: 120 }).success).toBe(false)
  })

  it('compares blocks deeply', () => {
    expect(samePerformance(FULL, structuredClone(FULL))).toBe(true)
    expect(samePerformance(FULL, { ...FULL, arp: { ...FULL.arp, gate: 0.5 } })).toBe(false)
    expect(samePerformance(FULL, { ...FULL, chord: { ...FULL.chord, user: [0, 2, 4, -5] } })).toBe(
      false,
    )
    expect(samePerformance(FULL, { ...FULL, scale: { root: 2, mask: 0b101 } })).toBe(false)
    expect(samePerformance(FULL, { ...FULL, stepWheel: false })).toBe(false)
  })

  it('the stepped wheel switch (#170) patches on its own and keeps the rest', () => {
    const patch = performancePatchSchema.parse({ stepWheel: true })
    expect(applyPerformancePatch(DEFAULT_PERFORMANCE, patch)).toEqual({
      ...DEFAULT_PERFORMANCE,
      stepWheel: true,
    })
    expect(applyPerformancePatch(FULL, { glide: 0 }).stepWheel).toBe(true)
    expect(performancePatchSchema.safeParse({ stepWheel: 'on' }).success).toBe(false)
    expect(performanceSchema.safeParse({ ...FULL, stepWheel: undefined }).success).toBe(false)
  })
})

describe('the arp pattern in the block (#135, 74.11)', () => {
  const ROW = FULL.arp.pattern ?? []
  const withRow = (pattern: unknown) => ({ ...FULL, arp: { ...FULL.arp, pattern } })
  const { pattern: _row, ...ARP_NO_ROW } = FULL.arp

  it('the full schema takes a block with a row and one without (an old app, an old preset)', () => {
    expect(performanceSchema.parse(FULL).arp.pattern).toEqual(ROW)
    const old = { ...FULL, arp: ARP_NO_ROW }
    expect(performanceSchema.parse(old)).toEqual(old)
    expect('pattern' in performanceSchema.parse(old).arp).toBe(false)
  })

  it.each([
    ['seventeen cells', Array.from({ length: 17 }, () => ({ kind: 'play', accent: false }))],
    ['an unknown kind', [{ kind: 'slide', accent: false }]],
    ['a gate per cell (74.11)', [{ kind: 'play', accent: false, gate: 0.5 }]],
    ['a string', 'x.-X'],
  ])('the full schema refuses a row with %s', (_, pattern) => {
    expect(performanceSchema.safeParse(withRow(pattern)).success).toBe(false)
  })

  it('a patch with a row replaces the whole row; one without leaves it; an empty one clears it', () => {
    const replaced = applyPerformancePatch(
      FULL,
      performancePatchSchema.parse({ arp: { pattern: [{ kind: 'rest', accent: false }] } }),
    )
    expect(replaced.arp.pattern).toEqual([{ kind: 'rest', accent: false }])
    const kept = applyPerformancePatch(
      FULL,
      performancePatchSchema.parse({ glide: 1, arp: { gate: 0.3 } }),
    )
    expect(kept.arp).toEqual({ ...FULL.arp, gate: 0.3 })
    expect(applyPerformancePatch(FULL, performancePatchSchema.parse({ glide: 1 })).arp).toEqual(
      FULL.arp,
    )
    const cleared = applyPerformancePatch(
      FULL,
      performancePatchSchema.parse({ arp: { pattern: [] } }),
    )
    expect(cleared.arp).toEqual(ARP_NO_ROW)
    expect('pattern' in cleared.arp).toBe(false)
  })

  it('two blocks differ by a cell or an accent; no row and an empty row are the same', () => {
    const moved = [...ROW.slice(0, 3), { kind: 'rest', accent: false }]
    const accented = [...ROW.slice(0, 3), { kind: 'play', accent: true }]
    expect(samePerformance(FULL, withRow(moved) as PerformanceBlock)).toBe(false)
    expect(samePerformance(FULL, withRow(accented) as PerformanceBlock)).toBe(false)
    expect(samePerformance(FULL, withRow(ROW.slice(0, 3)) as PerformanceBlock)).toBe(false)
    expect(samePerformance(FULL, { ...FULL, arp: ARP_NO_ROW })).toBe(false)
    expect(samePerformance({ ...FULL, arp: ARP_NO_ROW }, withRow([]) as PerformanceBlock)).toBe(
      true,
    )
    expect(
      isDefaultPerformance({
        ...DEFAULT_PERFORMANCE,
        arp: { ...DEFAULT_ARP_SETTINGS, pattern: [] },
      }),
    ).toBe(true)
    expect(
      isDefaultPerformance({
        ...DEFAULT_PERFORMANCE,
        arp: { ...DEFAULT_ARP_SETTINGS, pattern: [{ kind: 'play', accent: false }] },
      }),
    ).toBe(false)
  })

  it('an old block with no row loads with no row, and passes the full schema', () => {
    const loaded = normalizePerformance({ ...FULL, arp: ARP_NO_ROW })
    expect(loaded).toEqual({ ...FULL, arp: ARP_NO_ROW })
    expect('pattern' in loaded.arp).toBe(false)
    expect('pattern' in normalizePerformance(withRow([])).arp).toBe(false)
    expect(performanceSchema.safeParse(loaded).success).toBe(true)
  })

  it('a bad row falls back on its own, cell by cell; the other arp fields stay', () => {
    expect(normalizePerformance(withRow('x.-X'))).toEqual({ ...FULL, arp: ARP_NO_ROW })
    expect(
      normalizePerformance(withRow([{ kind: 'slide', accent: true }, 7, { kind: 'tie' }])).arp,
    ).toEqual({
      ...FULL.arp,
      pattern: [
        { kind: 'play', accent: true },
        { kind: 'play', accent: false },
        { kind: 'tie', accent: false },
      ],
    })
    const long = normalizePerformance(
      withRow(Array.from({ length: 30 }, () => ({ kind: 'rest', accent: false }))),
    )
    expect(long.arp.pattern).toHaveLength(16)
    expect(performanceSchema.safeParse(long).success).toBe(true)
  })
})

describe('normalizePerformance: tolerant load (50.1)', () => {
  it('missing or not an object = the defaults', () => {
    expect(normalizePerformance(undefined)).toEqual(DEFAULT_PERFORMANCE)
    expect(normalizePerformance(null)).toEqual(DEFAULT_PERFORMANCE)
    expect(normalizePerformance('arp')).toEqual(DEFAULT_PERFORMANCE)
    expect(normalizePerformance([1, 2])).toEqual(DEFAULT_PERFORMANCE)
    expect(normalizePerformance({})).toEqual(DEFAULT_PERFORMANCE)
  })

  it('round-trips a valid block unchanged', () => {
    expect(normalizePerformance(structuredClone(FULL))).toEqual(FULL)
  })

  it('drops unknown fields at every level and keeps every known one', () => {
    const raw = {
      ...FULL,
      future: { swingCurve: 'exp' },
      scale: { ...FULL.scale, tuning: 'just' },
      chord: { ...FULL.chord, inversion: 2 },
      arp: { ...FULL.arp, ratchet: 3 },
    }
    expect(normalizePerformance(raw)).toEqual(FULL)
  })

  it('a bad field falls back on its own; the others stay', () => {
    const raw = {
      ...FULL,
      voiceMode: 'duo',
      arp: { ...FULL.arp, mode: 'sideways', division: '1/64', on: 'yes' },
      chord: { ...FULL.chord, shape: 'cluster' },
    }
    expect(normalizePerformance(raw)).toEqual({
      ...FULL,
      voiceMode: 'poly',
      arp: { ...FULL.arp, mode: 'up', division: '1/16', on: false },
      chord: { ...FULL.chord, shape: 'none' },
    })
  })

  it('clamps numbers into range and rounds whole-number fields, as params are', () => {
    const raw = {
      ...FULL,
      glide: 9,
      chord: { shape: 'triad', spread: 7.6, user: [0, 30.4, -99] },
      arp: { ...FULL.arp, octaves: 2.6, gate: 0, swing: 0.9 },
      scale: { root: 13.2, name: 'major' },
    }
    expect(normalizePerformance(raw)).toEqual({
      ...FULL,
      glide: 2,
      chord: { shape: 'triad', spread: 3, user: [0, 24, -24] },
      arp: { ...FULL.arp, octaves: 3, gate: 0.05, swing: 0.75 },
      scale: { root: 11, name: 'major' },
    })
    expect(normalizePerformance({ glide: Number.NaN, arp: { gate: 'half' } })).toEqual(
      DEFAULT_PERFORMANCE,
    )
  })

  it('a user shape keeps its first six whole offsets; an empty or unusable one is the default', () => {
    expect(
      normalizePerformance({ chord: { shape: 'user', spread: 0, user: [0, 1, 2, 3, 4, 5, 6, 7] } })
        .chord.user,
    ).toEqual([0, 1, 2, 3, 4, 5])
    expect(normalizePerformance({ chord: { user: [] } }).chord.user).toEqual([0])
    expect(normalizePerformance({ chord: { user: ['a', null] } }).chord.user).toEqual([0])
    expect(normalizePerformance({ chord: { user: [3, 'a', 5] } }).chord.user).toEqual([3, 5])
  })

  it('the stepped wheel switch (#170) is additive: missing or not a boolean = off', () => {
    const { stepWheel: _, ...before } = FULL
    expect(normalizePerformance(before)).toEqual({ ...FULL, stepWheel: false })
    expect(normalizePerformance({ ...FULL, stepWheel: 1 }).stepWheel).toBe(false)
    expect(normalizePerformance({ ...FULL, stepWheel: true }).stepWheel).toBe(true)
  })

  it('a stored mask wins over a name when both are present (50.2)', () => {
    expect(
      normalizePerformance({ scale: { root: 4, name: 'major', mask: 0b10010001 } }).scale,
    ).toEqual({ root: 4, mask: 0b10010001 })
    // An unusable mask leaves the name; neither leaves chromatic.
    expect(normalizePerformance({ scale: { root: 4, name: 'blues', mask: 0 } }).scale).toEqual({
      root: 4,
      name: 'blues',
    })
    expect(normalizePerformance({ scale: { root: 4, name: 'nope', mask: 5000 } }).scale).toEqual({
      root: 4,
      name: 'chromatic',
    })
    expect(normalizePerformance({ scale: { name: 'major' } }).scale).toEqual({
      root: 0,
      name: 'major',
    })
  })

  it('everything it returns passes the full schema', () => {
    const odd = normalizePerformance({
      voiceMode: 3,
      glide: -1,
      scale: { root: -4, mask: 1.5 },
      chord: { shape: 'user', spread: -1, user: [1.4] },
      arp: { octaves: 0, gate: 5, swing: 0, latch: 1 },
    })
    expect(performanceSchema.safeParse(odd).success).toBe(true)
  })
})
