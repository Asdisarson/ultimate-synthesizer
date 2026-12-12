import { describe, expect, it } from 'vitest'
import {
  clampParam,
  defaultParams,
  ENGINES,
  type EngineDef,
  type EngineId,
  getEngine,
  LAG_PARAM,
  PARAM_GROUPS,
  type ParamDef,
  presetParams,
  presetPerformance,
  synthDefFor,
  synthDefNames,
} from './catalog.js'
import { DEFAULT_PERFORMANCE, performanceSchema } from './perform/schema.js'

/** Straight from the design: the rack owns these controls on every engine SynthDef. */
const RESERVED = [
  'freq',
  'gate',
  'amp',
  'bend',
  'mod',
  'out',
  'pan',
  'buf',
  'tableBase',
  'numTables',
]
/** Every engine has an ADSR + a level control (grill: "Engine designs"). */
const REQUIRED = ['attack', 'decay', 'sustain', 'release', 'level']
/** Valid as a JS identifier, an `engine.param` path segment and an sclang `\symbol`. */
const IDENTIFIER = /^[a-z][A-Za-z0-9]*$/
const DEF_NAME = /^usyn-[a-z]+(-[a-z][a-z0-9]*)*$/

/**
 * Every invariant the ticket's acceptance list names, as readable issues
 * (empty = valid). Lives here, not in production: nothing at runtime needs to
 * re-validate a constant catalog — the tests below prove each check fires.
 */
function catalogIssues(engines: readonly EngineDef[]): string[] {
  const issues: string[] = []
  const engineIds = new Set<string>()
  const groupOrder = PARAM_GROUPS.map((group) => group.id as string)

  for (const engine of engines) {
    const e = engine.id
    if (!IDENTIFIER.test(e)) issues.push(`${e}: engine id is not an identifier`)
    if (engineIds.has(e)) issues.push(`${e}: duplicate engine id`)
    engineIds.add(e)
    if (!Number.isInteger(engine.voiceCap) || engine.voiceCap < 1) {
      issues.push(`${e}: voiceCap must be a positive integer`)
    }
    if (!(engine.bendRange > 0)) issues.push(`${e}: bendRange must be positive`)

    const byId = new Map<string, ParamDef>()
    let lastGroup = 0
    for (const p of engine.params) {
      const at = `${e}.${p.id}`
      if (!IDENTIFIER.test(p.id)) issues.push(`${at}: param id is not an identifier`)
      if (byId.has(p.id)) issues.push(`${at}: duplicate param id`)
      byId.set(p.id, p)
      if (RESERVED.includes(p.id)) issues.push(`${at}: reserved control name`)
      if (!(p.min < p.max)) issues.push(`${at}: min must be below max`)
      if (!(p.default >= p.min && p.default <= p.max)) issues.push(`${at}: default out of range`)
      if (p.curve === 'exp' && !(p.min > 0)) issues.push(`${at}: exp curve needs min > 0`)
      if (!(p.step > 0)) issues.push(`${at}: step must be positive`)
      if (p.kind !== 'continuous') {
        const bounds = [p.min, p.max, p.default]
        if (!bounds.every(Number.isInteger) || p.step !== 1 || p.curve !== 'lin') {
          issues.push(`${at}: ${p.kind} params need integer bounds, step 1 and a lin curve`)
        }
      }
      if (p.kind === 'toggle' && (p.min !== 0 || p.max !== 1)) {
        issues.push(`${at}: toggles run 0..1`)
      }
      if (p.kind === 'choice') {
        if (p.min !== 0 || p.choices?.length !== p.max + 1) {
          issues.push(`${at}: choice params run 0..choices.length-1`)
        }
      } else if (p.choices !== undefined) {
        issues.push(`${at}: only choice params carry choices`)
      }
      const group = groupOrder.indexOf(p.group)
      if (group < 0) issues.push(`${at}: unknown group ${p.group}`)
      else if (group < lastGroup) issues.push(`${at}: listed out of group order`)
      else lastGroup = group
    }
    // The ADSR is all four or none: an engine with none is one-shots (the Drum, #194).
    const adsr = ['attack', 'decay', 'sustain', 'release']
    const oneShot = adsr.every((id) => !byId.has(id))
    for (const id of REQUIRED) {
      if (oneShot && adsr.includes(id)) continue
      if (!byId.has(id)) issues.push(`${e}: missing required param ${id}`)
    }

    const target = byId.get(engine.macro.target)
    if (!target) issues.push(`${e}: macro target ${engine.macro.target} does not exist`)
    else if (target.kind !== 'continuous' || target.scope !== 'live') {
      issues.push(`${e}: macro target ${target.id} must be a live continuous param`)
    }

    if (typeof engine.synthDef === 'string') {
      if (!DEF_NAME.test(engine.synthDef)) issues.push(`${e}: bad SynthDef name`)
    } else {
      const { byParam, defs } = engine.synthDef
      const selector = byId.get(byParam)
      // A choice indexes the defs; an int (the unison count) is its own index, 0..max.
      const values =
        selector?.kind === 'choice'
          ? selector.choices?.length
          : selector?.kind === 'int'
            ? selector.max + 1
            : undefined
      if (values === undefined || selector?.scope !== 'noteOn') {
        issues.push(`${e}: SynthDef selector ${byParam} must be a noteOn choice or int param`)
      } else if (defs.length !== values) {
        issues.push(`${e}: one SynthDef per ${byParam} value`)
      }
      if (!defs.every((def) => DEF_NAME.test(def))) issues.push(`${e}: bad SynthDef name`)
    }

    if (engine.presets.length !== 3) {
      issues.push(`${e}: expected exactly 3 presets, found ${engine.presets.length}`)
    }
    const presetNames = new Set<string>()
    for (const preset of engine.presets) {
      const at = `${e} preset "${preset.name}"`
      if (preset.name.trim().length === 0 || preset.name.length > 64) {
        issues.push(`${at}: name must be 1-64 chars`)
      }
      if (presetNames.has(preset.name)) issues.push(`${at}: duplicate preset name`)
      presetNames.add(preset.name)
      if (Object.keys(preset.params).length === 0) issues.push(`${at}: sets no params`)
      for (const [id, value] of Object.entries(preset.params)) {
        const p = byId.get(id)
        if (!p) issues.push(`${at}: unknown param ${id}`)
        else if (!(value >= p.min && value <= p.max)) issues.push(`${at}: ${id} out of range`)
        else if (p.kind !== 'continuous' && !Number.isInteger(value)) {
          issues.push(`${at}: ${id} must be an integer`)
        }
      }
    }
  }
  return issues
}

const timeParam = (id: string, value: number): ParamDef => ({
  id,
  label: id,
  group: 'env',
  kind: 'continuous',
  min: 0.001,
  max: 10,
  default: value,
  step: 0.001,
  curve: 'exp',
  unit: 's',
  scope: 'live',
})

/** A minimal hand-built engine that satisfies every invariant. */
function fixture(): EngineDef {
  return {
    id: 'test' as EngineId,
    label: 'Test',
    synthDef: 'usyn-test',
    voiceCap: 16,
    macro: { target: 'cutoff', label: 'Cutoff +4 oct' },
    needs: [],
    bendRange: 2,
    params: [
      {
        id: 'cutoff',
        label: 'Cutoff',
        group: 'tone',
        kind: 'continuous',
        min: 30,
        max: 18_000,
        default: 2000,
        step: 1,
        curve: 'exp',
        unit: 'Hz',
        scope: 'live',
      },
      timeParam('attack', 0.01),
      timeParam('decay', 0.3),
      { ...timeParam('sustain', 0.7), min: 0, max: 1, curve: 'lin', unit: '%' },
      timeParam('release', 0.5),
      {
        id: 'level',
        label: 'Level',
        group: 'amp',
        kind: 'continuous',
        min: -60,
        max: 6,
        default: 0,
        step: 0.1,
        curve: 'lin',
        unit: 'dB',
        scope: 'live',
      },
    ],
    presets: [
      { name: 'Dark', params: { cutoff: 300 } },
      { name: 'Bright', params: { cutoff: 9000, release: 1 } },
      { name: 'Quiet', params: { level: -12 } },
    ],
  }
}

const physicalModel: ParamDef = {
  id: 'model',
  label: 'Model',
  group: 'source',
  kind: 'choice',
  min: 0,
  max: 2,
  default: 0,
  step: 1,
  curve: 'lin',
  unit: '',
  choices: ['String', 'Bar', 'Tube'],
  scope: 'noteOn',
}

function withParam(engine: EngineDef, id: string, patch: Partial<ParamDef>): EngineDef {
  return { ...engine, params: engine.params.map((p) => (p.id === id ? { ...p, ...patch } : p)) }
}

describe('catalog invariant checks', () => {
  it('accept the hand-built fixture', () => {
    expect(catalogIssues([fixture()])).toEqual([])
  })

  const breaks: Array<[string, (engine: EngineDef) => EngineDef, RegExp]> = [
    [
      'an engine id that is not an identifier',
      (e) => ({ ...e, id: 'my engine' as EngineId }),
      /engine id is not an identifier/,
    ],
    [
      'a param id that is not an identifier',
      (e) => withParam(e, 'cutoff', { id: 'cut-off' }),
      /param id is not an identifier/,
    ],
    [
      'a duplicate param id',
      (e) => ({ ...e, params: [...e.params, timeParam('attack', 1)] }),
      /duplicate param id/,
    ],
    [
      'a reserved control name',
      (e) => withParam(e, 'cutoff', { id: 'freq' }),
      /reserved control name/,
    ],
    [
      'a default above max',
      (e) => withParam(e, 'cutoff', { default: 20_000 }),
      /default out of range/,
    ],
    ['a default below min', (e) => withParam(e, 'level', { default: -61 }), /default out of range/],
    [
      'an exp curve starting at 0',
      (e) => withParam(e, 'cutoff', { min: 0 }),
      /exp curve needs min > 0/,
    ],
    [
      'an int param with a fractional default',
      (e) => withParam(e, 'level', { kind: 'int', step: 1, default: 0.5 }),
      /integer bounds/,
    ],
    [
      'a toggle that runs past 1',
      (e) => withParam(e, 'level', { kind: 'toggle', step: 1, min: 0, max: 2, default: 0 }),
      /toggles run 0..1/,
    ],
    [
      'a choice param whose range misses a choice',
      (e) => ({ ...e, params: [{ ...physicalModel, max: 1 }, ...e.params] }),
      /choices.length/,
    ],
    [
      'choices on a continuous param',
      (e) => withParam(e, 'cutoff', { choices: ['a', 'b'] }),
      /only choice params/,
    ],
    [
      'params listed out of group order',
      (e) => ({ ...e, params: [...e.params].reverse() }),
      /out of group order/,
    ],
    [
      'a missing level param',
      (e) => ({ ...e, params: e.params.filter((p) => p.id !== 'level') }),
      /missing required param level/,
    ],
    [
      'a missing release param',
      (e) => ({ ...e, params: e.params.filter((p) => p.id !== 'release') }),
      /missing required param release/,
    ],
    [
      'two presets',
      (e) => ({ ...e, presets: e.presets.slice(0, 2) }),
      /exactly 3 presets, found 2/,
    ],
    [
      'four presets',
      (e) => ({ ...e, presets: [...e.presets, { name: 'More', params: { cutoff: 50 } }] }),
      /exactly 3 presets, found 4/,
    ],
    [
      'a duplicate preset name',
      (e) => ({
        ...e,
        presets: [e.presets[0], e.presets[0], e.presets[1]] as EngineDef['presets'],
      }),
      /duplicate preset name/,
    ],
    [
      'a preset naming an unknown param',
      (e) => ({ ...e, presets: [{ name: 'X', params: { cutof: 300 } }, ...e.presets.slice(1)] }),
      /unknown param cutof/,
    ],
    [
      'a preset value out of range',
      (e) => ({ ...e, presets: [{ name: 'X', params: { cutoff: 5 } }, ...e.presets.slice(1)] }),
      /cutoff out of range/,
    ],
    [
      'a macro target that does not exist',
      (e) => ({ ...e, macro: { target: 'cutof', label: 'x' } }),
      /macro target cutof does not exist/,
    ],
    [
      'a noteOn macro target',
      (e) => withParam(e, 'cutoff', { scope: 'noteOn' }),
      /must be a live continuous param/,
    ],
    [
      'a model selector with one SynthDef too few',
      (e) => ({
        ...e,
        params: [physicalModel, ...e.params],
        synthDef: { byParam: 'model', defs: ['usyn-a', 'usyn-b'] },
      }),
      /one SynthDef per model value/,
    ],
    [
      'a SynthDef selected by a missing param',
      (e) => ({ ...e, synthDef: { byParam: 'model', defs: ['usyn-a'] } }),
      /selector model must be a noteOn choice/,
    ],
  ]

  it.each(breaks)('flag %s', (_, mutate, expected) => {
    const issues = catalogIssues([mutate(fixture())])
    expect(
      issues.some((issue) => expected.test(issue)),
      issues.join('\n'),
    ).toBe(true)
  })

  it('flag a duplicate engine id across the catalog', () => {
    expect(catalogIssues([fixture(), fixture()])).toContain('test: duplicate engine id')
  })
})

describe('ENGINES', () => {
  it('passes every catalog invariant', () => {
    expect(catalogIssues(ENGINES)).toEqual([])
  })

  it('lists the engines in rail order: the first seven, then the engine pack’s (#193)', () => {
    expect(ENGINES.map((engine) => engine.id)).toEqual([
      'subtractive',
      'fm',
      'wavetable',
      'additive',
      'sampler',
      'granular',
      'physical',
      'vowel',
      'drum',
      'organ',
      'fm4',
    ])
  })

  it('builds each engine from the param set in the design table', () => {
    const env = ['attack', 'decay', 'sustain', 'release', 'level', LAG_PARAM]
    const expected: Record<EngineId, string[]> = {
      subtractive: [
        'shape',
        'pw',
        'detune',
        'unison',
        'spread',
        'sub',
        'noise',
        'sync',
        'syncRatio',
        'syncEnv',
        'cutoff',
        'res',
        'envAmt',
        'keyTrack',
      ],
      fm: ['ratio', 'index', 'indexEnv', 'modDecay', 'feedback'],
      wavetable: ['position', 'lfoRate', 'lfoDepth', 'detune', 'unison', 'spread', 'cutoff', 'res'],
      additive: ['partials', 'tilt', 'evenLevel', 'stretch', 'shimmer'],
      sampler: ['root', 'tune', 'start', 'end', 'loop', 'cutoff', 'res'],
      granular: [
        'lock',
        'lockRatio',
        'density',
        'size',
        'position',
        'spray',
        'scan',
        'pitchJitter',
        'spread',
        'root',
      ],
      // The table's resonator `decay` would collide with the ADSR `decay` control.
      physical: ['model', 'brightness', 'decayTime', 'damping', 'material', 'breath', 'noise'],
      vowel: ['vowel', 'size', 'width', 'bright', 'vibrato', 'vibRate'],
      drum: ['map', 'piece', 'punch'],
      fm4: [
        'algorithm',
        'feedback',
        ...[1, 2, 3, 4].flatMap((n) => [`ratio${n}`, `level${n}`, `attack${n}`, `decay${n}`]),
      ],
      organ: [
        'draw1',
        'draw2',
        'draw3',
        'draw4',
        'draw5',
        'draw6',
        'draw7',
        'draw8',
        'draw9',
        'click',
        'vibrato',
      ],
    }
    // The Drum has no ADSR: each piece has a Tune and a Decay of its own.
    const pieces = ['kick', 'snare', 'hat', 'open', 'tom', 'clap']
    const drumOwn = [
      ...pieces.map((p) => `${p}Tune`),
      ...pieces.map((p) => `${p}Decay`),
      'level',
      LAG_PARAM,
    ]
    for (const [id, designParams] of Object.entries(expected)) {
      const ids = getEngine(id as EngineId).params.map((p) => p.id)
      const rest = id === 'drum' ? drumOwn : env
      expect(ids.sort(), id).toEqual([...designParams, ...rest].sort())
    }
  })

  it('ships three factory presets per engine, by name', () => {
    const names = Object.fromEntries(ENGINES.map((e) => [e.id, e.presets.map((p) => p.name)]))
    expect(names).toEqual({
      subtractive: ['Warm Pad', 'Acid Bass', 'Bright Lead'],
      fm: ['E-Piano', 'Bell', 'Growl Bass'],
      wavetable: ['Morph Pad', 'Digital Pluck', 'Glass Lead'],
      additive: ['Organ', 'Hollow Clarinet', 'Shimmer Choir'],
      sampler: ['Tape Voice', 'Looped Texture', 'Low Drone'],
      granular: ['Cloud', 'Frozen', 'Stutter'],
      physical: ['Nylon Pluck', 'Marimba', 'Breathy Flute'],
      vowel: ['Choir Ah', 'Ooh Pad', 'Vox Lead'],
      drum: ['Box Kit', 'Tight Kit', 'Sub Kick Bass'],
      organ: ['Jazz Trio', 'Full Gospel', 'Soft Flutes'],
      fm4: ['Tine Piano', 'Brass Stack', 'Glass Bells'],
    })
  })

  it('gives every factory preset a sound of its own', () => {
    for (const engine of ENGINES) {
      const sounds = engine.presets.map((preset) => JSON.stringify(presetParams(engine, preset)))
      expect(new Set([JSON.stringify(defaultParams(engine)), ...sounds]).size, engine.id).toBe(4)
    }
  })

  it('wires each mod wheel macro to its design target', () => {
    const targets = Object.fromEntries(ENGINES.map((e) => [e.id, e.macro.target]))
    expect(targets).toEqual({
      subtractive: 'cutoff',
      fm: 'index',
      wavetable: 'position',
      additive: 'tilt',
      sampler: 'cutoff',
      granular: 'spray',
      physical: 'brightness',
      vowel: 'vowel',
      drum: 'punch',
      organ: 'vibrato',
      fm4: 'feedback',
    })
  })

  it('caps granular at 8 voices and every other engine at 16', () => {
    const caps = Object.fromEntries(ENGINES.map((e) => [e.id, e.voiceCap]))
    expect(caps).toEqual({
      subtractive: 16,
      fm: 16,
      wavetable: 16,
      additive: 16,
      sampler: 16,
      granular: 8,
      physical: 16,
      vowel: 16,
      drum: 16,
      organ: 16,
      fm4: 16,
    })
  })

  it('declares the buffers the sample and wavetable engines need', () => {
    const needs = Object.fromEntries(ENGINES.map((e) => [e.id, [...e.needs]]))
    expect(needs).toEqual({
      subtractive: [],
      fm: [],
      wavetable: ['wavetables'],
      additive: [],
      sampler: ['sample'],
      granular: ['sample'],
      physical: [],
      vowel: [],
      drum: [],
      organ: [],
      fm4: [],
    })
  })
})

describe('getEngine', () => {
  it('finds an engine by id', () => {
    expect(getEngine('granular').label).toBe('Granular')
  })

  it('throws on an id outside the catalog', () => {
    expect(() => getEngine('chiptune' as EngineId)).toThrow(/unknown engine: chiptune/)
  })
})

describe('defaultParams / presetParams', () => {
  it('maps every param to its default', () => {
    expect(defaultParams(fixture())).toEqual({
      cutoff: 2000,
      attack: 0.01,
      decay: 0.3,
      sustain: 0.7,
      release: 0.5,
      level: 0,
    })
  })

  it('lays a preset over the defaults so unset params fall back', () => {
    const engine = fixture()
    expect(presetParams(engine, { name: 'Bright', params: { cutoff: 9000, release: 1 } })).toEqual({
      cutoff: 9000,
      attack: 0.01,
      decay: 0.3,
      sustain: 0.7,
      release: 1,
      level: 0,
    })
  })
})

describe('synthDefFor / synthDefNames', () => {
  /** The fixture turned into a three-model engine whose model defaults to the middle def. */
  function modelled(): EngineDef {
    const base = fixture()
    return {
      ...base,
      synthDef: { byParam: 'model', defs: ['usyn-test-a', 'usyn-test-b', 'usyn-test-c'] },
      params: [{ ...physicalModel, default: 1 }, ...base.params],
    }
  }

  it('returns the single SynthDef of a plain engine', () => {
    expect(synthDefFor(fixture(), { cutoff: 300 })).toBe('usyn-test')
    expect(synthDefNames(fixture())).toEqual(['usyn-test'])
  })

  it('picks the SynthDef matching the selector param', () => {
    expect(synthDefFor(modelled(), { model: 0 })).toBe('usyn-test-a')
    expect(synthDefFor(modelled(), { model: 2 })).toBe('usyn-test-c')
  })

  it('falls back to the selector default when the param is unset', () => {
    expect(synthDefFor(modelled(), {})).toBe('usyn-test-b')
  })

  it('rounds and clamps a stray selector value onto a real SynthDef', () => {
    expect(synthDefFor(modelled(), { model: 1.6 })).toBe('usyn-test-c')
    expect(synthDefFor(modelled(), { model: 7 })).toBe('usyn-test-c')
    expect(synthDefFor(modelled(), { model: -3 })).toBe('usyn-test-a')
  })

  it('treats a NaN selector value as unset: the selector default, never undefined', () => {
    expect(synthDefFor(modelled(), { model: Number.NaN })).toBe('usyn-test-b')
  })

  it('treats ±Infinity like NaN — the selector default, not clamped to an end def', () => {
    expect(synthDefFor(modelled(), { model: Number.POSITIVE_INFINITY })).toBe('usyn-test-b')
    expect(synthDefFor(modelled(), { model: Number.NEGATIVE_INFINITY })).toBe('usyn-test-b')
  })

  it('lists every SynthDef a modelled engine installs', () => {
    expect(synthDefNames(modelled())).toEqual(['usyn-test-a', 'usyn-test-b', 'usyn-test-c'])
  })

  it.each(['subtractive', 'wavetable'] as const)(
    '%s: one SynthDef per unison count (#140); two voices keep the plain name',
    (id) => {
      const engine = getEngine(id)
      const base = `usyn-${id}`
      expect(synthDefFor(engine, {})).toBe(base)
      expect(synthDefFor(engine, { unison: 2 })).toBe(base)
      expect(synthDefFor(engine, { unison: 1 })).toBe(`${base}-u1`)
      expect(synthDefFor(engine, { unison: 5 })).toBe(`${base}-u5`)
      expect(synthDefFor(engine, { unison: 7 })).toBe(`${base}-u7`)
      // Below the range a stray value still plays one voice.
      expect(synthDefFor(engine, { unison: 0 })).toBe(`${base}-u1`)
      expect(synthDefNames(engine)).toEqual([
        `${base}-u1`,
        base,
        `${base}-u3`,
        `${base}-u4`,
        `${base}-u5`,
        `${base}-u6`,
        `${base}-u7`,
      ])
      const unison = engine.params.find((p) => p.id === 'unison')
      expect(unison).toMatchObject({ kind: 'int', min: 1, max: 7, default: 2, scope: 'noteOn' })
      expect(engine.params.find((p) => p.id === 'spread')).toMatchObject({
        min: 0,
        max: 1,
        default: 0,
      })
    },
  )

  it('maps the physical models onto the string, bar and tube SynthDefs', () => {
    const physical = getEngine('physical')
    expect(synthDefNames(physical)).toEqual(['usyn-phys-string', 'usyn-phys-bar', 'usyn-phys-tube'])
    expect(synthDefFor(physical, { model: 2 })).toBe('usyn-phys-tube')
  })
})

describe('clampParam', () => {
  const paramOf = (engine: EngineId, id: string): ParamDef => {
    const param = getEngine(engine).params.find((candidate) => candidate.id === id)
    if (!param) throw new Error(`no ${engine}.${id}`)
    return param
  }

  it('keeps a continuous value inside its range, unrounded', () => {
    const cutoff = paramOf('subtractive', 'cutoff')
    expect(clampParam(cutoff, 99_999)).toBe(18_000)
    expect(clampParam(cutoff, 1)).toBe(30)
    expect(clampParam(cutoff, 440.25)).toBe(440.25)
    expect(clampParam(paramOf('subtractive', 'envAmt'), -5)).toBe(-1)
  })

  it('rounds int, toggle and choice params onto whole steps', () => {
    expect(clampParam(paramOf('additive', 'partials'), 7.6)).toBe(8)
    expect(clampParam(paramOf('additive', 'partials'), 99)).toBe(32)
    expect(clampParam(paramOf('sampler', 'loop'), 0.4)).toBe(0)
    expect(clampParam(paramOf('physical', 'model'), 1.6)).toBe(2)
    expect(clampParam(paramOf('physical', 'model'), -1)).toBe(0)
  })
})

describe('factory performance blocks (50.4)', () => {
  const block = (engine: EngineId, name: string) => {
    const preset = getEngine(engine).presets.find((candidate) => candidate.name === name)
    if (!preset) throw new Error(`no factory preset ${engine}/${name}`)
    return presetPerformance(preset)
  }
  const arp = DEFAULT_PERFORMANCE.arp

  it('Acid Bass: arp up, 1/16, one octave, gate 50 %', () => {
    expect(block('subtractive', 'Acid Bass')).toEqual({
      ...DEFAULT_PERFORMANCE,
      arp: { ...arp, on: true, mode: 'up', division: '1/16', octaves: 1, gate: 0.5 },
    })
  })

  it('Digital Pluck: arp up-down, 1/16, two octaves', () => {
    expect(block('wavetable', 'Digital Pluck')).toEqual({
      ...DEFAULT_PERFORMANCE,
      arp: { ...arp, on: true, mode: 'upDown', division: '1/16', octaves: 2 },
    })
  })

  it('Shimmer Choir: a triad, spread one octave (50.4 says 0.5; spread is whole octaves since #52)', () => {
    expect(block('additive', 'Shimmer Choir')).toEqual({
      ...DEFAULT_PERFORMANCE,
      chord: { ...DEFAULT_PERFORMANCE.chord, shape: 'triad', spread: 1 },
    })
  })

  it('Stutter: arp random, 1/32, one octave', () => {
    expect(block('granular', 'Stutter')).toEqual({
      ...DEFAULT_PERFORMANCE,
      arp: { ...arp, on: true, mode: 'random', division: '1/32', octaves: 1 },
    })
  })

  it('the other factory presets play the defaults, and every block passes the full schema', () => {
    const special = new Set(['Acid Bass', 'Digital Pluck', 'Shimmer Choir', 'Stutter'])
    let others = 0
    for (const engine of ENGINES) {
      for (const preset of engine.presets) {
        const performance = presetPerformance(preset)
        expect(performanceSchema.safeParse(performance).success).toBe(true)
        if (special.has(preset.name)) continue
        others += 1
        expect(performance, `${engine.id}/${preset.name}`).toEqual(DEFAULT_PERFORMANCE)
      }
    }
    expect(others).toBe(ENGINES.length * 3 - special.size)
  })
})

describe('the Drum’s per-note SynthDef (#194)', () => {
  const drum = getEngine('drum')
  const kit = { map: 0, piece: 4 }

  it('in Kit the key picks the piece, the same in every octave, whatever Piece says', () => {
    const names = (notes: number[]) => notes.map((note) => synthDefFor(drum, kit, note))
    // C C♯ D D♯ E F F♯ G G♯ A A♯ B
    expect(names([60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71])).toEqual([
      'usyn-drum-kick',
      'usyn-drum-snare',
      'usyn-drum-snare',
      'usyn-drum-clap',
      'usyn-drum-snare',
      'usyn-drum-tom',
      'usyn-drum-hat',
      'usyn-drum-tom',
      'usyn-drum-hat',
      'usyn-drum-tom',
      'usyn-drum-open',
      'usyn-drum-tom',
    ])
    expect(names([36, 48, 0, 120])).toEqual(Array(4).fill('usyn-drum-kick'))
    expect(synthDefFor(drum, kit, 127)).toBe('usyn-drum-tom')
  })

  it('in Pitched every key plays the chosen piece', () => {
    for (const note of [36, 61, 66, 70]) {
      expect(synthDefFor(drum, { map: 1, piece: 0 }, note)).toBe('usyn-drum-kick')
      expect(synthDefFor(drum, { map: 1, piece: 3 }, note)).toBe('usyn-drum-open')
    }
  })

  it('with no note (is the engine playable?) it answers by Piece, and every piece is a def to install', () => {
    expect(synthDefFor(drum, kit)).toBe('usyn-drum-tom')
    expect(synthDefNames(drum)).toHaveLength(6)
  })

  it('an engine without a note map ignores the note', () => {
    expect(synthDefFor(getEngine('physical'), { model: 1 }, 60)).toBe('usyn-phys-bar')
    expect(synthDefFor(getEngine('fm'), {}, 60)).toBe('usyn-fm')
  })
})
