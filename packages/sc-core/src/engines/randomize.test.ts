import { describe, expect, it } from 'vitest'
import { ENGINES, getEngine, LAG_PARAM, presetParams } from './catalog.js'
import { toNorm } from './param-math.js'
import {
  createRng,
  DEFAULT_ROLL_LOCKS,
  DEFAULT_ROLL_SPREAD,
  normalizeRollLocks,
  PARAM_GROUP_IDS,
  rollLocksFor,
  rollParams,
} from './randomize.js'

const defaults = (id: Parameters<typeof getEngine>[0]) =>
  Object.fromEntries(getEngine(id).params.map((p) => [p.id, p.default]))

describe('createRng', () => {
  it('gives the same numbers for the same seed, in [0, 1), and others for another seed', () => {
    const a = createRng(7)
    const b = createRng(7)
    const first = Array.from({ length: 50 }, () => a())
    expect(Array.from({ length: 50 }, () => b())).toEqual(first)
    expect(first.every((n) => n >= 0 && n < 1)).toBe(true)
    expect(new Set(first).size).toBe(50)
    expect(createRng(8)()).not.toBe(first[0])
  })
})

describe('roll locks', () => {
  it('an engine with no locks of its own has the defaults; an empty list is its own', () => {
    expect(rollLocksFor({}, 'fm')).toEqual(DEFAULT_ROLL_LOCKS)
    expect(rollLocksFor({ fm: [] }, 'fm')).toEqual([])
    expect(rollLocksFor({ fm: ['tone'] }, 'granular')).toEqual(DEFAULT_ROLL_LOCKS)
  })

  it('reads a file tolerantly: unknown engines and groups go, groups come out once, in panel order', () => {
    expect(
      normalizeRollLocks({
        fm: ['amp', 'tone', 'tone', 'fx', 3],
        kazoo: ['tone'],
        sampler: 'all',
        physical: [],
      }),
    ).toEqual({ fm: ['tone', 'amp'], physical: [] })
    for (const junk of [null, undefined, 'x', 7, []]) expect(normalizeRollLocks(junk)).toEqual({})
  })
})

describe('rollParams (#142)', () => {
  it('is the same roll for the same seed and params, and another for another seed', () => {
    for (const engine of ENGINES) {
      const params = defaults(engine.id)
      const one = rollParams(engine, params, { mode: 'randomize', seed: 42 })
      expect(rollParams(engine, params, { mode: 'randomize', seed: 42 }), engine.id).toEqual(one)
      expect(rollParams(engine, params, { mode: 'randomize', seed: 43 }), engine.id).not.toEqual(
        one,
      )
      expect(Object.keys(one).length, engine.id).toBeGreaterThan(0)
    }
  })

  it('locks the envelope and the amp by default, and any group asked for', () => {
    expect(DEFAULT_ROLL_LOCKS).toEqual(['env', 'amp'])
    for (const engine of ENGINES) {
      const params = defaults(engine.id)
      const groupOf = (id: string) => engine.params.find((p) => p.id === id)?.group
      const byDefault = rollParams(engine, params, { mode: 'randomize', seed: 1 })
      expect(Object.keys(byDefault).map(groupOf)).not.toContain('env')
      expect(Object.keys(byDefault).map(groupOf)).not.toContain('amp')
      const all = rollParams(engine, params, {
        mode: 'randomize',
        seed: 1,
        locked: PARAM_GROUP_IDS,
      })
      expect(all, engine.id).toEqual({})
      const open = rollParams(engine, params, { mode: 'randomize', seed: 1, locked: [] })
      expect(Object.keys(open).map(groupOf), engine.id).toContain('env')
    }
  })

  it('a lock never changes what the other knobs roll to for a seed', () => {
    const engine = getEngine('subtractive')
    const params = defaults('subtractive')
    const open = rollParams(engine, params, { mode: 'randomize', seed: 9, locked: [] })
    const toneLocked = rollParams(engine, params, { mode: 'randomize', seed: 9, locked: ['tone'] })
    for (const [id, value] of Object.entries(toneLocked)) expect(open[id], id).toBe(value)
    expect(Object.keys(toneLocked)).not.toContain('cutoff')
  })

  it('lands every value in its range, on its grid, and inside the safe ranges', () => {
    for (const engine of ENGINES) {
      for (let seed = 0; seed < 200; seed++) {
        const rolled = rollParams(engine, defaults(engine.id), {
          mode: 'randomize',
          seed,
          locked: [],
        })
        for (const [id, value] of Object.entries(rolled)) {
          const param = engine.params.find((p) => p.id === id)
          if (!param) throw new Error(`${engine.id} rolled an unknown param ${id}`)
          expect(value, `${engine.id}.${id}`).toBeGreaterThanOrEqual(param.min)
          expect(value, `${engine.id}.${id}`).toBeLessThanOrEqual(param.max)
          if (param.kind !== 'continuous') expect(Number.isInteger(value), id).toBe(true)
          if (id === 'res' || id === 'feedback') expect(value, id).toBeLessThanOrEqual(0.7)
          if (id === 'noise') expect(value, id).toBeLessThanOrEqual(0.5)
          if (id === 'cutoff') expect(value, id).toBeGreaterThanOrEqual(150)
          if (id === 'level') {
            expect(value).toBeGreaterThanOrEqual(-18)
            expect(value).toBeLessThanOrEqual(0)
          }
        }
        expect(Object.keys(rolled), engine.id).not.toContain('root')
        expect(Object.keys(rolled), engine.id).not.toContain('tune')
      }
    }
  })

  it('mutate moves each knob at most the spread of its travel, and never a selector or a switch', () => {
    for (const engine of ENGINES) {
      const params = defaults(engine.id)
      for (let seed = 0; seed < 100; seed++) {
        const rolled = rollParams(engine, params, { mode: 'mutate', seed, spread: 0.1, locked: [] })
        for (const [id, value] of Object.entries(rolled)) {
          const param = engine.params.find((p) => p.id === id)
          if (!param) throw new Error(`unknown ${id}`)
          expect(param.kind === 'choice' || param.kind === 'toggle', `${engine.id}.${id}`).toBe(
            false,
          )
          expect(param.scope, `${engine.id}.${id}`).toBe('live')
          const moved = Math.abs(toNorm(param, value) - toNorm(param, params[id] as number))
          // The value snaps to the knob's grid: half an int step, or a step low on an exp dial.
          const slack =
            param.kind === 'int'
              ? 0.5 / (param.max - param.min)
              : param.curve === 'exp'
                ? 0.03
                : 0.01
          expect(moved, `${engine.id}.${id}`).toBeLessThanOrEqual(0.1 + slack)
        }
      }
    }
    expect(DEFAULT_ROLL_SPREAD).toBe(0.15)
  })

  it('mutate with no spread moves nothing; randomize throws the selectors too', () => {
    const physical = getEngine('physical')
    expect(
      rollParams(physical, defaults('physical'), { mode: 'mutate', seed: 3, spread: 0 }),
    ).toEqual({})
    const models = new Set<number>()
    const counts = new Set<number>()
    for (let seed = 0; seed < 60; seed++) {
      const p = rollParams(physical, defaults('physical'), { mode: 'randomize', seed })
      models.add(p.model ?? 0)
      const s = rollParams(getEngine('subtractive'), defaults('subtractive'), {
        mode: 'randomize',
        seed,
      })
      counts.add(s.unison ?? 2)
    }
    expect(models).toEqual(new Set([0, 1, 2]))
    expect(counts.size).toBeGreaterThan(4)
  })

  it('mutate leaves a knob already outside its safe range free to stay there or come in', () => {
    const engine = getEngine('subtractive')
    const params = { ...defaults('subtractive'), res: 0.95 }
    for (let seed = 0; seed < 100; seed++) {
      const res = rollParams(engine, params, { mode: 'mutate', seed, spread: 0.3 }).res ?? 0.95
      expect(res).toBeLessThanOrEqual(0.95)
    }
  })

  it('keeps the sampler’s start before its end', () => {
    const sampler = getEngine('sampler')
    for (let seed = 0; seed < 200; seed++) {
      const params = defaults('sampler')
      const next = { ...params, ...rollParams(sampler, params, { mode: 'randomize', seed }) }
      expect(next.start as number, String(seed)).toBeLessThanOrEqual(next.end as number)
    }
  })

  it('leaves a crossed start and end alone when their group is locked', () => {
    const sampler = getEngine('sampler')
    const params = { ...defaults('sampler'), start: 0.8, end: 0.3 }
    for (let seed = 0; seed < 50; seed++) {
      const rolled = rollParams(sampler, params, { mode: 'randomize', seed, locked: ['source'] })
      expect(rolled).not.toHaveProperty('start')
      expect(rolled).not.toHaveProperty('end')
    }
  })

  it('rolls from a factory preset as from any params', () => {
    const fm = getEngine('fm')
    const bell = presetParams(fm, fm.presets[1] as (typeof fm.presets)[number])
    expect(Object.keys(rollParams(fm, bell, { mode: 'mutate', seed: 5 })).length).toBeGreaterThan(0)
  })
})

describe('rolls on the engine pack’s engines (#199)', () => {
  it('Randomize never throws the Drum’s Map, but may throw its Piece, as it does any other pick', () => {
    const drum = getEngine('drum')
    const defaults = Object.fromEntries(drum.params.map((p) => [p.id, p.default]))
    const pieces = new Set<number>()
    for (let seed = 0; seed < 200; seed++) {
      const rolled = rollParams(drum, defaults, { mode: 'randomize', seed, locked: [] })
      expect(rolled.map, `seed ${seed}`).toBeUndefined()
      pieces.add(rolled.piece ?? 0)
    }
    expect(pieces.size).toBeGreaterThan(3)
  })

  it('no roll throws an engine’s Lag: a long one would make every knob after it feel broken', () => {
    for (const engine of ENGINES) {
      const defaults = Object.fromEntries(engine.params.map((p) => [p.id, p.default]))
      for (const mode of ['randomize', 'mutate'] as const) {
        for (let seed = 0; seed < 50; seed++) {
          const rolled = rollParams(engine, defaults, { mode, seed, locked: [] })
          expect(rolled[LAG_PARAM], `${engine.id} ${mode} ${seed}`).toBeUndefined()
        }
      }
    }
  })

  it('Randomize throws FM 4’s algorithm, and never leaves its first carrier under half', () => {
    const fm4 = getEngine('fm4')
    const defaults = Object.fromEntries(fm4.params.map((p) => [p.id, p.default]))
    const algorithms = new Set<number>()
    for (let seed = 0; seed < 200; seed++) {
      const rolled = rollParams(fm4, defaults, { mode: 'randomize', seed, locked: [] })
      expect(rolled.level1 ?? 1, `seed ${seed}`).toBeGreaterThanOrEqual(0.5)
      algorithms.add(rolled.algorithm ?? 0)
    }
    expect(algorithms.size).toBe(8)
  })

  it('Mutate leaves every pick and switch of the new engines alone', () => {
    for (const id of ['drum', 'fm4', 'subtractive', 'granular'] as const) {
      const engine = getEngine(id)
      const defaults = Object.fromEntries(engine.params.map((p) => [p.id, p.default]))
      for (let seed = 0; seed < 50; seed++) {
        const rolled = rollParams(engine, defaults, {
          mode: 'mutate',
          seed,
          spread: 0.35,
          locked: [],
        })
        for (const key of ['map', 'piece', 'algorithm', 'sync', 'lock']) {
          expect(rolled[key], `${id} ${key} seed ${seed}`).toBeUndefined()
        }
      }
    }
  })
})
