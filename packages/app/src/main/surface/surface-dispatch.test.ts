import { emptySeqSnapshot } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { SNAPSHOT_POST_LINES } from '../../shared/ipc-contract.js'
import { createSurfaceDispatch, type SurfaceHost, SurfaceRefusal } from './surface-dispatch.js'

/** What the rack knows of the sequencer: a surface must hear none of the step data, set names or record state. */
const SEQ = {
  ...emptySeqSnapshot(),
  playing: true,
  recordArmed: true,
  kept: 9,
  sets: ['Secret set'],
}

const rack = {
  activeEngine: 'subtractive',
  params: {},
  bend: 0,
  mod: 0,
  sustain: false,
  unavailable: {},
  presets: {},
  userPresets: {},
  samples: { sampler: { name: 'kick.wav', path: '/Users/me/kick.wav' } },
  storedSamples: {
    sampler: { name: 'kick.wav', path: '/Users/me/kick.wav' },
    other: { path: null },
  },
}
const appState = { lastEval: { code: '"secret".postln', at: 1 }, booted: true }

function makeHost() {
  return {
    stopAll: vi.fn(async () => {}),
    setVolume: vi.fn(),
    getState: vi.fn(() => appState),
    engine: vi.fn(async (cmd: unknown, _origin: string) => ({
      ran: cmd,
      state: rack,
      sample: { name: 'x' },
    })),
    snapshot: vi.fn((_lines: number) => ({
      state: appState,
      engine: rack,
      voices: [],
      sequencer: SEQ,
      status: null,
      postLog: ['eval printed a secret'],
      storage: { kind: 'readOnly', detail: '/Users/me/state.json' },
      clock: {},
      deviceNotice: { kind: 'something' },
    })),
    setClock: vi.fn((patch: unknown) => ({ set: patch })),
    setArp: vi.fn((patch: unknown) => ({ arp: patch })),
    perform: vi.fn((engine?: string) => ({ got: engine ?? 'active' })),
    setPerform: vi.fn((set: unknown) => ({ set })),
    mix: vi.fn((request: unknown) => ({ mix: request })),
    mod: vi.fn((request: unknown) => ({ mod: request })),
    seq: vi.fn(async (_request: unknown) => ({
      ...SEQ,
      position: { bar: 2 },
      read: { pattern: 'x' },
    })),
    tapClock: vi.fn(() => ({ tapped: true })),
  }
}

function setup() {
  const host = makeHost()
  const dispatch = createSurfaceDispatch(host as unknown as SurfaceHost, () => 77)
  const calls = () => Object.values(host).reduce((n, fn) => n + fn.mock.calls.length, 0)
  return { host, dispatch, calls }
}

describe('surface dispatch: refusals', () => {
  it.each([
    'sc:eval',
    'sc:boot',
    'sc:quit',
    'sc:record',
    'sc:postLog',
    'sc:setSettings',
    'sc:getSettings',
    'sc:pickSample',
    'sc:scope',
    'sc:clockHandshake',
    'sc:clockFollow',
    'sc:listAudioOutputs',
    'sc:useDefaultOutputOnce',
    'sc:dismissDeviceNotice',
    'constructor',
    '__proto__',
    'toString',
    'sc:nonsense',
    '',
    42,
    null,
    undefined,
    { toString: () => 'sc:stopAll' },
    ['sc:stopAll'],
  ])('refuses %s without calling the host', async (channel) => {
    const { dispatch, calls } = setup()
    await expect(dispatch(channel, [{ code: '1' }])).rejects.toBeInstanceOf(SurfaceRefusal)
    expect(calls()).toBe(0)
  })

  it('names what it refused, in the message that goes back', async () => {
    const { dispatch } = setup()
    await expect(dispatch('sc:eval', [])).rejects.toThrow('sc:eval is not available')
  })

  it.each([
    ['noteOn', { op: 'noteOn', note: 60, velocity: 100, source: 'surface' }],
    ['noteOff', { op: 'noteOff', note: 60, source: 'surface' }],
    ['releaseSource', { op: 'releaseSource', source: 'surface' }],
    ['sustain', { op: 'sustain', on: true }],
    ['allNotesOff', { op: 'allNotesOff' }],
    ['bend', { op: 'bend', value: 0.5 }],
    ['loadSample', { op: 'loadSample', engine: 'sampler', path: '/etc/passwd' }],
    ['learn', { op: 'learn', target: null }],
    ['cc', { op: 'cc', channel: 1, controller: 20, value: 5 }],
    ['playNotes', { op: 'playNotes', notes: [{ note: 60, start: 0, duration: 1 }] }],
    ['presets delete', { op: 'presets', action: 'delete', name: 'x' }],
  ])('sc:engine %s rejects and never reaches host.engine', async (_label, cmd) => {
    const { dispatch, host, calls } = setup()
    await expect(dispatch('sc:engine', [cmd])).rejects.toBeInstanceOf(SurfaceRefusal)
    expect(host.engine).not.toHaveBeenCalled()
    expect(calls()).toBe(0)
  })

  it('rejects an engine command that fails the schema, without the host', async () => {
    const { dispatch, calls } = setup()
    for (const bad of [
      undefined,
      null,
      'setParams',
      { op: 'setParams' },
      { op: 'setParams', params: { Bad: 1 } },
      { op: 'setParams', params: { cutoff: 'x' } },
      { op: 'setParams', params: {}, extra: 1 },
      { op: 'select', engine: 'nonexistent' },
      { op: 'mod', value: 5 },
      { op: 'presets', action: 'save' },
      { op: 'presets', action: 'bogus' },
    ]) {
      const result = await dispatch('sc:engine', [bad]).then(
        () => 'resolved',
        (err: unknown) => err,
      )
      expect(result).not.toBe('resolved')
      expect(result).not.toBeInstanceOf(SurfaceRefusal)
    }
    expect(calls()).toBe(0)
  })

  it('reads the role from the parsed command: a prototype-ish op never passes', async () => {
    const { dispatch, calls } = setup()
    await expect(dispatch('sc:engine', [{ op: '__proto__' }])).rejects.toBeDefined()
    await expect(dispatch('sc:engine', [{ op: 'constructor' }])).rejects.toBeDefined()
    expect(calls()).toBe(0)
  })
})

describe('surface dispatch: allowed engine commands', () => {
  it.each([
    ['setParams', { op: 'setParams', params: { cutoff: 0.5 } }],
    ['select', { op: 'select', engine: 'fm' }],
    ['mod wheel', { op: 'mod', value: 0.25 }],
    ['presets save', { op: 'presets', action: 'save', name: 'mine' }],
    ['presets load', { op: 'presets', action: 'load', name: 'mine' }],
    ['presets list', { op: 'presets', action: 'list' }],
    ['presets init', { op: 'presets', action: 'init' }],
    ['list', { op: 'list' }],
  ])('%s calls host.engine(parsed, "surface")', async (_label, cmd) => {
    const { dispatch, host } = setup()
    await dispatch('sc:engine', [cmd])
    expect(host.engine).toHaveBeenCalledOnce()
    expect(host.engine).toHaveBeenCalledWith(expect.objectContaining(cmd), 'surface')
  })

  it('projects the result: no sample record, no sample paths', async () => {
    const { dispatch } = setup()
    const result = (await dispatch('sc:engine', [{ op: 'list' }])) as Record<string, unknown>
    expect(result).not.toHaveProperty('sample')
    expect(JSON.stringify(result)).not.toContain('/Users/me')
  })
})

describe('surface dispatch: state and snapshot', () => {
  it('sc:getState strips lastEval', async () => {
    const { dispatch, host } = setup()
    const state = (await dispatch('sc:getState', [])) as Record<string, unknown>
    expect(state.lastEval).toBeNull()
    expect(state.booted).toBe(true)
    expect(appState.lastEval).not.toBeNull()
    expect(host.getState).toHaveBeenCalledOnce()
  })

  it('sc:getSnapshot takes seq from the callback and projects everything private away', async () => {
    const { dispatch, host } = setup()
    // biome-ignore lint/suspicious/noExplicitAny: a test reads nested fields of an unknown reply
    const snap = (await dispatch('sc:getSnapshot', [])) as Record<string, any>
    expect(host.snapshot).toHaveBeenCalledWith(SNAPSHOT_POST_LINES)
    expect(snap.seq).toBe(77)
    expect(snap.postLog).toEqual([])
    expect(snap.state.lastEval).toBeNull()
    expect(snap.deviceNotice).toBeNull()
    expect(snap.storage).toEqual({ kind: 'readOnly', detail: '' })
    expect(snap.engine.samples.sampler).toEqual({ name: 'kick.wav', path: '' })
    expect(snap.engine.storedSamples.sampler.path).toBe('')
    expect(snap.engine.storedSamples.other.path).toBeNull()
    expect(JSON.stringify(snap)).not.toContain('/Users/me')
    expect(JSON.stringify(snap)).not.toContain('secret')
  })

  it('reads seq in the same step as the snapshot', async () => {
    const order: string[] = []
    const host = makeHost()
    host.snapshot.mockImplementation((_n: number) => {
      order.push('snapshot')
      return makeHost().snapshot(0)
    })
    const dispatch = createSurfaceDispatch(host as unknown as SurfaceHost, () => {
      order.push('seq')
      return 1
    })
    await dispatch('sc:getSnapshot', [])
    expect(order).toEqual(['seq', 'snapshot'])
  })
})

describe('surface dispatch: setVolume, stopAll, clock, arp, perform, mix, mod', () => {
  it('sc:setVolume passes a valid dB and rejects NaN, 99 and junk', async () => {
    const { dispatch, host } = setup()
    await dispatch('sc:setVolume', [-12])
    expect(host.setVolume).toHaveBeenCalledWith(-12)
    host.setVolume.mockClear()
    for (const bad of [Number.NaN, 99, -100, '3', null, undefined, Number.POSITIVE_INFINITY]) {
      await expect(dispatch('sc:setVolume', [bad])).rejects.toBeDefined()
    }
    expect(host.setVolume).not.toHaveBeenCalled()
  })

  it('sc:stopAll and sc:tapClock reach the host', async () => {
    const { dispatch, host } = setup()
    await dispatch('sc:stopAll', [])
    await dispatch('sc:tapClock', [])
    expect(host.stopAll).toHaveBeenCalledOnce()
    expect(host.tapClock).toHaveBeenCalledOnce()
  })

  it('sc:setClock takes a valid patch and rejects the rest', async () => {
    const { dispatch, host } = setup()
    await dispatch('sc:setClock', [{ bpm: 120 }])
    expect(host.setClock).toHaveBeenCalledWith({ bpm: 120 })
    host.setClock.mockClear()
    for (const bad of [
      {},
      { bpm: 5 },
      { bpm: 1000 },
      { source: 'wifi' },
      { bpm: 120, x: 1 },
      'x',
    ]) {
      await expect(dispatch('sc:setClock', [bad])).rejects.toBeDefined()
    }
    expect(host.setClock).not.toHaveBeenCalled()
  })

  it('sc:setArp takes a valid patch and rejects unknown fields and bad values', async () => {
    const { dispatch, host } = setup()
    await dispatch('sc:setArp', [{ on: true, octaves: 2 }])
    expect(host.setArp).toHaveBeenCalledWith({ on: true, octaves: 2 })
    host.setArp.mockClear()
    for (const bad of [{ on: 'yes' }, { octaves: 99 }, { evil: 1 }, { division: 'nope' }]) {
      await expect(dispatch('sc:setArp', [bad])).rejects.toBeDefined()
    }
    expect(host.setArp).not.toHaveBeenCalled()
  })

  it('sc:setArp carries the arp pattern from a surface, and rejects a bad row (#135)', async () => {
    const { dispatch, host } = setup()
    const pattern = [
      { kind: 'play', accent: true },
      { kind: 'tie', accent: false },
    ]
    await dispatch('sc:setArp', [{ pattern }])
    expect(host.setArp).toHaveBeenCalledWith({ pattern })
    host.setArp.mockClear()
    for (const bad of [
      Array.from({ length: 17 }, () => ({ kind: 'rest', accent: false })),
      [{ kind: 'eval', accent: false }],
      [{ kind: 'play', accent: false, path: '/etc/passwd' }],
    ]) {
      await expect(dispatch('sc:setArp', [{ pattern: bad }])).rejects.toBeDefined()
    }
    expect(host.setArp).not.toHaveBeenCalled()
  })

  it('sc:perform get goes to host.perform, set to host.setPerform without the action', async () => {
    const { dispatch, host } = setup()
    await dispatch('sc:perform', [{ action: 'get', engine: 'fm' }])
    expect(host.perform).toHaveBeenCalledWith('fm')
    await dispatch('sc:perform', [{ action: 'set', transpose: 2 }])
    expect(host.setPerform).toHaveBeenCalledWith({ transpose: 2 })
    host.perform.mockClear()
    host.setPerform.mockClear()
    for (const bad of [
      { action: 'set' },
      { action: 'set', transpose: 999 },
      { action: 'get', evil: 1 },
      { action: 'nuke' },
      undefined,
    ]) {
      await expect(dispatch('sc:perform', [bad])).rejects.toBeDefined()
    }
    expect(host.perform).not.toHaveBeenCalled()
    expect(host.setPerform).not.toHaveBeenCalled()
  })

  it('sc:mix and sc:mod pass a valid request and reject invalid ones', async () => {
    const { dispatch, host } = setup()
    await dispatch('sc:mix', [{ action: 'get' }])
    await dispatch('sc:mod', [{ action: 'get' }])
    expect(host.mix).toHaveBeenCalledWith({ action: 'get' })
    expect(host.mod).toHaveBeenCalledWith({ action: 'get' })
    host.mix.mockClear()
    host.mod.mockClear()
    for (const bad of [{ action: 'wipe' }, { action: 'get', extra: 1 }, {}, null, 'get']) {
      await expect(dispatch('sc:mix', [bad])).rejects.toBeDefined()
      await expect(dispatch('sc:mod', [bad])).rejects.toBeDefined()
    }
    expect(host.mix).not.toHaveBeenCalled()
    expect(host.mod).not.toHaveBeenCalled()
  })

  it('sc:seq passes the transport and the mutes and answers the surface projection only (#136)', async () => {
    const { dispatch, host } = setup()
    const request = { transport: { queue: 2 }, mutes: { drum: true } }
    const answer = await dispatch('sc:seq', [request])
    // Told it is a surface's: the sets file is never read for it.
    expect(host.seq).toHaveBeenCalledWith(request, 'surface')
    expect(answer).toMatchObject({ playing: true })
    for (const hidden of [
      'pattern',
      'chain',
      'chainPosition',
      'sets',
      'recordArmed',
      'kept',
      'position',
      'read',
    ]) {
      expect(answer, hidden).not.toHaveProperty(hidden)
    }
    expect(JSON.stringify(answer)).not.toContain('Secret set')
    await dispatch('sc:seq', [{}])
    expect(host.seq).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['steps', { steps: [{ op: 'clearStep', engine: 'drum', index: 0 }] }],
    ['chain', { chain: { loop: true } }],
    ['record', { record: true }],
    ['keep', { keep: true }],
    ['metronome', { metronome: { on: true } }],
    ['set', { set: { save: 'x' } }],
    ['pattern', { pattern: 1 }],
  ])('sc:seq refuses a request naming %s whole, even beside an allowed part', async (part, mac) => {
    const { dispatch, host } = setup()
    await expect(dispatch('sc:seq', [mac])).rejects.toBeInstanceOf(SurfaceRefusal)
    await expect(dispatch('sc:seq', [{ transport: { play: true }, ...mac }])).rejects.toThrow(
      new RegExp(part),
    )
    expect(host.seq).not.toHaveBeenCalled()
  })

  it('sc:seq rejects an invalid request before the host', async () => {
    const { dispatch, host } = setup()
    for (const bad of [null, 'play', { transport: {} }, { holdStep: true }]) {
      await expect(dispatch('sc:seq', [bad])).rejects.toBeDefined()
    }
    expect(host.seq).not.toHaveBeenCalled()
  })

  it('sc:mix refuses a set that carries delta listen, whole, before the host (#174)', async () => {
    const { dispatch, host } = setup()
    await expect(
      dispatch('sc:mix', [
        { action: 'set', strips: { fm: { levelDb: -6 } }, delta: { engine: 'fm', slot: 0 } },
      ]),
    ).rejects.toThrow(/delta/)
    await expect(dispatch('sc:mix', [{ action: 'set', delta: null }])).rejects.toThrow(/delta/)
    expect(host.mix).not.toHaveBeenCalled()
    await dispatch('sc:mix', [
      { action: 'set', inserts: { fm: [{ slot: 0, type: 'drive', params: { mix: 0.5 } }] } },
    ])
    expect(host.mix).toHaveBeenCalledTimes(1)
  })

  it('a call with no args at all is an error from the schema, not a crash', async () => {
    const { dispatch, host } = setup()
    await expect(dispatch('sc:mix', [])).rejects.toBeDefined()
    expect(host.mix).not.toHaveBeenCalled()
  })
})
