import { BENCH_MODULES, type BenchPatch, EMPTY_PATCH, type ModuleType } from '@usyn/sc-core/bench'
import { describe, expect, it } from 'vitest'
import {
  benchParamDef,
  connectionsOn,
  connectionTarget,
  levelText,
  mayConnect,
  moduleTitle,
} from './bench-view.js'

const processor = (id: string, type: BenchPatch['processors'][number]['type']) => ({
  id,
  type,
  params: {},
  bypass: false,
  snapshots: [],
  locks: [],
})
const PATCH: BenchPatch = {
  ...EMPTY_PATCH,
  processors: [processor('p1', 'gen'), processor('p2', 'comb'), processor('p3', 'comb')],
  modulators: [
    { id: 'm1', type: 'agitate', params: {} },
    { id: 'm2', type: 'lever', params: {} },
  ],
  connections: [
    { id: 'c1', from: 'm1', to: { module: 'p3', param: 'decay' }, depth: 1 },
    { id: 'c2', from: 'm2', to: { module: 'm1', param: 'amount' }, depth: 1 },
  ],
}

describe('the Bench view’s words', () => {
  it('every catalog param makes a knob the panel can draw', () => {
    for (const type of Object.keys(BENCH_MODULES) as ModuleType[]) {
      for (const spec of BENCH_MODULES[type].params) {
        const def = benchParamDef(type, spec)
        expect(def.min, `${type}.${spec.id}`).toBeLessThan(def.max)
        expect(def.default).toBeGreaterThanOrEqual(def.min)
        expect(def.default).toBeLessThanOrEqual(def.max)
        // A param the catalog gives an exp curve keeps it: that needs a range above zero.
        if (spec.curve === 'exp') {
          expect(spec.min, `${type}.${spec.id}`).toBeGreaterThan(0)
          expect(def.curve, `${type}.${spec.id}`).toBe('exp')
        }
      }
    }
    expect(benchParamDef('gen', BENCH_MODULES.gen.params[0] as never).unit).toBe('Hz')
    expect(benchParamDef('gen', BENCH_MODULES.gen.params[2] as never).kind).toBe('int')
  })

  it('names the second of a kind, and says where a connection goes', () => {
    expect(moduleTitle(PATCH, 'p1')).toBe('Generator')
    expect(moduleTitle(PATCH, 'p2')).toBe('Comb 1')
    expect(moduleTitle(PATCH, 'p3')).toBe('Comb 2')
    expect(connectionTarget(PATCH, PATCH.connections[0] as never)).toBe('Comb 2 · Decay')
    expect(connectionTarget(PATCH, PATCH.connections[1] as never)).toBe('Agitate · Amount')
    expect(connectionsOn(PATCH, 'p3', 'decay').map((c) => c.id)).toEqual(['c1'])
    expect(connectionsOn(PATCH, 'p3', 'mix')).toEqual([])
  })

  it('a modulator may go to any processor, never to itself and never round a loop', () => {
    expect(mayConnect(PATCH, 'm1', 'p1')).toBe(true)
    expect(mayConnect(PATCH, 'm1', 'm1')).toBe(false)
    // The lever already moves the agitate: the agitate may not move the lever.
    expect(mayConnect(PATCH, 'm1', 'm2')).toBe(false)
    expect(mayConnect(PATCH, 'm2', 'm1')).toBe(true)
  })

  it('reads a level in dB', () => {
    expect(levelText(1)).toBe('0.0 dB')
    expect(levelText(0.5)).toBe('−6.0 dB')
    expect(levelText(0)).toBe('−∞')
  })
})
