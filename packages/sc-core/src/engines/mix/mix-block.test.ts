import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../catalog.js'
import { DEFAULT_MASTER_SECTION } from './master.js'
import {
  DEFAULT_MIX,
  DEFAULT_MIX_STRIP,
  isDefaultMixPart,
  MIX_PARTS,
  mixStripOf,
  normalizeMidiMappings,
  normalizeMix,
  normalizeStoredModulation,
  pedalMappingsIn,
  storedModulationOf,
} from './mix-block.js'
import { DEFAULT_MODULATION } from './modulation.js'
import { DEFAULT_RETURNS } from './returns.js'
import { DEFAULT_STRIP } from './strip.js'

describe('normalizeMix (#94)', () => {
  it('the reverb’s duck is stored with the mix, clamped; a mix stored before it has none (#187)', () => {
    expect(normalizeMix({ returns: { reverb: { duck: 0.7 } } }).returns.reverb.duck).toBe(0.7)
    expect(normalizeMix({ returns: { reverb: { duck: 9 } } }).returns.reverb.duck).toBe(1)
    expect(normalizeMix({ returns: { reverb: { size: 0.9 } } }).returns.reverb).toMatchObject({
      size: 0.9,
      duck: 0,
    })
  })

  it('freeze is stored with the mix; a mix stored before it has it off; the brake never comes back on (#185, #186)', () => {
    const frozen = normalizeMix({ returns: { delay: { freeze: true, brake: true } } })
    expect(frozen.returns.delay.freeze).toBe(true)
    expect(frozen.returns.delay.brake).toBe(false)
    expect(normalizeMix({ returns: { delay: { feedback: 0.5 } } }).returns.delay).toMatchObject({
      feedback: 0.5,
      freeze: false,
      brake: false,
    })
    expect(normalizeMix({ returns: { delay: { freeze: 'yes' } } }).returns.delay.freeze).toBe(false)
  })

  it('nothing, or junk, is the default mix, and every part of it reads as default', () => {
    expect(normalizeMix(undefined)).toEqual(DEFAULT_MIX)
    expect(normalizeMix([])).toEqual(DEFAULT_MIX)
    expect(
      normalizeMix({ strips: 1, returns: 'x', master: null, modulation: [], midi: {} }),
    ).toEqual(DEFAULT_MIX)
    for (const part of MIX_PARTS) expect(isDefaultMixPart(DEFAULT_MIX, part)).toBe(true)
  })

  it('strips: each engine’s on its own, clamped, with the rest at the defaults', () => {
    const mix = normalizeMix({
      strips: {
        fm: { levelDb: -120, pan: 0.5, mute: true, solo: 'yes' },
        granular: { solo: true },
        bogus: { levelDb: -6 },
      },
    })
    expect(mix.strips.fm).toEqual({ levelDb: -90, pan: 0.5, mute: true, solo: false, toBench: 0 })
    expect(mix.strips.granular).toEqual({ ...DEFAULT_MIX_STRIP, solo: true })
    expect(mix.strips.subtractive).toEqual(DEFAULT_MIX_STRIP)
    expect(Object.keys(mix.strips)).toEqual([...ENGINE_IDS])
    expect(isDefaultMixPart(mix, 'strips')).toBe(false)
    expect(isDefaultMixPart(mix, 'returns')).toBe(true)
  })

  it('returns: types and divisions must be known, numbers are clamped', () => {
    const mix = normalizeMix({
      returns: {
        reverb: { type: 'plate', size: 2, levelDb: -3 },
        delay: { division: '1/7', feedback: 5, pingPong: true, dampHz: 10 },
      },
    })
    expect(mix.returns.reverb).toEqual({ ...DEFAULT_RETURNS.reverb, size: 1, levelDb: -3 })
    expect(mix.returns.delay).toEqual({
      ...DEFAULT_RETURNS.delay,
      feedback: 0.9,
      pingPong: true,
      dampHz: 200,
    })
    expect(
      normalizeMix({ returns: { reverb: { type: 'gverb' }, delay: { division: '1/4' } } }).returns,
    ).toEqual({
      reverb: { ...DEFAULT_RETURNS.reverb, type: 'gverb' },
      delay: { ...DEFAULT_RETURNS.delay, division: '1/4' },
      // A mix stored before the drive return (#189) gets its defaults.
      drive: DEFAULT_RETURNS.drive,
    })
    expect(
      normalizeMix({ returns: { drive: { driveDb: 99, levelDb: -6 } } }).returns.drive,
    ).toEqual({ driveDb: 36, levelDb: -6 })
  })

  it('master: each field clamped into its range', () => {
    const mix = normalizeMix({ master: { highDb: -40, compRatio: 4, lowHz: 'x' } })
    expect(mix.master).toEqual({ ...DEFAULT_MASTER_SECTION, highDb: -15, compRatio: 4 })
    expect(isDefaultMixPart(mix, 'master')).toBe(false)
  })

  it('modulation: a wander shape survives the file; a shape this build doesn’t know reads as sine (#140)', () => {
    const modulation = normalizeStoredModulation({
      lfos: [
        { shape: 'lorenz' },
        { shape: 'drift', sync: '1/2' },
        { shape: 'smooth' },
        { shape: 'wobble' },
      ],
    })
    expect(modulation.lfos.map((lfo) => lfo.shape)).toEqual(['lorenz', 'drift', 'smooth', 'sine'])
    expect(modulation.lfos[1]?.sync).toBe('1/2')
  })

  it('modulation: four LFOs and eight macros whatever the file holds, a follower on a known engine', () => {
    const modulation = normalizeStoredModulation({
      lfos: [{ shape: 'square', rateHz: 100, sync: '1/4' }, { sync: '1/9' }],
      follower: { engine: 'nope', attackMs: 0, releaseMs: 10_000 },
      macros: [2, -1, 0.5],
    })
    expect(modulation.lfos).toEqual([
      { shape: 'square', rateHz: 20, sync: '1/4' },
      { shape: 'sine', rateHz: 1, sync: null },
      DEFAULT_MODULATION.lfos[2],
      DEFAULT_MODULATION.lfos[3],
    ])
    expect(modulation.follower).toEqual({ engine: 'subtractive', attackMs: 0.1, releaseMs: 5000 })
    expect(modulation.macros).toEqual([1, 0, 0.5, 0, 0, 0, 0, 0])
  })

  it('modulation: keeps only the assignments onto a strip’s level or pan, one per target', () => {
    const level = { kind: 'strip', engine: 'fm', control: 'levelDb' }
    const modulation = normalizeStoredModulation({
      assignments: [
        { source: { kind: 'macro', index: 0 }, target: level, depth: 0.5 },
        { source: { kind: 'macro', index: 1 }, target: level, depth: 0.2 },
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'strip', engine: 'fm', control: 'pan' },
          depth: -3,
        },
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'strip', engine: 'fm', control: 'sendReverb' }, // the preset's
          depth: 0.5,
        },
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'fm', param: 'index' }, // the preset's
          depth: 0.5,
        },
        null,
      ],
    })
    expect(modulation.assignments).toEqual([
      { source: { kind: 'macro', index: 0 }, target: level, depth: 0.5 },
      {
        source: { kind: 'lfo', index: 0 },
        target: { kind: 'strip', engine: 'fm', control: 'pan' },
        depth: -1,
      },
    ])
  })

  it('midi: keeps the mappings the schema accepts whose knob exists, the last one per controller and per knob', () => {
    const cutoff = { kind: 'param', engine: 'subtractive', param: 'cutoff' }
    const mappings = normalizeMidiMappings([
      { channel: 1, controller: 74, target: cutoff },
      { channel: 1, controller: 74, target: { kind: 'macro', index: 0 } }, // the controller again
      { channel: 2, controller: 74, target: cutoff }, // the knob again
      { channel: 1, controller: 64, target: { kind: 'macro', index: 1 } }, // the pedal
      { channel: 17, controller: 7, target: { kind: 'macro', index: 1 } },
      { channel: 1, controller: 7, target: { kind: 'param', engine: 'physical', param: 'model' } }, // a choice
      {
        channel: 1,
        controller: 8,
        target: { kind: 'param', engine: 'additive', param: 'partials' },
      }, // whole: a knob
      { channel: 1, controller: 9, target: { kind: 'param', engine: 'fm', param: 'nope' } },
      {
        channel: 1,
        controller: 10,
        target: { kind: 'insert', engine: 'fm', slot: 2, param: 'mix' },
      }, // dormant
      { channel: 1, controller: 11, target: { kind: 'strip', engine: 'fm', control: 'pan' } },
      'junk',
    ])
    // The last one on a controller or a knob wins, as `MidiLearn.load` keeps them.
    expect(mappings).toEqual([
      { channel: 1, controller: 74, target: { kind: 'macro', index: 0 } },
      { channel: 2, controller: 74, target: cutoff },
      {
        channel: 1,
        controller: 8,
        target: { kind: 'param', engine: 'additive', param: 'partials' },
      },
      {
        channel: 1,
        controller: 10,
        target: { kind: 'insert', engine: 'fm', slot: 2, param: 'mix' },
      },
      { channel: 1, controller: 11, target: { kind: 'strip', engine: 'fm', control: 'pan' } },
    ])
    expect(isDefaultMixPart({ ...DEFAULT_MIX, midi: mappings }, 'midi')).toBe(false)
  })

  it('velocity: a part of its own beside the mappings, each field on its own (#168)', () => {
    expect(DEFAULT_MIX.velocity).toEqual({ curve: 'linear', fixed: 100, softDepth: 0.6 })
    expect(normalizeMix({ velocity: { curve: 'fixed', fixed: 90 } }).velocity).toEqual({
      curve: 'fixed',
      fixed: 90,
      softDepth: 0.6,
    })
    // A bad curve or fixed velocity falls back alone; the mappings beside it are untouched.
    const mix = normalizeMix({
      velocity: { curve: 'steep', fixed: 500 },
      midi: [{ channel: 1, controller: 74, target: { kind: 'macro', index: 0 } }],
    })
    expect(mix.velocity).toEqual({ curve: 'linear', fixed: 127, softDepth: 0.6 })
    expect(mix.midi).toHaveLength(1)
    expect(normalizeMix({ velocity: 'hard' }).velocity).toEqual(DEFAULT_MIX.velocity)
    expect(
      isDefaultMixPart(
        { ...DEFAULT_MIX, velocity: { curve: 'hard', fixed: 100, softDepth: 0.6 } },
        'velocity',
      ),
    ).toBe(false)
  })

  it('metronome: a part of its own, off at -12 dB by default, each field on its own (#133)', () => {
    expect(DEFAULT_MIX.metronome).toEqual({ on: false, level: -12 })
    expect(MIX_PARTS).toContain('metronome')
    expect(normalizeMix({ metronome: { on: true, level: -20 } }).metronome).toEqual({
      on: true,
      level: -20,
    })
    // A mix stored before the metronome has none; a bad field falls back alone, and the parts beside it are untouched.
    expect(normalizeMix({}).metronome).toEqual(DEFAULT_MIX.metronome)
    const mix = normalizeMix({
      metronome: { on: 'yes', level: 40 },
      velocity: { curve: 'hard' },
    })
    expect(mix.metronome).toEqual({ on: false, level: 0 })
    expect(mix.velocity.curve).toBe('hard')
    expect(normalizeMix({ metronome: { level: -99 } }).metronome.level).toBe(-48)
    expect(normalizeMix({ metronome: 'loud' }).metronome).toEqual(DEFAULT_MIX.metronome)
    expect(isDefaultMixPart(DEFAULT_MIX, 'metronome')).toBe(true)
    expect(
      isDefaultMixPart({ ...DEFAULT_MIX, metronome: { on: true, level: -12 } }, 'metronome'),
    ).toBe(false)
    expect(
      isDefaultMixPart({ ...DEFAULT_MIX, metronome: { on: false, level: -6 } }, 'metronome'),
    ).toBe(false)
  })

  it('a mapping on the sostenuto or soft pedal is dropped, and counted for the notice (#169)', () => {
    const macro = { kind: 'macro', index: 0 } as const
    const raw = {
      midi: [
        { channel: 1, controller: 66, target: macro },
        { channel: 2, controller: 67, target: { kind: 'macro', index: 1 } },
        { channel: 1, controller: 74, target: { kind: 'macro', index: 2 } },
        { channel: 1, controller: 64, target: { kind: 'macro', index: 3 } },
      ],
    }
    expect(normalizeMix(raw).midi).toEqual([
      { channel: 1, controller: 74, target: { kind: 'macro', index: 2 } },
    ])
    // Only the two that were learnable before #169: a CC64 one never was.
    expect(pedalMappingsIn(raw)).toBe(2)
    expect(pedalMappingsIn({ midi: 'junk' })).toBe(0)
    expect(pedalMappingsIn(undefined)).toBe(0)
  })
})

describe('what the rack hands the mix', () => {
  it('mixStripOf leaves the sends to the preset', () => {
    expect(mixStripOf({ ...DEFAULT_STRIP, levelDb: -6, sendReverb: 0.5 })).toEqual({
      ...DEFAULT_MIX_STRIP,
      levelDb: -6,
    })
  })

  it('storedModulationOf keeps the sources and the global assignments, without ids', () => {
    const stored = storedModulationOf({
      ...DEFAULT_MODULATION,
      macros: [0.5, 0, 0, 0, 0, 0, 0, 0],
      assignments: [
        {
          id: 'a1',
          source: { kind: 'macro', index: 0 },
          target: { kind: 'strip', engine: 'fm', control: 'levelDb' },
          depth: 0.5,
        },
        {
          id: 'a2',
          source: { kind: 'macro', index: 0 },
          target: { kind: 'param', engine: 'fm', param: 'index' },
          depth: 0.5,
        },
      ],
    })
    expect(stored.macros[0]).toBe(0.5)
    expect(stored.assignments).toEqual([
      {
        source: { kind: 'macro', index: 0 },
        target: { kind: 'strip', engine: 'fm', control: 'levelDb' },
        depth: 0.5,
      },
    ])
  })
})
