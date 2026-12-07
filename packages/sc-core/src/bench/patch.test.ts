import { describe, expect, it } from 'vitest'
import { defaultParams } from './modules.js'
import { EMPTY_PATCH, MAX_PROCESSORS, normalizePatch } from './patch.js'

describe('a stored sample path', () => {
  it('is kept when absolute and dropped when relative', () => {
    const patch = (sample: unknown) =>
      normalizePatch({ processors: [{ id: 'p1', type: 'play', sample }] }).processors[0]?.sample
    expect(patch('/sounds/a.wav')).toBe('/sounds/a.wav')
    expect(patch('a.wav')).toBeNull()
    expect(patch(7)).toBeNull()
  })
})

describe('normalizePatch', () => {
  it('reads nothing as the empty patch', () => {
    for (const raw of [undefined, null, 7, 'x', [], {}])
      expect(normalizePatch(raw)).toEqual(EMPTY_PATCH)
  })

  it('keeps a whole patch as it is', () => {
    const patch = {
      version: 1,
      level: 0.8,
      processors: [
        {
          id: 'p1',
          type: 'gen',
          params: defaultParams('gen'),
          bypass: true,
          snapshots: [defaultParams('gen'), null, null, null, null, null, null, null],
          locks: ['freq'],
        },
        {
          id: 'p2',
          type: 'play',
          params: defaultParams('play'),
          bypass: false,
          snapshots: Array(8).fill(null),
          locks: [],
          sample: '/a/b.wav',
        },
      ],
      modulators: [{ id: 'm1', type: 'agitate', params: defaultParams('agitate') }],
      connections: [{ id: 'c1', from: 'm1', to: { module: 'p1', param: 'freq' }, depth: -1.5 }],
    }
    expect(normalizePatch(patch)).toEqual(patch)
    expect(normalizePatch(JSON.parse(JSON.stringify(patch)))).toEqual(patch)
  })

  it('each field falls back on its own', () => {
    const patch = normalizePatch({
      level: 99,
      processors: [
        {
          id: 'p1',
          type: 'comb',
          params: { pitch: 1e6, mix: 'loud' },
          bypass: 'yes',
          snapshots: [{ pitch: 30 }, 4],
          locks: ['pitch', 'pitch', 'nope', 3],
        },
      ],
    })
    const comb = patch.processors[0]
    expect(patch.level).toBe(2)
    expect(comb?.params).toEqual({ ...defaultParams('comb'), pitch: 96 })
    expect(comb?.bypass).toBe(false)
    expect(comb?.snapshots).toHaveLength(8)
    expect(comb?.snapshots[0]).toEqual({ ...defaultParams('comb'), pitch: 30 })
    expect(comb?.snapshots[1]).toBeNull()
    expect(comb?.locks).toEqual(['pitch'])
    expect(comb).not.toHaveProperty('sample')
  })

  it('drops what cannot be placed: unknown or misplaced modules, bad or repeated ids, connections to nothing', () => {
    const patch = normalizePatch({
      processors: [
        { id: 'p1', type: 'gen' },
        { id: 'p1', type: 'comb' },
        { id: 'P 2', type: 'comb' },
        { id: 'p3', type: 'agitate' },
        { id: 'p4', type: 'mystery' },
      ],
      modulators: [
        { id: 'm1', type: 'lever' },
        { id: 'm2', type: 'gen' },
        { id: 'p1', type: 'peak' },
      ],
      connections: [
        { id: 'c1', from: 'm1', to: { module: 'p1', param: 'freq' } },
        { id: 'c2', from: 'm9', to: { module: 'p1', param: 'freq' } },
        { id: 'c3', from: 'm1', to: { module: 'p9', param: 'freq' } },
        { id: 'c4', from: 'm1', to: { module: 'p1', param: 'nope' } },
        { id: 'c5', from: 'm1', to: { module: 'm1', param: 'value' } },
        { id: 'c1', from: 'm1', to: { module: 'p1', param: 'ratio' } },
      ],
    })
    expect(patch.processors.map((m) => m.id)).toEqual(['p1'])
    expect(patch.modulators.map((m) => m.id)).toEqual(['m1'])
    expect(patch.connections).toEqual([
      { id: 'c1', from: 'm1', to: { module: 'p1', param: 'freq' }, depth: 1 },
    ])
  })

  it('stops at the chain’s limit', () => {
    const processors = Array.from({ length: MAX_PROCESSORS + 5 }, (_, i) => ({
      id: `p${i}`,
      type: 'gain',
    }))
    expect(normalizePatch({ processors }).processors).toHaveLength(MAX_PROCESSORS)
  })
})
