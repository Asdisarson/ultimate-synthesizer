import {
  emptySeqSnapshot,
  engineCommandSchema,
  mixParamsSchema,
  projectSeqSurface,
  seqParamsSchema,
} from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import { IPC_CHANNELS, type IpcEvent, type UiSnapshot } from './ipc-contract'
import {
  projectEngineResult,
  projectEvent,
  projectRack,
  projectSnapshot,
  refusedMixPart,
  refusedSeqPart,
  SAMPLE_NOTICE_ON_SURFACE,
  SURFACE_KINDS,
  surfaceChannelRole,
  surfaceEngineRole,
  UNAVAILABLE_ON_SURFACE,
} from './surface-policy'

const cmd = (input: unknown) => engineCommandSchema.parse(input)

describe('surface policy: channels', () => {
  it('allows exactly the channels the map decided on', () => {
    const allowed = IPC_CHANNELS.filter((c) => surfaceChannelRole(c) === 'surface').sort()
    expect(allowed).toEqual(
      [
        'sc:getSnapshot',
        'sc:getState',
        'sc:mix',
        'sc:mod',
        'sc:perform',
        'sc:seq',
        'sc:setArp',
        'sc:setClock',
        'sc:setVolume',
        'sc:stopAll',
        'sc:tapClock',
      ].sort(),
    )
  })

  it('answers per op for the engine channel, never plainly allowed', () => {
    expect(surfaceChannelRole('sc:engine')).toBe('perOp')
  })

  it('never lets code, the post log or the clock follower through', () => {
    for (const channel of ['sc:eval', 'sc:postLog', 'sc:clockHandshake', 'sc:clockFollow']) {
      expect(surfaceChannelRole(channel)).toBe('refused')
    }
  })

  it('keeps boot, quit, record, settings, samples and the scope on the Mac', () => {
    for (const channel of [
      'sc:boot',
      'sc:quit',
      'sc:record',
      'sc:revealRecording',
      'sc:exportPreset',
      'sc:revealExport',
      'sc:importPreset',
      'sc:saveScopePicture',
      'sc:revealPicture',
      'sc:getSettings',
      'sc:setSettings',
      'sc:pickSample',
      'sc:scope',
      'sc:scopeSource',
      'sc:scopeStereo',
      'sc:listAudioOutputs',
      'sc:useDefaultOutputOnce',
      'sc:dismissDeviceNotice',
    ]) {
      expect(surfaceChannelRole(channel)).toBe('mac')
    }
  })

  it('refuses what is not a channel, inherited keys included', () => {
    for (const channel of [
      'sc:nope',
      'constructor',
      '__proto__',
      'toString',
      '',
      7,
      null,
      undefined,
    ]) {
      expect(surfaceChannelRole(channel)).toBe('refused')
    }
  })
})

describe('surface policy: the mix request', () => {
  const mix = (input: unknown) => mixParamsSchema.parse(input)

  it('allows every part of the mix but delta listen, which stays on the Mac (#174)', () => {
    expect(refusedMixPart(mix({ action: 'get' }))).toBeNull()
    for (const set of [
      { strips: { fm: { levelDb: -6 } } },
      { inserts: { fm: [{ slot: 0, type: 'drive', params: { mix: 0.5 } }] } },
      { moves: { fm: [{ from: 0, to: 1 }] } },
      { returns: { reverb: { size: 0.5 } } },
      { master: { highDb: -3 } },
    ]) {
      expect(refusedMixPart(mix({ action: 'set', ...set })), JSON.stringify(set)).toBeNull()
    }
    expect(refusedMixPart(mix({ action: 'set', delta: { engine: 'fm', slot: 0 } }))).toBe('delta')
    expect(refusedMixPart(mix({ action: 'set', delta: null }))).toBe('delta')
    // The Bench is the Mac's: so is how much of an engine plays into it (#237).
    expect(refusedMixPart(mix({ action: 'set', strips: { fm: { toBench: 0.5 } } }))).toBe(
      'strips.toBench',
    )
    expect(refusedMixPart(mix({ action: 'set', strips: { fm: { levelDb: -6 } } }))).toBeNull()
    expect(
      refusedMixPart(
        mix({ action: 'set', strips: { fm: { levelDb: -6 } }, delta: { engine: 'fm', slot: 0 } }),
      ),
    ).toBe('delta')
  })
})

describe('surface policy: the seq request (#136, 74.13)', () => {
  const seq = (input: unknown) => seqParamsSchema.parse(input)

  it('allows the transport and the mutes, whole', () => {
    for (const request of [
      {},
      { transport: { play: true } },
      { transport: { stop: true } },
      { transport: { queue: 3 } },
      { transport: { queue: null } },
      { mutes: { drum: true, fm: false } },
      { transport: { queue: 1 }, mutes: { drum: true } },
    ]) {
      expect(refusedSeqPart(seq(request)), JSON.stringify(request)).toBeNull()
    }
  })

  it('names the first part a surface may not make, so a mixed request is refused whole', () => {
    const mac: Record<string, unknown>[] = [
      { steps: [{ op: 'clearStep', engine: 'drum', index: 0 }] },
      { chain: { loop: true } },
      { record: true },
      { keep: true },
      { metronome: { on: true } },
      { set: { save: 'a' } },
      { set: { load: 'a' } },
      { set: { delete: 'a' } },
      // A read of another slot is step data.
      { pattern: 2 },
    ]
    for (const part of mac) {
      expect(refusedSeqPart(seq(part)), JSON.stringify(part)).toBe(Object.keys(part)[0])
      expect(refusedSeqPart(seq({ transport: { play: true }, ...part }))).toBe(Object.keys(part)[0])
    }
  })
})

describe('surface policy: engine commands', () => {
  it('allows engine switching, params, the mod wheel and preset list, load, init and save', () => {
    const allowed = [
      { op: 'list' },
      { op: 'select', engine: 'fm' },
      { op: 'setParams', params: { cutoff: 800 } },
      { op: 'mod', value: 0.5 },
      { op: 'randomize', mode: 'mutate' },
      { op: 'randomize', mode: 'back' },
      { op: 'presets', action: 'list' },
      { op: 'presets', action: 'load', name: 'Warm Pad' },
      { op: 'presets', action: 'init' },
      { op: 'presets', action: 'save', name: 'Mine' },
    ]
    for (const input of allowed) expect(surfaceEngineRole(cmd(input))).toBe('surface')
  })

  it('refuses notes, pitch bend, MIDI learn and sample paths', () => {
    const refused = [
      { op: 'noteOn', note: 60, velocity: 100, source: 'x' },
      { op: 'noteOff', note: 60, source: 'x' },
      { op: 'releaseSource', source: 'x' },
      { op: 'pad', degree: 1, on: true, octave: 4, velocity: 100, source: 'x' },
      { op: 'pad', degree: 1, on: false, source: 'x' },
      { op: 'sustain', on: true },
      { op: 'sostenuto', on: true },
      { op: 'soft', on: true, source: 'x' },
      { op: 'allNotesOff' },
      { op: 'playNotes', notes: [{ note: 60, start: 0, duration: 0.1 }] },
      { op: 'bend', value: 0.2 },
      { op: 'cc', channel: 1, controller: 7, value: 64 },
      { op: 'learn', target: null },
      { op: 'loadSample', path: '/etc/passwd' },
    ]
    for (const input of refused) expect(surfaceEngineRole(cmd(input))).toBe('refused')
  })

  it('keeps preset delete on the Mac', () => {
    expect(surfaceEngineRole(cmd({ op: 'presets', action: 'delete', name: 'Mine' }))).toBe('mac')
  })

  it('keeps an audition roll on the Mac: a surface rolls with its step back (#143)', () => {
    expect(surfaceEngineRole(cmd({ op: 'randomize', mode: 'mutate', audition: true }))).toBe('mac')
    expect(surfaceEngineRole(cmd({ op: 'randomize', mode: 'mutate', audition: false }))).toBe('mac')
  })

  it('keeps the velocity curve on the Mac, with the MIDI input it shapes (#168)', () => {
    expect(surfaceEngineRole(cmd({ op: 'velocityCurve', curve: 'hard' }))).toBe('mac')
  })

  it('keeps cutting the Sampler’s slices on the Mac, whichever way they are cut (#132)', () => {
    const cuts = [
      { op: 'slices', action: 'equal', count: 8 },
      { op: 'slices', action: 'detect' },
      { op: 'slices', action: 'set', points: [0, 0.5] },
      { op: 'slices', action: 'clear' },
    ]
    for (const input of cuts) expect(surfaceEngineRole(cmd(input))).toBe('mac')
  })
})

describe('surface policy: events', () => {
  it('hears the mirror, meters and clock beats, and nothing else', () => {
    expect([...SURFACE_KINDS].sort()).toEqual(
      [
        'clock',
        'engine',
        'meter',
        'mix',
        'mod',
        'params',
        'perform',
        'seq',
        'state',
        'status',
        'storage',
        'voices',
      ].sort(),
    )
  })

  it('drops the post log, the scope and the device notice', () => {
    expect(projectEvent({ kind: 'post', line: 'secret' })).toBeNull()
    expect(projectEvent({ kind: 'scope', frame: {} as never })).toBeNull()
    expect(projectEvent({ kind: 'deviceNotice', deviceNotice: null })).toBeNull()
  })

  it("strips the eval'd code from a state event", () => {
    const event = { kind: 'state', state: { lastEval: '1+1', booted: true } as never } as IpcEvent
    expect(projectEvent(event)).toEqual({ kind: 'state', state: { lastEval: null, booted: true } })
  })

  it('strips the path from a storage notice and passes a cleared one', () => {
    expect(
      projectEvent({ kind: 'storage', storage: { kind: 'unsaved', detail: '/Users/someone/x' } }),
    ).toEqual({ kind: 'storage', storage: { kind: 'unsaved', detail: '' } })
    expect(projectEvent({ kind: 'storage', storage: null })).toEqual({
      kind: 'storage',
      storage: null,
    })
  })

  it('strips sample paths from an engine event and from a command result', () => {
    const rack = {
      activeEngine: 'sampler',
      samples: { sampler: { name: 'kick.wav', path: '/Users/someone/kick.wav' } },
      storedSamples: {},
      unavailable: {},
    } as never
    const stripped = {
      activeEngine: 'sampler',
      samples: { sampler: { name: 'kick.wav', path: '' } },
      storedSamples: {},
      unavailable: {},
    }
    expect(projectEvent({ kind: 'engine', state: rack })).toEqual({
      kind: 'engine',
      state: stripped,
    })
    expect(
      projectEngineResult({
        state: { ...(rack as object), voices: [] } as never,
        sample: {} as never,
      }),
    ).toEqual({ state: { ...stripped, voices: [] } })
  })

  it("strips a user preset's sample path from a preset listing", () => {
    const result = projectEngineResult({
      state: { samples: {}, storedSamples: {}, unavailable: {}, voices: [] } as never,
      presets: {
        engine: 'sampler',
        factory: [{ name: 'Init' }],
        user: [{ name: 'Mine', samplePath: '/Users/someone/kick.wav' }],
        current: { name: null, dirty: false },
      } as never,
    })
    expect(result.presets?.user).toEqual([{ name: 'Mine' }])
    expect(result.presets?.factory).toEqual([{ name: 'Init' }])
    expect(JSON.stringify(result)).not.toContain('/Users/')
  })

  it('carries the slices and a sample’s overview as the plain numbers they are (#132)', () => {
    const slices = { sampler: { points: [0, 0.25, 0.5], frames: 88_200 } }
    const event = projectEvent({
      kind: 'engine',
      state: {
        samples: {
          sampler: { name: 'break.wav', path: '/Users/someone/break.wav', peaks: [0.1, 0.9] },
        },
        storedSamples: {},
        slices,
        unavailable: {},
      } as never,
    })
    expect(event).toMatchObject({
      state: { slices, samples: { sampler: { name: 'break.wav', path: '', peaks: [0.1, 0.9] } } },
    })
    const result = projectEngineResult({
      state: { samples: {}, storedSamples: {}, slices, unavailable: {}, voices: [] } as never,
      presets: {
        engine: 'sampler',
        factory: [],
        user: [{ name: 'Kit', samplePath: '/Users/someone/break.wav', slices: slices.sampler }],
        current: { name: null, dirty: false },
      } as never,
    })
    expect(result.presets?.user).toEqual([{ name: 'Kit', slices: slices.sampler }])
    expect(JSON.stringify([event, result])).not.toContain('/Users/')
  })

  it("replaces why an engine can't sound: the reason may carry a path", () => {
    const event = projectEvent({
      kind: 'engine',
      state: {
        samples: {},
        storedSamples: {},
        unavailable: { sampler: 'no sample loaded: ENOENT /Users/someone/x.wav' },
      } as never,
    })
    expect(event).toMatchObject({ state: { unavailable: { sampler: UNAVAILABLE_ON_SURFACE } } })
    expect(JSON.stringify(event)).not.toContain('/Users/')
  })

  it('passes a params event as it is', () => {
    const event: IpcEvent = { kind: 'params', engine: 'fm', params: { index: 3 }, origin: 'ui' }
    expect(projectEvent(event)).toBe(event)
  })
})

describe('surface policy: snapshot', () => {
  it("carries no post log, eval'd code, storage path or device notice", () => {
    const snapshot = {
      seq: 9,
      state: { lastEval: 'x', booted: true },
      engine: {
        activeEngine: 'fm',
        samples: { sampler: { name: 'kick.wav', path: '/Users/someone/kick.wav' } },
        storedSamples: {
          sampler: { name: 'kick.wav', path: '/Users/someone/kick.wav' },
          granular: { name: 'a11wlk01.wav', path: null },
        },
        unavailable: {},
      },
      voices: [],
      sequencer: emptySeqSnapshot(),
      status: null,
      postLog: ['a', 'b'],
      storage: { kind: 'readOnly', detail: '/Users/someone/presets.json' },
      clock: { bpm: 120 },
      deviceNotice: { kind: 'degraded', detail: 'mic' },
    } as unknown as UiSnapshot
    expect(projectSnapshot(snapshot)).toEqual({
      seq: 9,
      state: { lastEval: null, booted: true },
      engine: {
        activeEngine: 'fm',
        samples: { sampler: { name: 'kick.wav', path: '' } },
        storedSamples: {
          sampler: { name: 'kick.wav', path: '' },
          granular: { name: 'a11wlk01.wav', path: null },
        },
        unavailable: {},
      },
      voices: [],
      sequencer: projectSeqSurface(emptySeqSnapshot()),
      status: null,
      postLog: [],
      storage: { kind: 'readOnly', detail: '' },
      clock: { bpm: 120 },
      deviceNotice: null,
    })
  })

  it('the mono check is the Mac’s: a surface may not call it (#188)', () => {
    expect(surfaceChannelRole('sc:masterMono')).toBe('mac')
  })
})

describe('surface policy: what crosses of the sequencer (#136)', () => {
  const full = {
    ...emptySeqSnapshot(),
    playing: true,
    current: 2,
    queued: 3,
    recordArmed: true,
    kept: 12,
    sets: ['Secret set'],
    mutes: { ...emptySeqSnapshot().mutes, drum: true },
  }

  it('carries the transport, the mutes and the slot summaries, never a step, a set name or record state', () => {
    const event = projectEvent({ kind: 'seq', sequencer: full })
    expect(event).toEqual({ kind: 'seq', sequencer: projectSeqSurface(full) })
    const sent = (event as { sequencer: Record<string, unknown> }).sequencer
    expect(sent).toMatchObject({ playing: true, current: 2, queued: 3 })
    expect(sent.mutes).toMatchObject({ drum: true })
    expect(sent.slots).toHaveLength(16)
    for (const hidden of [
      'pattern',
      'chain',
      'chainPosition',
      'sets',
      'recordArmed',
      'kept',
      'metronome',
    ]) {
      expect(sent, hidden).not.toHaveProperty(hidden)
    }
    expect(JSON.stringify(event)).not.toContain('Secret set')
  })
})

describe('surface policy: a sample notice', () => {
  it("replaces the Mac's text, which may carry the file's path", () => {
    const rack = {
      samples: {
        sampler: {
          name: 'a11wlk01.wav',
          path: '/Applications/SuperCollider.app/sounds/a11wlk01.wav',
          notice: "couldn't load the remembered sample (could not open /Users/someone/kick.wav)",
        },
        granular: { name: 'grain.wav', path: '/Users/someone/grain.wav' },
      },
      storedSamples: {},
      unavailable: {},
    }
    const projected = projectRack(rack as never) as typeof rack
    expect(projected.samples.sampler).toEqual({
      name: 'a11wlk01.wav',
      path: '',
      notice: SAMPLE_NOTICE_ON_SURFACE,
    })
    expect(projected.samples.granular).toEqual({ name: 'grain.wav', path: '' })
    expect(JSON.stringify(projected)).not.toContain('/Users/')
  })
})
