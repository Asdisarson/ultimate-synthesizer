import { ENGINES, getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { paramHelp } from './param-help.js'

describe('paramHelp (#223)', () => {
  it('has a line for every param of every engine, a sentence without a full stop', () => {
    for (const engine of ENGINES) {
      for (const param of engine.params) {
        const help = paramHelp(engine.id, param)
        expect(help, `${engine.id}.${param.id}`).not.toBe('')
        expect(help.endsWith('.'), `${engine.id}.${param.id}`).toBe(false)
        expect(help.length, `${engine.id}.${param.id}`).toBeLessThan(120)
      }
    }
  })

  it("an engine's own words win where the same id means something else", () => {
    const size = (id: 'granular' | 'vowel') =>
      paramHelp(id, getEngine(id).params.find((p) => p.id === 'size') as ParamDef)
    expect(size('granular')).toMatch(/grain/)
    expect(size('vowel')).toMatch(/vocal tract/)
  })

  it("names the Drum's piece, the Organ's drawbar and FM 4's operator", () => {
    const of = (engine: 'drum' | 'organ' | 'fm4', id: string) =>
      paramHelp(engine, getEngine(engine).params.find((p) => p.id === id) as ParamDef)
    expect(of('drum', 'hatDecay')).toBe('How long the closed hat rings')
    expect(of('organ', 'draw3')).toContain("8'")
    expect(of('fm4', 'ratio3')).toContain('Operator 3')
  })
})
