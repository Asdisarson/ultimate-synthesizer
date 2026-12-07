import { describe, expect, it } from 'vitest'
import { MASTER_LATENCY_S } from '../engines/mix/limiter.js'
import { MAX_SYNTHDEF_BYTES } from '../engines/synthdefs.js'
import { CLICK_DEF, metronomeSynthDefs } from './metronome-def.js'

/** The def-name rule of `catalog.test.ts`: no digit in the first word, none leading a later one. */
const DEF_NAME = /^usyn-[a-z]+(-[a-z][a-z0-9]*)*$/

describe('the click SynthDef (#133)', () => {
  it("is delayed by the master limiter's latency, from the shared constant, and outlives the delay", () => {
    const code = metronomeSynthDefs()[0]?.code ?? ''
    expect(MASTER_LATENCY_S).toBeCloseTo(0.02)
    expect(code).toContain(`DelayN.ar(sig, ${MASTER_LATENCY_S}, ${MASTER_LATENCY_S})`)
    expect(code).toContain(`Line.kr(0, 1, ${MASTER_LATENCY_S + 0.05}, doneAction: 2)`)
  })

  const [def, ...rest] = metronomeSynthDefs()
  const code = def?.code ?? ''

  it('is one def, named usyn-click, that compiles well under the size cap', () => {
    expect(rest).toEqual([])
    expect(def?.name).toBe(CLICK_DEF)
    expect(CLICK_DEF).toMatch(DEF_NAME)
    expect(code.startsWith(`SynthDef("${CLICK_DEF}", {`)).toBe(true)
    expect(code.length).toBeLessThan(MAX_SYNTHDEF_BYTES / 10)
  })

  it('writes with OffsetOut.ar (a bundle’s timetag is sample-exact) and frees itself', () => {
    expect(code).toContain('OffsetOut.ar(out,')
    expect(code).not.toMatch(/[^t]Out\.ar\(/)
    expect(code).not.toContain('ReplaceOut')
    expect(code).toContain('doneAction: 2')
  })

  it('takes its pitch and level from Node, the level clipped so a click never clips the hardware', () => {
    expect(code).toContain('|out = 0, freq = 1000, amp = 0.25|')
    expect(code).toContain('amp.clip(0, 0.5)')
  })

  it('uses core UGens only', () => {
    const ugens = [...code.matchAll(/\b([A-Z][A-Za-z0-9]*)\.(?:ar|kr)\(/g)].map((m) => m[1])
    expect(new Set(ugens)).toEqual(new Set(['EnvGen', 'SinOsc', 'DelayN', 'Line', 'OffsetOut']))
  })

  it('is stereo on two outputs and mono on one', () => {
    expect(code).toContain('OffsetOut.ar(out, [sig, sig])')
    const mono = metronomeSynthDefs(1)[0]?.code ?? ''
    expect(mono).toContain('OffsetOut.ar(out, sig)')
  })
})
