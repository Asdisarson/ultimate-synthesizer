import { getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { formatParamValue, isBipolar, noteName, toNorm, zeroNorm } from './param-display.js'

function paramOf(engineId: Parameters<typeof getEngine>[0], id: string): ParamDef {
  const param = getEngine(engineId).params.find((p) => p.id === id)
  if (!param) throw new Error(`no param ${engineId}.${id}`)
  return param
}

describe('toNorm', () => {
  it('maps a linear param onto 0..1', () => {
    const sub = paramOf('subtractive', 'sub')
    expect(toNorm(sub, 0)).toBe(0)
    expect(toNorm(sub, 0.25)).toBeCloseTo(0.25)
    expect(toNorm(sub, 1)).toBe(1)
  })

  it('maps an exp param geometrically', () => {
    const cutoff = paramOf('subtractive', 'cutoff') // 30..18000
    expect(toNorm(cutoff, 30)).toBe(0)
    expect(toNorm(cutoff, 18_000)).toBeCloseTo(1)
    // The geometric midpoint sits at the knob's centre.
    expect(toNorm(cutoff, Math.sqrt(30 * 18_000))).toBeCloseTo(0.5)
  })

  it('clamps out-of-range and non-finite values', () => {
    const cutoff = paramOf('subtractive', 'cutoff')
    expect(toNorm(cutoff, 5)).toBe(0)
    expect(toNorm(cutoff, 40_000)).toBe(1)
    expect(toNorm(cutoff, Number.NaN)).toBe(0)
  })
})

describe('bipolar params', () => {
  it('are the ones whose range straddles zero, except dB trims', () => {
    expect(isBipolar(paramOf('subtractive', 'envAmt'))).toBe(true)
    expect(isBipolar(paramOf('sampler', 'tune'))).toBe(true)
    expect(isBipolar(paramOf('granular', 'scan'))).toBe(true)
    expect(isBipolar(paramOf('subtractive', 'level'))).toBe(false)
    expect(isBipolar(paramOf('subtractive', 'cutoff'))).toBe(false)
  })

  it('draw their arc from zero', () => {
    expect(zeroNorm(paramOf('sampler', 'tune'))).toBeCloseTo(0.5)
    expect(zeroNorm(paramOf('subtractive', 'envAmt'))).toBeCloseTo(0.5)
    expect(zeroNorm(paramOf('subtractive', 'cutoff'))).toBe(0)
  })
})

describe('noteName', () => {
  it('names MIDI notes with C4 = 60', () => {
    expect(noteName(60)).toBe('C4')
    expect(noteName(61)).toBe('C♯4')
    expect(noteName(24)).toBe('C1')
    expect(noteName(0)).toBe('C−1')
    expect(noteName(69)).toBe('A4')
  })
})

describe('formatParamValue', () => {
  const fmt = (engine: Parameters<typeof getEngine>[0], id: string, value: number) =>
    formatParamValue(paramOf(engine, id), value)

  it('formats frequencies in Hz and kHz', () => {
    expect(fmt('subtractive', 'cutoff', 2000)).toBe('2.00 kHz')
    expect(fmt('subtractive', 'cutoff', 12_000)).toBe('12.0 kHz')
    expect(fmt('subtractive', 'cutoff', 900)).toBe('900 Hz')
    expect(fmt('subtractive', 'cutoff', 30)).toBe('30.0 Hz')
    expect(fmt('wavetable', 'lfoRate', 0.5)).toBe('0.50 Hz')
  })

  it('formats times in ms below a second', () => {
    expect(fmt('subtractive', 'attack', 0.01)).toBe('10 ms')
    expect(fmt('fm', 'attack', 0.002)).toBe('2.0 ms')
    expect(fmt('subtractive', 'release', 0.4)).toBe('400 ms')
    expect(fmt('fm', 'decay', 1)).toBe('1.00 s')
    expect(fmt('subtractive', 'release', 12.5)).toBe('12.5 s')
  })

  it('formats amounts as percentages, signed when bipolar', () => {
    expect(fmt('subtractive', 'sustain', 0.7)).toBe('70%')
    expect(fmt('subtractive', 'envAmt', 0.3)).toBe('+30%')
    expect(fmt('subtractive', 'envAmt', -0.25)).toBe('−25%')
    expect(fmt('subtractive', 'envAmt', 0)).toBe('0%')
  })

  it('formats level in dB with a true minus sign', () => {
    expect(fmt('subtractive', 'level', 0)).toBe('0.0 dB')
    expect(fmt('subtractive', 'level', -3)).toBe('−3.0 dB')
    expect(fmt('subtractive', 'level', 6)).toBe('+6.0 dB')
  })

  it('formats pitch, ratio, rate and plain numbers', () => {
    expect(fmt('sampler', 'tune', 0)).toBe('0.00 st')
    expect(fmt('sampler', 'tune', -12)).toBe('−12.00 st')
    expect(fmt('subtractive', 'detune', 7)).toBe('7.0 ct')
    expect(fmt('fm', 'ratio', 1)).toBe('1.00×')
    expect(fmt('granular', 'density', 20)).toBe('20/s')
    expect(fmt('granular', 'density', 2.5)).toBe('2.5/s')
    expect(fmt('fm', 'index', 2)).toBe('2.00')
    expect(fmt('additive', 'stretch', 0.004)).toBe('0.004')
  })

  it('formats ints, notes, toggles and choices', () => {
    expect(fmt('additive', 'partials', 16)).toBe('16')
    expect(fmt('sampler', 'root', 60)).toBe('C4')
    expect(fmt('sampler', 'loop', 0)).toBe('Off')
    expect(fmt('sampler', 'loop', 1)).toBe('On')
    expect(fmt('physical', 'model', 1)).toBe('Bar')
  })
})
