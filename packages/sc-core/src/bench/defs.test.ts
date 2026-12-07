import { describe, expect, it } from 'vitest'
import { MAX_SYNTHDEF_BYTES } from '../engines/synthdefs.js'
import {
  BENCH_BASE_DEF,
  BENCH_OUT_DEF,
  BENCH_REC_DEF,
  benchDefName,
  benchSynthDefs,
} from './defs.js'
import { BENCH_MODULES, MODULATOR_TYPES, PROCESSOR_TYPES } from './modules.js'

const DEF_NAME = /^usyn-[a-z]+(-[a-z][a-z0-9]*)*$/
const controlsOf = (code: string) =>
  (/\{ \|([^|]*)\|/.exec(code)?.[1] ?? '').split(',').map((c) => c.trim().split(' = ')[0])

describe('the Bench SynthDefs', () => {
  const defs = benchSynthDefs()
  const byName = new Map(defs.map((def) => [def.name, def.code]))

  it('one def per module, the base and the output, each named for the install', () => {
    expect(defs.map((d) => d.name)).toEqual([
      ...PROCESSOR_TYPES.map(benchDefName),
      ...MODULATOR_TYPES.map(benchDefName),
      BENCH_BASE_DEF,
      BENCH_REC_DEF,
      BENCH_OUT_DEF,
    ])
    for (const def of defs) {
      expect(def.name).toMatch(DEF_NAME)
      expect(def.code.startsWith(`SynthDef("${def.name}", {`)).toBe(true)
      expect(def.code.length).toBeLessThan(MAX_SYNTHDEF_BYTES)
    }
  })

  it('a processor declares bus, bypass, morph and every catalog param, each once, and replaces its bus', () => {
    for (const type of PROCESSOR_TYPES) {
      const code = byName.get(benchDefName(type)) as string
      const controls = controlsOf(code)
      expect(new Set(controls).size, type).toBe(controls.length)
      expect(controls.slice(0, 3)).toEqual(['bus', 'bypass', 'morph'])
      for (const param of BENCH_MODULES[type].params) {
        expect(controls, `${type}.${param.id}`).toContain(param.id)
        expect(code).toContain(
          `${param.id} = ${param.id}.clip(${param.min}, ${param.max}).lag(glide);`,
        )
      }
      expect(controls.includes('buf')).toBe(BENCH_MODULES[type].buffer !== undefined)
      expect(code).toContain('ReplaceOut.ar(bus,')
      expect(code).not.toMatch(/\bOut\.ar\(/)
    }
  })

  it('a modulator adds onto its bus at control rate, scaled by depth and span', () => {
    for (const type of MODULATOR_TYPES) {
      const code = byName.get(benchDefName(type)) as string
      const controls = controlsOf(code)
      expect(controls.slice(0, 3)).toEqual(['bus', 'depth', 'span'])
      for (const param of BENCH_MODULES[type].params) expect(controls).toContain(param.id)
      expect(code).toMatch(/Out\.kr\(bus, motion \* depth\.lag\(0\.02\) \* span/)
      expect(code).not.toMatch(/\.ar\(/)
    }
    expect(byName.get(benchDefName('agitate'))).toContain('span * 0.5')
    expect(byName.get(benchDefName('lever'))).not.toContain('span * 0.5')
  })

  it('the base writes its value first; the output adds the bus to the mix, mono on one channel', () => {
    expect(byName.get(BENCH_BASE_DEF)).toContain('ReplaceOut.kr(bus, value)')
    expect(byName.get(BENCH_OUT_DEF)).toContain('Out.ar(0, sig)')
    const mono = benchSynthDefs(1).find((d) => d.name === BENCH_OUT_DEF)
    expect(mono?.code).toContain('Out.ar(0, Mix(sig))')
  })
})
