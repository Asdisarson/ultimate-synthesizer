import { describe, expect, it } from 'vitest'
import {
  FM4_ALGORITHMS,
  FM4_BODIES,
  FM4_DEFS,
  FM4_HOLD_SECONDS,
  FM4_INDEX,
  fm4Body,
  fm4Cycle,
} from './fm4.js'

describe('the four-operator FM algorithms (#196)', () => {
  it('there are eight, the classic set, in the order a preset stores: the list only grows at the end', () => {
    expect(FM4_DEFS).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `usyn-fourop-a${n}`))
    expect(FM4_ALGORITHMS.map((a) => a.carriers)).toEqual([
      [1],
      [1],
      [1],
      [1],
      [1, 3],
      [1, 2, 3],
      [1, 2, 3],
      [1, 2, 3, 4],
    ])
    expect(FM4_ALGORITHMS.map((a) => a.mods)).toEqual([
      [[2], [3], [4], []],
      [[2], [3, 4], [], []],
      [[2, 4], [3], [], []],
      [[2, 3], [], [4], []],
      [[2], [], [4], []],
      [[4], [4], [4], []],
      [[], [], [4], []],
      [[], [], [], []],
    ])
  })

  it('a higher operator only ever feeds a lower one, nothing feeds operator 4, and every operator is used', () => {
    for (const [i, algorithm] of FM4_ALGORITHMS.entries()) {
      algorithm.mods.forEach((mods, at) => {
        for (const mod of mods) expect(mod, `algorithm ${i + 1}`).toBeGreaterThan(at + 1)
      })
      expect(algorithm.mods[3], `algorithm ${i + 1}`).toEqual([])
      const used = new Set([...algorithm.carriers, ...algorithm.mods.flat()])
      expect([...used].sort(), `algorithm ${i + 1}`).toEqual([1, 2, 3, 4])
      // No operator is both heard and a modulator: its level means one thing.
      for (const carrier of algorithm.carriers) {
        expect(algorithm.mods.flat(), `algorithm ${i + 1}`).not.toContain(carrier)
      }
    }
  })

  it.each(FM4_DEFS.map((name, i) => [name, i] as const))(
    '%s: feedback on operator 4 only, held under 0.95 rad; a LeakDC on every carrier; phases wrapped',
    (name, i) => {
      const body = FM4_BODIES[name] as string
      const algorithm = FM4_ALGORITHMS[i] as (typeof FM4_ALGORITHMS)[number]
      expect(body).toBe(fm4Body(algorithm))
      expect(body.match(/SinOscFB/g)).toHaveLength(1)
      expect(body).toContain(
        'SinOscFB.ar(pitch * ratio4, (feedback + (mod * 0.5)).clip(0, 1) * 0.95)',
      )
      expect(body.match(/LeakDC\.ar\(op\d, 0\.999\)/g)).toHaveLength(algorithm.carriers.length)
      for (const carrier of algorithm.carriers)
        expect(body).toContain(`LeakDC.ar(op${carrier}, 0.999)`)
      // Every modulated operator reads its modulators' sum, wrapped.
      algorithm.mods.forEach((mods, at) => {
        if (mods.length === 0) return
        const sum = mods.map((m) => `op${m}`).join(' + ')
        expect(body).toContain(`SinOsc.ar(pitch * ratio${at + 1}, (${sum}).wrap(-pi, pi))`)
      })
      expect(body).toContain('OffsetOut.ar(out,')
      expect(body).not.toContain('\\')
    },
  )

  it('a modulator’s level is its index, a carrier’s its loudness', () => {
    const chain = fm4Body(FM4_ALGORITHMS[0] as (typeof FM4_ALGORITHMS)[number])
    expect(chain).toContain(`* env2 * (level2 * ${FM4_INDEX});`)
    expect(chain).toContain('* env1 * level1;')
  })

  it('the reference cycle tells the eight routings apart at one set of knobs', () => {
    const ratios = [1, 2, 3, 5]
    const levels = [1, 0.15, 0.2, 0.12]
    const cycles = FM4_ALGORITHMS.map((algorithm) => fm4Cycle(algorithm, ratios, levels, 256))
    for (let a = 0; a < cycles.length; a++) {
      for (let b = a + 1; b < cycles.length; b++) {
        let diff = 0
        let power = 0
        const [x, y] = [cycles[a] as Float64Array, cycles[b] as Float64Array]
        for (let n = 0; n < 256; n++) {
          diff += ((x[n] as number) - (y[n] as number)) ** 2
          power += (x[n] as number) ** 2
        }
        expect(diff / power, `algorithms ${a + 1} and ${b + 1}`).toBeGreaterThan(0.01)
      }
    }
  })

  it('an operator’s Decay at the top of its knob holds the level; under it, it falls to silence', () => {
    const body = fm4Body(FM4_ALGORITHMS[0] as (typeof FM4_ALGORITHMS)[number])
    for (const op of [1, 2, 3, 4]) {
      expect(body).toContain(
        `var env${op} = EnvGen.kr(Env.new([0, 1, decay${op} >= 30], [attack${op}, decay${op}], -4));`,
      )
    }
    expect(FM4_HOLD_SECONDS).toBe(30)
  })
})
