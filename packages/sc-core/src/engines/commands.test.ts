import { describe, expect, it } from 'vitest'
import { ARP_SOURCE, engineCommandSchema, splitEngineParams } from './commands.js'
import { trackSource } from './track-source.js'

const note = (start: number, duration: number) => ({ note: 60, start, duration })

describe('engineCommandSchema', () => {
  const valid: Array<[string, Record<string, unknown>]> = [
    ['list', { op: 'list' }],
    ['select', { op: 'select', engine: 'fm' }],
    ['randomize: a mutate with its defaults', { op: 'randomize', mode: 'mutate' }],
    [
      'randomize: seeded, on a named engine, with a spread and locks',
      { op: 'randomize', mode: 'randomize', engine: 'fm', spread: 0.3, seed: 7, locked: ['env'] },
    ],
    ['randomize: back', { op: 'randomize', mode: 'back' }],
    ['randomize: an audition (#143)', { op: 'randomize', mode: 'mutate', seed: 7, audition: true }],
    ['setParams on the active engine', { op: 'setParams', params: { cutoff: 800 } }],
    ['setParams on a named engine', { op: 'setParams', engine: 'fm', params: { index: 3 } }],
    ['noteOn', { op: 'noteOn', note: 60, velocity: 100, source: 'typing' }],
    ['noteOn at velocity 1', { op: 'noteOn', note: 0, velocity: 1, source: 'typing' }],
    ['noteOn at velocity 127', { op: 'noteOn', note: 127, velocity: 127, source: 'typing' }],
    ['noteOff', { op: 'noteOff', note: 60, source: 'midi:IAC Bus 1' }],
    ['releaseSource', { op: 'releaseSource', source: 'midi:IAC Bus 1' }],
    ['sustain', { op: 'sustain', on: true }],
    ['sustain from a source', { op: 'sustain', on: false, source: 'mcp' }],
    ['sostenuto', { op: 'sostenuto', on: true }],
    ['sostenuto from a source', { op: 'sostenuto', on: false, source: 'midi' }],
    ['soft', { op: 'soft', on: true }],
    ['soft from a source', { op: 'soft', on: false, source: 'midi' }],
    ['a velocity curve with a soft depth', { op: 'velocityCurve', curve: 'hard', softDepth: 0.5 }],
    ['a soft depth alone', { op: 'velocityCurve', softDepth: 1 }],
    ['bend at full down', { op: 'bend', value: -1 }],
    ['mod at full', { op: 'mod', value: 1 }],
    ['allNotesOff', { op: 'allNotesOff' }],
    ['playNotes with capture', { op: 'playNotes', notes: [note(0, 0.5)], capture: true }],
    ['loadSample', { op: 'loadSample', engine: 'granular', path: '/tmp/voice.wav' }],
    ['loadSample on the active engine', { op: 'loadSample', path: '/tmp/voice.wav' }],
    ['loadSample back to the default sample', { op: 'loadSample', engine: 'sampler', path: null }],
    ['presets list', { op: 'presets', action: 'list' }],
    ['presets load', { op: 'presets', action: 'load', engine: 'fm', name: 'Bell' }],
    ['presets save', { op: 'presets', action: 'save', name: 'My Bell' }],
    ['presets delete', { op: 'presets', action: 'delete', name: 'My Bell' }],
    ['cc', { op: 'cc', channel: 1, controller: 74, value: 127 }],
    ['cc on channel 16', { op: 'cc', channel: 16, controller: 0, value: 0 }],
    ['learn a param', { op: 'learn', target: { kind: 'param', engine: 'fm', param: 'index' } }],
    ['learn a macro knob', { op: 'learn', target: { kind: 'macro', index: 7 } }],
    ['learn null (stop waiting)', { op: 'learn', target: null }],
    ['unlearn', { op: 'unlearn', target: { kind: 'strip', engine: 'fm', control: 'pan' } }],
  ]

  it.each(valid)('accepts %s', (_, command) => {
    expect(engineCommandSchema.parse(command)).toMatchObject(command)
  })

  const invalid: Array<[string, Record<string, unknown>]> = [
    ['an unknown op', { op: 'panic' }],
    ['randomize without a mode', { op: 'randomize' }],
    ['randomize in an unknown mode', { op: 'randomize', mode: 'shuffle' }],
    ['randomize with a spread past 1', { op: 'randomize', mode: 'mutate', spread: 1.5 }],
    ['randomize with a fractional seed', { op: 'randomize', mode: 'mutate', seed: 1.5 }],
    ['randomize locking an unknown group', { op: 'randomize', mode: 'mutate', locked: ['fx'] }],
    ['randomize with a misspelt field', { op: 'randomize', mode: 'mutate', sede: 3 }],
    ['an audition of back (#143)', { op: 'randomize', mode: 'back', audition: true }],
    ['cc on channel 0', { op: 'cc', channel: 0, controller: 74, value: 0 }],
    ['cc on channel 17', { op: 'cc', channel: 17, controller: 74, value: 0 }],
    ['cc 128', { op: 'cc', channel: 1, controller: 128, value: 0 }],
    ['cc at value 128', { op: 'cc', channel: 1, controller: 74, value: 128 }],
    ['cc with a fractional value', { op: 'cc', channel: 1, controller: 74, value: 1.5 }],
    ['learn without a target', { op: 'learn' }],
    ['learn a macro knob past 7', { op: 'learn', target: { kind: 'macro', index: 8 } }],
    ['unlearn null', { op: 'unlearn', target: null }],
    ['an engine outside the catalog', { op: 'select', engine: 'chiptune' }],
    [
      'velocity 0 (MIDI note-off in disguise)',
      { op: 'noteOn', note: 60, velocity: 0, source: 'm' },
    ],
    ['velocity 128', { op: 'noteOn', note: 60, velocity: 128, source: 'm' }],
    ['a fractional velocity', { op: 'noteOn', note: 60, velocity: 64.5, source: 'm' }],
    ['note 128', { op: 'noteOn', note: 128, velocity: 100, source: 'm' }],
    ['a negative note', { op: 'noteOff', note: -1, source: 'm' }],
    ['a noteOn without a source', { op: 'noteOn', note: 60, velocity: 100 }],
    ['an empty source', { op: 'releaseSource', source: '' }],
    ['a non-boolean sustain', { op: 'sustain', on: 1 }],
    ['a sustain with an empty source', { op: 'sustain', on: true, source: '' }],
    ['a non-boolean sostenuto', { op: 'sostenuto', on: 'yes' }],
    ['a soft with an empty source', { op: 'soft', on: true, source: '' }],
    ['a soft depth below 0.1', { op: 'velocityCurve', softDepth: 0.05 }],
    ['a soft depth above 1', { op: 'velocityCurve', softDepth: 1.2 }],
    ['a velocity curve patch with no field', { op: 'velocityCurve' }],
    ['bend past +1', { op: 'bend', value: 1.01 }],
    ['bend past -1', { op: 'bend', value: -1.01 }],
    ['mod below 0', { op: 'mod', value: -0.01 }],
    ['mod above 1', { op: 'mod', value: 1.01 }],
    ['a namespaced param key', { op: 'setParams', params: { 'fm.index': 3 } }],
    ['a non-finite param value', { op: 'setParams', params: { cutoff: Number.POSITIVE_INFINITY } }],
    ['playNotes with no notes', { op: 'playNotes', notes: [] }],
    [
      'playNotes with 129 notes',
      { op: 'playNotes', notes: Array.from({ length: 129 }, (_, i) => note(i * 0.1, 0.1)) },
    ],
    ['a note ending after 30 s', { op: 'playNotes', notes: [note(29.5, 0.6)] }],
    ['a zero-length note', { op: 'playNotes', notes: [note(0, 0)] }],
    ['a note starting before 0', { op: 'playNotes', notes: [note(-0.1, 0.5)] }],
    ['a misspelt field', { op: 'playNotes', notes: [note(0, 1)], captrue: true }],
    ['loadSample on an engine without samples', { op: 'loadSample', engine: 'fm', path: '/a.wav' }],
    ['loadSample with an empty path', { op: 'loadSample', engine: 'sampler', path: '' }],
    ['loadSample with no path at all', { op: 'loadSample', engine: 'sampler' }],
    ['presets save without a name', { op: 'presets', action: 'save' }],
    ['a blank preset name', { op: 'presets', action: 'save', name: '   ' }],
    ['a preset name over 64 chars', { op: 'presets', action: 'save', name: 'x'.repeat(65) }],
    ['an unknown presets action', { op: 'presets', action: 'rename', name: 'x' }],
  ]

  it.each(invalid)('rejects %s', (_, command) => {
    expect(engineCommandSchema.safeParse(command).success).toBe(false)
  })

  describe("a track's own source is reserved: no input sends notes or a pedal as one", () => {
    const TRACK = trackSource('fm')
    const spoofed: Array<[string, Record<string, unknown>]> = [
      ['noteOn', { op: 'noteOn', note: 60, velocity: 100, source: TRACK }],
      ['noteOff', { op: 'noteOff', note: 60, source: TRACK }],
      ['releaseSource', { op: 'releaseSource', source: TRACK }],
      ['sustain', { op: 'sustain', on: true, source: TRACK }],
      ['noteOn under the bare prefix', { op: 'noteOn', note: 60, velocity: 100, source: 'track:' }],
      [
        'noteOn as a track no engine has',
        { op: 'noteOn', note: 60, velocity: 100, source: 'track:theremin' },
      ],
    ]

    it.each(spoofed)('rejects a %s from it, saying why', (_, command) => {
      const parsed = engineCommandSchema.safeParse(command)
      expect(parsed.success).toBe(false)
      expect(parsed.error?.issues[0]?.message).toMatch(/reserved for the sequencer's tracks/)
    })

    it.each(['midi:track:fm', 'track', 'tracker'])(
      'still accepts a source that only looks like one (%s)',
      (source) => {
        expect(
          engineCommandSchema.safeParse({ op: 'noteOn', note: 60, velocity: 100, source }).success,
        ).toBe(true)
      },
    )
  })

  describe(`the arp's own source (${ARP_SOURCE}) is reserved: no input sends notes or a pedal as it`, () => {
    const spoofed: Array<[string, Record<string, unknown>]> = [
      ['noteOn', { op: 'noteOn', note: 60, velocity: 100, source: ARP_SOURCE }],
      ['noteOff', { op: 'noteOff', note: 60, source: ARP_SOURCE }],
      ['releaseSource', { op: 'releaseSource', source: ARP_SOURCE }],
      ['sustain', { op: 'sustain', on: true, source: ARP_SOURCE }],
      ['sostenuto', { op: 'sostenuto', on: true, source: ARP_SOURCE }],
      ['soft', { op: 'soft', on: true, source: ARP_SOURCE }],
    ]

    it.each(spoofed)('rejects a %s from it, saying why', (_, command) => {
      const parsed = engineCommandSchema.safeParse(command)
      expect(parsed.success).toBe(false)
      expect(parsed.error?.issues[0]?.message).toMatch(/reserved for the arp/)
    })

    it.each(['midi:arp', 'arpeggio', 'ARP'])(
      'still accepts a source that only looks like it (%s)',
      (source) => {
        expect(
          engineCommandSchema.safeParse({ op: 'noteOn', note: 60, velocity: 100, source }).success,
        ).toBe(true)
      },
    )
  })

  it('accepts 128 notes with the last ending at exactly 30 s', () => {
    const notes = Array.from({ length: 128 }, (_, i) => note(i * 0.2, 0.2))
    notes[127] = note(29.5, 0.5)
    expect(engineCommandSchema.safeParse({ op: 'playNotes', notes }).success).toBe(true)
  })

  it('defaults a played note to velocity 100', () => {
    const command = engineCommandSchema.parse({ op: 'playNotes', notes: [note(0, 1)] })
    expect(command).toEqual({
      op: 'playNotes',
      notes: [{ note: 60, velocity: 100, start: 0, duration: 1 }],
    })
  })

  it('trims preset names', () => {
    const command = engineCommandSchema.parse({ op: 'presets', action: 'save', name: '  Pad 2 ' })
    expect(command).toEqual({ op: 'presets', action: 'save', name: 'Pad 2' })
  })
})

describe('splitEngineParams', () => {
  it('groups engine.param keys by engine, as bare param ids', () => {
    expect(splitEngineParams({ 'fm.index': 5, 'subtractive.cutoff': 800, 'fm.ratio': 2 })).toEqual({
      fm: { index: 5, ratio: 2 },
      subtractive: { cutoff: 800 },
    })
  })

  it('returns nothing for no keys', () => {
    expect(splitEngineParams({})).toEqual({})
  })

  const bad: Array<[string, Record<string, number>, RegExp]> = [
    ['a bare key', { cutoff: 800 }, /unknown param 'cutoff'.*<engine>\.<param>/],
    ['an engine outside the catalog', { 'theremin.index': 1 }, /unknown param 'theremin\.index'/],
    ['a param the engine lacks', { 'fm.cutoff': 800 }, /unknown param 'fm\.cutoff'/],
    ['a nested key', { 'fm.index.x': 1 }, /unknown param 'fm\.index\.x'/],
    ['an empty param id', { 'fm.': 1 }, /unknown param 'fm\.'/],
    ['a prototype key', { 'fm.constructor': 1 }, /unknown param 'fm\.constructor'/],
    ['an inherited engine key', { 'toString.index': 1 }, /unknown param 'toString\.index'/],
    ['a non-finite value', { 'fm.index': Number.NaN }, /'fm\.index' must be a finite number/],
  ]

  it.each(bad)('rejects %s', (_, values, message) => {
    expect(() => splitEngineParams(values)).toThrow(message)
  })

  it('rejects the whole set when any key is bad', () => {
    expect(() => splitEngineParams({ 'fm.index': 5, 'fm.nope': 1 })).toThrow(/fm\.nope/)
  })
})
