import { describe, expect, it } from 'vitest'
import {
  applyInsertPatch,
  defaultInsertParams,
  INSERT_TYPES,
  insertDefName,
  insertParamSpecs,
  newInsert,
  RESONATOR_RATIO_SETS,
  RESONATOR_RATIOS,
  SHAPER_CURVES,
} from './inserts.js'

describe('insert catalog (#90)', () => {
  it('has the nine inserts of 75.2 (#90), the waveshaper (#140), the resonator (#175), the width (#176), the transient shaper (#177), the lo-fi bed (#178), the envelope filter (#179), the two-band dynamics (#180) and the rotary speaker (#195), each with its own def', () => {
    expect(INSERT_TYPES).toEqual([
      'drive',
      'eq',
      'compressor',
      'chorus',
      'bitcrusher',
      'phaser',
      'autofilter',
      'tape',
      'gate',
      'shaper',
      'resonator',
      'width',
      'transient',
      'lofi',
      'envfilter',
      'multiband',
      'rotary',
    ])
    expect(new Set(INSERT_TYPES.map(insertDefName)).size).toBe(17)
    expect(insertDefName('drive')).toBe('usyn-insert-drive')
  })

  it('every param has a range holding its default, and never a reserved name', () => {
    for (const type of INSERT_TYPES) {
      const specs = insertParamSpecs(type)
      expect(specs.length).toBeGreaterThan(0)
      for (const spec of specs) {
        expect(spec.min).toBeLessThan(spec.max)
        expect(spec.default).toBeGreaterThanOrEqual(spec.min)
        expect(spec.default).toBeLessThanOrEqual(spec.max)
        expect(['bus', 'bypass', 'delta']).not.toContain(spec.id)
      }
    }
  })

  it('every type has one dry/wet mix, last, 0–1: 0.5 where it always was, 1 where it had none (#174)', () => {
    const mixes = Object.fromEntries(
      INSERT_TYPES.map((type) => {
        const specs = insertParamSpecs(type)
        expect(specs.filter((spec) => spec.id === 'mix')).toHaveLength(1)
        expect(specs.at(-1)).toMatchObject({ id: 'mix', min: 0, max: 1 })
        expect(specs.at(-1)?.choices).toBeUndefined()
        return [type, specs.at(-1)?.default]
      }),
    )
    expect(mixes).toEqual({
      drive: 1,
      eq: 1,
      compressor: 1,
      chorus: 0.5,
      bitcrusher: 1,
      phaser: 0.5,
      autofilter: 1,
      tape: 1,
      gate: 1,
      shaper: 1,
      resonator: 1,
      width: 1,
      transient: 1,
      lofi: 1,
      envfilter: 1,
      multiband: 1,
      rotary: 1,
    })
    // The same array each call: the specs are built once.
    expect(insertParamSpecs('drive')).toBe(insertParamSpecs('drive'))
  })

  it('a new insert starts on, at its defaults', () => {
    expect(newInsert('drive')).toEqual({
      type: 'drive',
      bypass: false,
      params: defaultInsertParams('drive'),
    })
  })
})

describe('insert patches (#90)', () => {
  it('changes params and bypass, keeping the rest', () => {
    const next = applyInsertPatch(newInsert('drive'), { params: { driveDb: 24 }, bypass: true })
    expect(next).toEqual({
      type: 'drive',
      bypass: true,
      params: { ...defaultInsertParams('drive'), driveDb: 24 },
    })
  })

  it('a new type starts at that type’s defaults, with the patch’s params on top', () => {
    const next = applyInsertPatch(newInsert('drive'), {
      type: 'gate',
      params: { thresholdDb: -30 },
    })
    expect(next).toEqual({
      type: 'gate',
      bypass: false,
      params: { ...defaultInsertParams('gate'), thresholdDb: -30 },
    })
  })

  it('an empty slot takes a patch only with a type', () => {
    expect(applyInsertPatch(null, { type: 'eq' })).toEqual(newInsert('eq'))
    expect(() => applyInsertPatch(null, { bypass: true })).toThrow(/empty/)
  })

  it('refuses a param the type does not have, one out of range, or an unknown type', () => {
    expect(() => applyInsertPatch(newInsert('drive'), { params: { thresholdDb: -10 } })).toThrow()
    expect(() => applyInsertPatch(newInsert('drive'), { params: { mix: 1.5 } })).toThrow(RangeError)
    expect(applyInsertPatch(newInsert('drive'), { params: { mix: 0.25 } }).params.mix).toBe(0.25)
    expect(() => applyInsertPatch(newInsert('drive'), { params: { driveDb: 99 } })).toThrow()
    expect(() =>
      applyInsertPatch(newInsert('drive'), { params: { driveDb: Number.NaN } }),
    ).toThrow()
    expect(() => applyInsertPatch(null, { type: 'reverb' as never })).toThrow()
    expect(() => applyInsertPatch(newInsert('drive'), { out: 0 } as never)).toThrow()
  })

  it('the waveshaper’s curve is a pick: one whole index per word, rounded on the way in (#140)', () => {
    const curve = insertParamSpecs('shaper').find((spec) => spec.id === 'curve')
    expect(curve).toMatchObject({ min: 0, max: SHAPER_CURVES.length - 1, default: 0 })
    expect(curve?.choices).toEqual(SHAPER_CURVES)
    // Only the curve: every other insert param anywhere is a knob.
    const picks = INSERT_TYPES.flatMap((type) =>
      insertParamSpecs(type)
        .filter((spec) => spec.choices)
        .map((spec) => `${type}.${spec.id}`),
    )
    expect(picks).toEqual(['shaper.curve', 'resonator.ratios'])
    expect(applyInsertPatch(newInsert('shaper'), { params: { curve: 2.6 } }).params.curve).toBe(3)
    expect(() => applyInsertPatch(newInsert('shaper'), { params: { curve: 5 } })).toThrow(
      RangeError,
    )
    // A knob keeps its fraction.
    expect(applyInsertPatch(newInsert('shaper'), { params: { bias: 0.25 } }).params.bias).toBe(0.25)
  })

  it('the resonator: a fixed root in Hz, a decay, and its ratio sets as a pick (#175)', () => {
    const specs = insertParamSpecs('resonator')
    expect(specs.map((spec) => spec.id)).toEqual(['rootHz', 'decayMs', 'ratios', 'outDb', 'mix'])
    expect(specs.find((spec) => spec.id === 'rootHz')).toMatchObject({ min: 40, max: 2000 })
    const ratios = specs.find((spec) => spec.id === 'ratios')
    expect(ratios).toMatchObject({ min: 0, max: RESONATOR_RATIOS.length - 1, default: 0 })
    expect(ratios?.choices).toEqual(RESONATOR_RATIOS)
    expect(RESONATOR_RATIOS).toEqual(['harmonic', 'octaves', 'fifths', 'minor', 'major'])
    // Four combs per set, the root first; none below the root, so the def's
    // longest delay is one period of the lowest root.
    for (const word of RESONATOR_RATIOS) {
      const set = RESONATOR_RATIO_SETS[word]
      expect(set, word).toHaveLength(4)
      expect(set[0], word).toBe(1)
      for (const ratio of set) expect(ratio, word).toBeGreaterThanOrEqual(1)
    }
    expect(
      applyInsertPatch(newInsert('resonator'), { params: { ratios: 2.6 } }).params.ratios,
    ).toBe(3)
    expect(() => applyInsertPatch(newInsert('resonator'), { params: { rootHz: 20 } })).toThrow(
      RangeError,
    )
  })

  it('the width: side level 0 to 2 (100 % by default), mono below a corner, a Haas delay and a trim; neutral at its defaults (#176)', () => {
    const specs = insertParamSpecs('width')
    expect(specs.map((spec) => spec.id)).toEqual(['width', 'monoHz', 'haasMs', 'outDb', 'mix'])
    expect(specs.find((spec) => spec.id === 'width')).toMatchObject({ min: 0, max: 2, default: 1 })
    // At its lowest the corner is under the audible band: nothing is made mono.
    expect(specs.find((spec) => spec.id === 'monoHz')).toMatchObject({ min: 20, default: 20 })
    expect(specs.find((spec) => spec.id === 'haasMs')).toMatchObject({
      min: 0,
      max: 25,
      default: 0,
    })
    expect(specs.find((spec) => spec.id === 'outDb')).toMatchObject({ default: 0 })
    expect(specs.some((spec) => spec.choices)).toBe(false)
  })

  it('the transient shaper: attack and sustain in dB either way, a detection time, and a trim; neutral at its defaults (#177)', () => {
    const specs = insertParamSpecs('transient')
    expect(specs.map((spec) => spec.id)).toEqual([
      'attackDb',
      'sustainDb',
      'detectMs',
      'outDb',
      'mix',
    ])
    for (const id of ['attackDb', 'sustainDb']) {
      expect(specs.find((spec) => spec.id === id)).toMatchObject({ min: -18, max: 18, default: 0 })
    }
    expect(specs.find((spec) => spec.id === 'detectMs')).toMatchObject({ min: 5, max: 100 })
    expect(specs.find((spec) => spec.id === 'outDb')).toMatchObject({ default: 0 })
  })

  it('the lo-fi bed: crackle by density, a band of hiss by level and centre, a level sag by depth and rate; each part off at its minimum (#178)', () => {
    const specs = insertParamSpecs('lofi')
    expect(specs.map((spec) => spec.id)).toEqual([
      'crackle',
      'hiss',
      'hissHz',
      'sagDb',
      'sagHz',
      'mix',
    ])
    // Each part's amount starts at 0: no crackle, no hiss, no sag.
    for (const id of ['crackle', 'hiss', 'sagDb']) {
      expect(specs.find((spec) => spec.id === id)?.min, id).toBe(0)
    }
    expect(specs.find((spec) => spec.id === 'hissHz')).toMatchObject({ min: 500, max: 12000 })
  })

  it('the envelope filter: a resting cutoff and resonance, and the sweep by sensitivity, depth in octaves, attack and release (#179)', () => {
    const specs = insertParamSpecs('envfilter')
    expect(specs.map((spec) => spec.id)).toEqual([
      'cutoffHz',
      'resonance',
      'sensDb',
      'depthOct',
      'attackMs',
      'releaseMs',
      'mix',
    ])
    expect(specs.find((spec) => spec.id === 'depthOct')).toMatchObject({ min: 0, max: 8 })
    expect(specs.find((spec) => spec.id === 'resonance')).toMatchObject({ min: 0, max: 0.95 })
    expect(specs.find((spec) => spec.id === 'sensDb')?.min).toBe(0)
  })

  it('the two-band dynamics: a crossover, a threshold and ratio per band, one attack and release, and a makeup (#180)', () => {
    const specs = insertParamSpecs('multiband')
    expect(specs.map((spec) => spec.id)).toEqual([
      'crossHz',
      'lowThresholdDb',
      'lowRatio',
      'highThresholdDb',
      'highRatio',
      'attackMs',
      'releaseMs',
      'makeupDb',
      'mix',
    ])
    for (const id of ['lowRatio', 'highRatio']) {
      expect(specs.find((spec) => spec.id === id)).toMatchObject({ min: 1, max: 20 })
    }
    expect(specs.find((spec) => spec.id === 'makeupDb')).toMatchObject({ min: 0, default: 0 })
  })
})

describe('the rotary speaker (#195)', () => {
  it('a speed between a slow and a fast rate, a depth, and the wrapper’s mix; all knobs, so the speed can be learned and modulated', () => {
    const specs = insertParamSpecs('rotary')
    expect(specs.map((spec) => spec.id)).toEqual(['speed', 'slowHz', 'fastHz', 'depth', 'mix'])
    expect(specs.every((spec) => spec.choices === undefined)).toBe(true)
    expect(defaultInsertParams('rotary')).toEqual({
      speed: 0,
      slowHz: 0.8,
      fastHz: 6.6,
      depth: 0.6,
      mix: 1,
    })
  })
})
