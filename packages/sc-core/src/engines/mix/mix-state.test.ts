import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../catalog.js'
import { DEFAULT_MASTER_SECTION } from './master.js'
import {
  defaultMixState,
  insertSlotChangeSchema,
  mixParamsSchema,
  mixStateSchema,
  modParamsSchema,
  modStateSchema,
} from './mix-state.js'
import { DEFAULT_MODULATION } from './modulation.js'
import { DEFAULT_RETURNS } from './returns.js'
import { DEFAULT_STRIP } from './strip.js'

describe('the mix state (#95)', () => {
  it('starts with every strip at unity, every slot empty, the default returns and a flat master', () => {
    const mix = defaultMixState()
    for (const engine of ENGINE_IDS) {
      expect(mix.strips[engine]).toEqual(DEFAULT_STRIP)
      expect(mix.inserts[engine]).toEqual([null, null, null, null])
    }
    expect(mix.returns).toEqual(DEFAULT_RETURNS)
    expect(mix.master).toEqual(DEFAULT_MASTER_SECTION)
    expect(mixStateSchema.parse(mix)).toEqual(mix)
  })

  it('carries an insert with its params, and refuses a slot list of the wrong length', () => {
    const mix = defaultMixState()
    const withInsert = {
      ...mix,
      inserts: {
        ...mix.inserts,
        fm: [{ type: 'drive', bypass: true, params: { driveDb: 12 } }, null, null, null],
      },
    }
    expect(mixStateSchema.parse(withInsert)).toEqual(withInsert)
    expect(
      mixStateSchema.safeParse({ ...mix, inserts: { ...mix.inserts, fm: [null] } }).success,
    ).toBe(false)
  })

  it('the modulation state: four LFOs, the follower, eight macros, assignments with ids', () => {
    expect(modStateSchema.parse(DEFAULT_MODULATION)).toEqual(DEFAULT_MODULATION)
    const withAssignment = {
      ...DEFAULT_MODULATION,
      assignments: [
        {
          id: 'a1',
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'fm', param: 'index' },
          depth: 0.5,
        },
      ],
    }
    expect(modStateSchema.parse(withAssignment)).toEqual(withAssignment)
    expect(modStateSchema.safeParse({ ...DEFAULT_MODULATION, macros: [0] }).success).toBe(false)
  })
})

describe('the mix method (#95)', () => {
  it('gets', () => {
    expect(mixParamsSchema.parse({ action: 'get' })).toEqual({ action: 'get' })
    expect(mixParamsSchema.safeParse({ action: 'get', engine: 'fm' }).success).toBe(false)
  })

  it('sets strips, insert slots, the returns and the master section in one request', () => {
    const set = {
      action: 'set',
      strips: { fm: { levelDb: -6, mute: true }, physical: { sendReverb: 0.4 } },
      inserts: {
        fm: [
          { slot: 0, type: 'chorus', params: { rateHz: 0.3 } },
          { slot: 1, clear: true },
          { slot: 2, bypass: true },
        ],
      },
      returns: { reverb: { type: 'gverb', size: 0.8 }, delay: { division: '1/4', pingPong: true } },
      master: { highDb: -3, compRatio: 2 },
    }
    expect(mixParamsSchema.parse(set)).toEqual(set)
  })

  it('moves an insert between slots (a set of its own, or beside the slot changes)', () => {
    const moves = { action: 'set', moves: { fm: [{ from: 0, to: 2 }] } }
    expect(mixParamsSchema.parse(moves)).toEqual(moves)
    const both = {
      action: 'set',
      inserts: { fm: [{ slot: 0, type: 'drive' }] },
      moves: { fm: [{ from: 0, to: 3 }] },
    }
    expect(mixParamsSchema.parse(both)).toEqual(both)
  })

  it.each([
    ['nothing', {}],
    ['an empty strip patch', { strips: { fm: {} } }],
    ['an empty returns object', { returns: {} }],
    ['an empty master patch', { master: {} }],
  ])('refuses a set with %s: it must change something', (_what, fields) => {
    const result = mixParamsSchema.safeParse({ action: 'set', ...fields })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toMatch(/must change something/)
  })

  it.each([
    ['an unknown engine', { strips: { theremin: { levelDb: 0 } } }],
    ['a level past +6 dB', { strips: { fm: { levelDb: 7 } } }],
    ['an unknown strip field', { strips: { fm: { gain: 1 } } }],
    ['a slot past 3', { inserts: { fm: [{ slot: 4, type: 'drive' }] } }],
    ['an unknown insert type', { inserts: { fm: [{ slot: 0, type: 'reverb' }] } }],
    ['a clear beside a type', { inserts: { fm: [{ slot: 0, clear: true, type: 'drive' }] } }],
    ['a slot with nothing to do', { inserts: { fm: [{ slot: 0 }] } }],
    ['an empty slot list', { inserts: { fm: [] } }],
    ['an empty move list', { moves: { fm: [] } }],
    ['a move past slot 3', { moves: { fm: [{ from: 0, to: 4 }] } }],
    ['a move with a slot missing', { moves: { fm: [{ from: 1 }] } }],
    ['a reverb type the returns lack', { returns: { reverb: { type: 'plate' } } }],
    ['a delay division the clock lacks', { returns: { delay: { division: '1/64' } } }],
    ['a master field out of range', { master: { compRatio: 0 } }],
    ['an unknown part', { volume: -6 }],
  ])('refuses %s', (_what, fields) => {
    expect(mixParamsSchema.safeParse({ action: 'set', ...fields }).success).toBe(false)
  })

  it('an insert slot change is clear, or a patch', () => {
    expect(insertSlotChangeSchema.parse({ slot: 1, clear: true })).toEqual({ slot: 1, clear: true })
    expect(insertSlotChangeSchema.parse({ slot: 1, bypass: false })).toEqual({
      slot: 1,
      bypass: false,
    })
    expect(insertSlotChangeSchema.safeParse({ slot: 1, clear: false }).success).toBe(false)
  })
})

describe('delta listen in the mix (#174)', () => {
  it('the state carries the insert listened to, or null, and needs the field', () => {
    const mix = defaultMixState()
    expect(mix.delta).toBeNull()
    const listening = { ...mix, delta: { engine: 'fm', slot: 2 } }
    expect(mixStateSchema.parse(listening)).toEqual(listening)
    const { delta: _delta, ...without } = mix
    expect(mixStateSchema.safeParse(without).success).toBe(false)
    expect(mixStateSchema.safeParse({ ...mix, delta: { engine: 'fm', slot: 4 } }).success).toBe(
      false,
    )
  })

  it('a set can turn it on for one slot or off, on its own or beside other parts', () => {
    expect(mixParamsSchema.parse({ action: 'set', delta: { engine: 'fm', slot: 0 } })).toEqual({
      action: 'set',
      delta: { engine: 'fm', slot: 0 },
    })
    expect(mixParamsSchema.parse({ action: 'set', delta: null })).toEqual({
      action: 'set',
      delta: null,
    })
    expect(
      mixParamsSchema.safeParse({
        action: 'set',
        inserts: { fm: [{ slot: 0, type: 'drive' }] },
        delta: { engine: 'fm', slot: 0 },
      }).success,
    ).toBe(true)
    for (const delta of [
      { engine: 'fm', slot: 4 },
      { engine: 'fm' },
      { engine: 'kazoo', slot: 0 },
      { engine: 'fm', slot: 0, on: true },
      true,
    ]) {
      expect(
        mixParamsSchema.safeParse({ action: 'set', delta }).success,
        JSON.stringify(delta),
      ).toBe(false)
    }
  })
})

describe('the mod method (#95)', () => {
  it('gets', () => {
    expect(modParamsSchema.parse({ action: 'get' })).toEqual({ action: 'get' })
  })

  it('sets LFOs and macros by index, the follower, and assignments in and out', () => {
    const set = {
      action: 'set',
      lfos: [
        { index: 0, shape: 'square', sync: '1/2' },
        { index: 3, rateHz: 0.2, sync: null },
      ],
      follower: { engine: 'fm', attackMs: 5 },
      macros: [{ index: 0, value: 0.5 }],
      assign: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'subtractive', param: 'cutoff' },
          depth: 0.5,
        },
      ],
      unassign: ['a1', { kind: 'strip', engine: 'fm', control: 'pan' }],
    }
    expect(modParamsSchema.parse(set)).toEqual(set)
  })

  it.each([
    ['nothing', {}],
    ['an empty follower patch', { follower: {} }],
  ])('refuses a set with %s: it must change something', (_what, fields) => {
    const result = modParamsSchema.safeParse({ action: 'set', ...fields })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toMatch(/must change something/)
  })

  it.each([
    ['an LFO past 3', { lfos: [{ index: 4, shape: 'sine' }] }],
    ['an LFO change with no field', { lfos: [{ index: 0 }] }],
    ['an LFO rate over 20 Hz', { lfos: [{ index: 0, rateHz: 25 }] }],
    ['a macro past 7', { macros: [{ index: 8, value: 0 }] }],
    ['a macro value over 1', { macros: [{ index: 0, value: 1.5 }] }],
    ['a follower attack out of range', { follower: { attackMs: 0 } }],
    [
      'a depth past ±1',
      {
        assign: [
          {
            source: { kind: 'follower' },
            target: { kind: 'strip', engine: 'fm', control: 'pan' },
            depth: 2,
          },
        ],
      },
    ],
    [
      'a source the modulation lacks',
      {
        assign: [
          {
            source: { kind: 'env', index: 0 },
            target: { kind: 'strip', engine: 'fm', control: 'pan' },
            depth: 1,
          },
        ],
      },
    ],
    ['an empty unassign list', { unassign: [] }],
    ['an unknown part', { pitch: 1 }],
  ])('refuses %s', (_what, fields) => {
    expect(modParamsSchema.safeParse({ action: 'set', ...fields }).success).toBe(false)
  })
})
