import { getEngine, type ParamDef } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  formatParamValue,
  isBipolar,
  noteName,
  parseParamValue,
  zeroNorm,
} from './param-display.js'

function paramOf(engineId: Parameters<typeof getEngine>[0], id: string): ParamDef {
  const param = getEngine(engineId).params.find((p) => p.id === id)
  if (!param) throw new Error(`no param ${engineId}.${id}`)
  return param
}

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

  it('picks the frequency band from the value as it rounds, so a band edge never shows twice', () => {
    expect(fmt('subtractive', 'cutoff', 9999)).toBe('10.0 kHz')
    expect(fmt('subtractive', 'cutoff', 9994)).toBe('9.99 kHz')
    expect(fmt('subtractive', 'cutoff', 999.6)).toBe('1.00 kHz')
    expect(fmt('subtractive', 'cutoff', 999.4)).toBe('999 Hz')
    expect(fmt('subtractive', 'cutoff', 99.96)).toBe('100 Hz')
    expect(fmt('wavetable', 'lfoRate', 9.996)).toBe('10.0 Hz')
    expect(fmt('wavetable', 'lfoRate', 9.99)).toBe('9.99 Hz')
  })

  it('picks the time band from the value as it rounds', () => {
    expect(fmt('subtractive', 'release', 9.999)).toBe('10.0 s')
    expect(fmt('subtractive', 'release', 9.99)).toBe('9.99 s')
    expect(fmt('subtractive', 'release', 0.9996)).toBe('1.00 s')
    expect(fmt('subtractive', 'release', 0.999)).toBe('999 ms')
    expect(fmt('subtractive', 'attack', 0.00996)).toBe('10 ms')
    expect(fmt('subtractive', 'attack', 0.0099)).toBe('9.9 ms')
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

describe('parseParamValue (a value typed on a knob, #213)', () => {
  const sub = getEngine('subtractive')
  const param = (id: string) => sub.params.find((p) => p.id === id) as ParamDef

  it('reads a frequency with or without its unit, and k for thousands', () => {
    const cutoff = param('cutoff')
    expect(parseParamValue(cutoff, '2.5k')).toBeCloseTo(2500, 0)
    expect(parseParamValue(cutoff, '2.5 kHz')).toBeCloseTo(2500, 0)
    expect(parseParamValue(cutoff, '440')).toBeCloseTo(440, 0)
    expect(parseParamValue(cutoff, '440 Hz')).toBeCloseTo(440, 0)
    expect(parseParamValue(cutoff, '440 ms')).toBeNull()
  })

  it('reads a time in ms unless it says seconds', () => {
    const attack = param('attack')
    expect(parseParamValue(attack, '120')).toBeCloseTo(0.12, 3)
    expect(parseParamValue(attack, '120 ms')).toBeCloseTo(0.12, 3)
    expect(parseParamValue(attack, '0.5s')).toBeCloseTo(0.5, 3)
    // A knob that reads in seconds takes a bare number as seconds.
    const release = param('release')
    expect(parseParamValue(release, '2.5', 2)).toBeCloseTo(2.5, 3)
    expect(parseParamValue(release, '25', 0.3)).toBeCloseTo(0.025, 3)
  })

  it('reads an amount as percent, with a typographic or a plain minus', () => {
    const envAmt = param('envAmt')
    expect(parseParamValue(envAmt, '40')).toBeCloseTo(0.4, 2)
    expect(parseParamValue(envAmt, '40%')).toBeCloseTo(0.4, 2)
    expect(parseParamValue(envAmt, '−30%')).toBeCloseTo(-0.3, 2)
    expect(parseParamValue(envAmt, '-30')).toBeCloseTo(-0.3, 2)
  })

  it('clamps to the range, and what it reads back is what the panel shows', () => {
    const cutoff = param('cutoff')
    expect(parseParamValue(cutoff, '999999')).toBe(cutoff.max)
    expect(parseParamValue(cutoff, '0')).toBe(cutoff.min)
    for (const p of sub.params.filter((p) => p.kind === 'continuous')) {
      const shown = formatParamValue(p, p.default)
      const back = parseParamValue(p, shown)
      expect(back === null ? shown : formatParamValue(p, back)).toBe(shown)
    }
  })

  it('refuses text that is no value, and a switch or a choice', () => {
    expect(parseParamValue(param('cutoff'), '')).toBeNull()
    expect(parseParamValue(param('cutoff'), 'loud')).toBeNull()
    expect(parseParamValue(param('cutoff'), '1e9999')).toBeNull()
    expect(parseParamValue(param('sync'), '1')).toBeNull()
  })
})
