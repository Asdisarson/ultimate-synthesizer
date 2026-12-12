import {
  INSERT_TYPES,
  insertParamSpecs,
  LFO_RATE_MAX_HZ,
  LFO_RATE_MIN_HZ,
  MASTER_RANGES,
  type MasterSection,
  quantize,
  RESONATOR_RATIOS,
  SHAPER_CURVES,
  STRIP_LEVEL_MAX_DB,
  STRIP_LEVEL_MIN_DB,
  toNorm,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  DEPTH,
  followerParam,
  INSERT_LABELS,
  INSERT_PARAM_INFO,
  INSERT_SHORT,
  insertParam,
  insertParams,
  LFO_RATE,
  MASTER_COMP_FIELDS,
  MASTER_EQ_FIELDS,
  MASTER_OUT_FIELDS,
  macroParam,
  masterParam,
  RESONATOR_RATIO_LABELS,
  SHAPER_CURVE_LABELS,
  stripParam,
  WRAPPER_PARAM_INFO,
} from './mixer-params.js'
import { formatParamValue } from './param-display.js'

describe('mixer params', () => {
  it('labels every insert type and every one of its spec params', () => {
    for (const type of INSERT_TYPES) {
      expect(INSERT_LABELS[type], type).toBeTruthy()
      expect(INSERT_SHORT[type], type).toBeTruthy()
      for (const spec of insertParamSpecs(type)) {
        const label = (INSERT_PARAM_INFO[type][spec.id] ?? WRAPPER_PARAM_INFO[spec.id])?.label
        expect(label, `${type}.${spec.id}`).toBeTruthy()
        expect(insertParam(type, spec.id)?.def.label, `${type}.${spec.id}`).toBe(label)
      }
    }
  })

  it('every type’s dry/wet is the wrapper’s Mix knob, in %, from the spec’s default (#174)', () => {
    for (const type of INSERT_TYPES) {
      const mix = insertParam(type, 'mix')
      expect(mix?.def, type).toMatchObject({ label: 'Mix', unit: '%', min: 0, max: 1 })
      expect(INSERT_PARAM_INFO[type].mix, type).toBeUndefined()
    }
    expect(insertParam('chorus', 'mix')?.def.default).toBe(0.5)
    expect(insertParam('drive', 'mix')?.def.default).toBe(1)
  })

  it('words every pick: one label per choice of the spec, in its order (#140)', () => {
    for (const type of INSERT_TYPES) {
      for (const spec of insertParamSpecs(type)) {
        const param = insertParam(type, spec.id)
        if (!spec.choices) {
          expect(param?.def.choices, `${type}.${spec.id}`).toBeUndefined()
          continue
        }
        expect(param?.def.kind, `${type}.${spec.id}`).toBe('choice')
        expect(param?.def.choices, `${type}.${spec.id}`).toHaveLength(spec.choices.length)
        expect(param?.def.step).toBe(1)
      }
    }
    expect(SHAPER_CURVE_LABELS.map((label) => label.toLowerCase().split(' ').at(-1))).toEqual([
      ...SHAPER_CURVES,
    ])
    expect(RESONATOR_RATIO_LABELS.map((label) => label.toLowerCase())).toEqual([
      ...RESONATOR_RATIOS,
    ])
    expect(insertParam('resonator', 'ratios')?.def.choices).toEqual(RESONATOR_RATIO_LABELS)
  })

  it('keeps the spec order and range of an insert, scaled back by the knob factor', () => {
    for (const type of INSERT_TYPES) {
      const specs = insertParamSpecs(type)
      const params = insertParams(type)
      expect(params.map((p) => p.def.id)).toEqual(specs.map((s) => s.id))
      specs.forEach((spec, i) => {
        const param = params[i]
        if (!param) throw new Error('missing param')
        expect(param.def.min * param.scale, `${type}.${spec.id} min`).toBeCloseTo(spec.min, 9)
        expect(param.def.max * param.scale, `${type}.${spec.id} max`).toBeCloseTo(spec.max, 9)
        expect(param.def.default * param.scale, `${type}.${spec.id} default`).toBeCloseTo(
          spec.default,
          9,
        )
      })
    }
  })

  it('shows a ms param in seconds with scale 1000 so the formatter reads milliseconds', () => {
    const attack = insertParam('compressor', 'attackMs')
    if (!attack) throw new Error('no attack')
    expect(attack.scale).toBe(1000)
    expect(attack.def.unit).toBe('s')
    expect(formatParamValue(attack.def, 10 / 1000)).toBe('10 ms')
  })

  it('formats a Hz param as Hz below 1000 and kHz above', () => {
    const tone = insertParam('drive', 'toneHz')
    if (!tone) throw new Error('no tone')
    expect(tone.scale).toBe(1)
    expect(tone.def.unit).toBe('Hz')
    expect(formatParamValue(tone.def, 440)).toBe('440 Hz')
    expect(formatParamValue(tone.def, 2500)).toBe('2.50 kHz')
  })

  it('gives every exp def a positive min so toNorm maps its default and both ends', () => {
    const fields = Object.keys(MASTER_RANGES) as (keyof MasterSection)[]
    const defs = [
      ...INSERT_TYPES.flatMap((type) => insertParams(type)),
      ...fields.map((field) => masterParam(field, MASTER_RANGES[field][0])),
      followerParam('attackMs'),
      followerParam('releaseMs'),
      LFO_RATE,
    ].filter((param) => param.def.curve === 'exp')
    expect(defs.length).toBeGreaterThan(10)
    for (const { def } of defs) {
      expect(def.min, def.id).toBeGreaterThan(0)
      expect(() => toNorm(def, def.default), def.id).not.toThrow()
      expect(toNorm(def, def.min), def.id).toBe(0)
      expect(toNorm(def, def.max), def.id).toBe(1)
    }
  })

  it('the resonator’s root is in Hz on an exp curve, its decay a time in seconds (#175)', () => {
    expect(insertParam('resonator', 'rootHz')?.def).toMatchObject({ unit: 'Hz', curve: 'exp' })
    const decay = insertParam('resonator', 'decayMs')
    expect(decay?.scale).toBe(1000)
    expect(decay?.def).toMatchObject({ unit: 's', curve: 'exp' })
  })

  it('the transient shaper: Attack and Sustain in dB, Detect a time, and a trim (#177)', () => {
    expect(INSERT_LABELS.transient).toBe('Transient shaper')
    expect(INSERT_SHORT.transient).toBe('Trans')
    expect(insertParam('transient', 'attackDb')?.def).toMatchObject({ label: 'Attack', unit: 'dB' })
    expect(insertParam('transient', 'sustainDb')?.def).toMatchObject({
      label: 'Sustain',
      unit: 'dB',
    })
    const detect = insertParam('transient', 'detectMs')
    expect(detect?.def).toMatchObject({ label: 'Detect', unit: 's', curve: 'exp' })
    expect(detect?.scale).toBe(1000)
  })

  it('the lo-fi bed: Crackle, Hiss and its tone, Sag and its rate (#178)', () => {
    expect(INSERT_LABELS.lofi).toBe('Lo-fi bed')
    expect(INSERT_SHORT.lofi).toBe('Lo-fi')
    expect(insertParam('lofi', 'crackle')?.def).toMatchObject({ label: 'Crackle' })
    expect(insertParam('lofi', 'hiss')?.def).toMatchObject({ label: 'Hiss', unit: '%' })
    expect(insertParam('lofi', 'hissHz')?.def).toMatchObject({ label: 'Hiss tone', unit: 'Hz' })
    expect(insertParam('lofi', 'sagDb')?.def).toMatchObject({ label: 'Sag', unit: 'dB' })
    expect(insertParam('lofi', 'sagHz')?.def).toMatchObject({ label: 'Sag rate', unit: 'Hz' })
  })

  it('the envelope filter: Cutoff, Resonance, Sensitivity, Depth in octaves, Attack and Release (#179)', () => {
    expect(INSERT_LABELS.envfilter).toBe('Envelope filter')
    expect(INSERT_SHORT.envfilter).toBe('Env flt')
    expect(insertParam('envfilter', 'cutoffHz')?.def).toMatchObject({ label: 'Cutoff', unit: 'Hz' })
    expect(insertParam('envfilter', 'sensDb')?.def).toMatchObject({
      label: 'Sensitivity',
      unit: 'dB',
    })
    expect(insertParam('envfilter', 'depthOct')?.def).toMatchObject({ label: 'Depth', unit: 'oct' })
    expect(insertParam('envfilter', 'attackMs')?.def).toMatchObject({ label: 'Attack', unit: 's' })
    expect(insertParam('envfilter', 'releaseMs')?.def).toMatchObject({
      label: 'Release',
      unit: 's',
    })
  })

  it('the two-band dynamics: Crossover, a threshold and ratio per band, Attack, Release and Makeup (#180)', () => {
    expect(INSERT_LABELS.multiband).toBe('Two-band dynamics')
    expect(INSERT_SHORT.multiband).toBe('2-band')
    expect(insertParams('multiband').map((param) => param.def.label)).toEqual([
      'Crossover',
      'Low thresh',
      'Low ratio',
      'High thresh',
      'High ratio',
      'Attack',
      'Release',
      'Makeup',
      'Mix',
    ])
  })

  it('the width: Width in % up to 200, Mono below in Hz, Haas a time, and a trim (#176)', () => {
    expect(INSERT_LABELS.width).toBe('Width')
    expect(INSERT_SHORT.width).toBe('Width')
    const width = insertParam('width', 'width')
    expect(width?.def).toMatchObject({ label: 'Width', unit: '%', min: 0, max: 2, default: 1 })
    expect(insertParam('width', 'monoHz')?.def).toMatchObject({
      label: 'Mono below',
      unit: 'Hz',
      curve: 'exp',
    })
    const haas = insertParam('width', 'haasMs')
    expect(haas?.def).toMatchObject({ label: 'Haas', unit: 's' })
    expect(haas?.scale).toBe(1000)
    expect(insertParam('width', 'outDb')?.def).toMatchObject({ label: 'Output', unit: 'dB' })
  })

  it('makes bitcrusher bits an integer knob with step 1', () => {
    const bits = insertParam('bitcrusher', 'bits')
    expect(bits?.def.kind).toBe('int')
    expect(bits?.def.step).toBe(1)
  })

  it('spans the strip controls over their documented ranges and units', () => {
    expect([STRIP_LEVEL_MIN_DB, STRIP_LEVEL_MAX_DB]).toEqual([-90, 6])
    const level = stripParam('levelDb').def
    expect([level.min, level.max, level.unit]).toEqual([-90, 6, 'dB'])
    const pan = stripParam('pan').def
    expect([pan.min, pan.max, pan.unit]).toEqual([-1, 1, '%'])
    for (const send of ['sendReverb', 'sendDelay'] as const) {
      const d = stripParam(send).def
      expect([d.min, d.max]).toEqual([0, 1])
    }
  })

  it('takes a master field range from MASTER_RANGES and the given fallback, scaling ms fields', () => {
    const gain = masterParam('lowDb', 3)
    expect([gain.def.min, gain.def.max, gain.def.default, gain.scale]).toEqual([-15, 15, 3, 1])
    const release = masterParam('compReleaseMs', 100)
    expect(release.scale).toBe(1000)
    expect(release.def.min).toBeCloseTo(0.01, 9)
    expect(release.def.max).toBeCloseTo(1, 9)
    expect(release.def.default).toBeCloseTo(0.1, 9)
  })

  it('covers every master field in exactly the EQ, compressor and output field lists', () => {
    const listed = [...MASTER_EQ_FIELDS, ...MASTER_COMP_FIELDS, ...MASTER_OUT_FIELDS]
    expect(new Set(listed).size).toBe(listed.length)
    expect(new Set<string>(listed)).toEqual(new Set(Object.keys(MASTER_RANGES)))
  })

  it('labels macro knobs M1.. with ids macro1.., and fixes the depth and LFO rate ranges', () => {
    expect(macroParam(0).def.label).toBe('M1')
    expect(macroParam(0).def.id).toBe('macro1')
    expect(macroParam(7).def.id).toBe('macro8')
    expect([DEPTH.def.min, DEPTH.def.max, DEPTH.def.default, DEPTH.def.unit]).toEqual([
      -1,
      1,
      0,
      '%',
    ])
    expect([LFO_RATE_MIN_HZ, LFO_RATE_MAX_HZ]).toEqual([0.01, 20])
    expect([LFO_RATE.def.min, LFO_RATE.def.max, LFO_RATE.def.unit, LFO_RATE.def.curve]).toEqual([
      0.01,
      20,
      'Hz',
      'exp',
    ])
  })

  it('keeps every time knob on its own default and lets a sub-millisecond attack be set', () => {
    for (const type of INSERT_TYPES) {
      for (const { def } of insertParams(type)) {
        if (def.unit !== 's' || def.kind !== 'continuous') continue
        expect(quantize(def, def.default), `${type}.${def.id}`).toBe(def.default)
      }
    }
    const attack = insertParam('compressor', 'attackMs')?.def
    if (!attack) throw new Error('no compressor attack')
    expect(quantize(attack, 0.0005)).toBe(0.0005)
  })
})
