import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { EngineRack, type EngineResult, type PerformanceClock } from '@usyn/sc-core'
import {
  DEFAULT_MASTER_SECTION,
  DEFAULT_MODULATION,
  DEFAULT_PERFORMANCE,
  DEFAULT_RETURNS,
  DEFAULT_STRIP,
  defaultMixState,
  type EngineCommandInput,
} from '@usyn/sc-core/engines'
import {
  type ClockParams,
  clockStatus,
  type MixParams,
  type ModParams,
  type PerformParams,
  type SeqParams,
} from '@usyn/sc-core/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Backend, EngineBackend } from './backend.js'
import type { BackendManager } from './backend-manager.js'
import { paramBatches, phraseFrom } from './synth-tools.js'
import { registerTools } from './tools.js'

/**
 * The tools over a real MCP client, against a fake manager whose engine side
 * is a real EngineRack (in-memory store, SC off) — plays and sample loads,
 * which need SC, answer from a stub instead.
 */
let rack: EngineRack
let backend: EngineBackend & {
  engine: ReturnType<typeof vi.fn>
  boot: ReturnType<typeof vi.fn>
  perform: ReturnType<typeof vi.fn>
  clock: ReturnType<typeof vi.fn>
  mix: ReturnType<typeof vi.fn>
  mod: ReturnType<typeof vi.fn>
  seq: ReturnType<typeof vi.fn>
}
let manager: {
  engineBackend: ReturnType<typeof vi.fn>
  resolve: ReturnType<typeof vi.fn>
}
let client: Client
/** Each play's engine params, as they were when it played. */
let heard: Record<string, number>[]
/** What the app answers app_set_params with. */
let appBackend: Partial<Backend> | null

beforeEach(async () => {
  rack = new EngineRack()
  heard = []
  backend = {
    mode: 'headless',
    boot: vi.fn(async () => {}),
    engine: vi.fn(async (cmd: EngineCommandInput): Promise<EngineResult> => {
      if (cmd.op === 'playNotes') {
        const engine = rack.activeEngine
        heard.push({ ...rack.snapshot().params[engine] })
        // A capture comes back analyzed; only the fields the tools read.
        const analysis = { peakDb: -6, rmsDb: -20, silent: false, spectrum: { centroidHz: 900 } }
        const recording = { path: `/captures/${heard.length}.wav`, seconds: 1, analysis }
        return {
          state: rack.snapshot(),
          played: {
            engine,
            notes: cmd.notes.length,
            seconds: 1,
            ...(cmd.capture ? { recording } : {}),
          },
        } as EngineResult
      }
      if (cmd.op === 'loadSample') {
        return {
          state: rack.snapshot(),
          sample: { name: 'x.wav', path: cmd.path, peaks: [0.5, 0.25] } as EngineResult['sample'],
        }
      }
      return rack.execute(cmd)
    }),
    perform: vi.fn(async (params: PerformParams) => rack.perform(params)),
    clock: vi.fn(async (params: ClockParams) => {
      const clock = rack.clock as PerformanceClock
      if (params.action === 'tap') return clockStatus(clock.tap())
      if (params.action === 'set') {
        const { action: _set, ...patch } = params
        return clockStatus(clock.set(patch))
      }
      return clockStatus(clock.state())
    }),
    mix: vi.fn(async (params: MixParams) => rack.mix(params)),
    mod: vi.fn(async (params: ModParams) => rack.modulate(params)),
    seq: vi.fn(async (params: SeqParams) => rack.seq(params)),
  }
  appBackend = null
  manager = {
    engineBackend: vi.fn(async () => backend),
    resolve: vi.fn(async () => appBackend),
  }
  const server = new McpServer({ name: 'usyn-test', version: '0.0.0' })
  registerTools(server, manager as unknown as BackendManager)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  client = new Client({ name: 'usyn-synth-test', version: '0.0.0' })
  await client.connect(clientTransport)
})

afterEach(async () => {
  await client.close()
  rack.dispose()
})

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
  // SDK schema rejections are plain "MCP error …" text, not JSON.
  const payload = text.startsWith('{') ? JSON.parse(text) : undefined
  return { isError: result.isError === true, payload, text }
}

const commands = () => backend.engine.mock.calls.map(([cmd]) => cmd as EngineCommandInput)

describe('synth_seq (#136)', () => {
  const KICK = { note: 36, velocity: 110, gate: 0.5 }

  it('lists with a schema a client can read, and one four-on-the-floor example in its text', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'synth_seq')
    expect(tool?.inputSchema.type).toBe('object')
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(
      [
        'chain',
        'keep',
        'metronome',
        'mutes',
        'pattern',
        'record',
        'set',
        'steps',
        'transport',
      ].sort(),
    )
    expect(tool?.description).toMatch(/four on the floor/i)
    expect(tool?.description).toContain('"note":36')
    expect((tool?.description ?? '').length).toBeLessThan(3_500)
  })

  it('with no arguments answers the state, position included, and changes nothing', async () => {
    const { payload, isError } = await call('synth_seq')
    expect(isError).toBe(false)
    expect(payload).toMatchObject({
      mode: 'headless',
      playing: false,
      current: 0,
      queued: null,
      position: null,
    })
    expect(payload.slots).toHaveLength(16)
    expect(backend.seq).toHaveBeenCalledWith({})
    // A read boots nothing.
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: false })
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('writes the four on the floor and mutes a track, answering with the state after', async () => {
    const { payload, isError } = await call('synth_seq', {
      steps: [0, 4, 8, 12].map((index) => ({ op: 'step', engine: 'drum', index, notes: [KICK] })),
      mutes: { fm: true },
    })
    expect(isError).toBe(false)
    expect(payload.slots[0]).toEqual({ empty: false, bars: 1 })
    expect(payload.mutes.fm).toBe(true)
    expect(payload.pattern.tracks.drum.steps[8].notes).toEqual([KICK])
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('a play boots SC first; nothing else does', async () => {
    await call('synth_seq', { transport: { play: true } })
    expect(manager.engineBackend).toHaveBeenLastCalledWith({ ensure: true })
    expect(backend.boot).toHaveBeenCalledOnce()
    backend.boot.mockClear()
    await call('synth_seq', { transport: { stop: true } })
    expect(manager.engineBackend).toHaveBeenLastCalledWith({ ensure: false })
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown part', { holdStep: true }],
    ['play and stop together', { transport: { play: true, stop: true } }],
    ['a step edit with nothing to set', { steps: [{ op: 'step', engine: 'drum', index: 0 }] }],
    [
      'a note past 127',
      { steps: [{ op: 'step', engine: 'drum', index: 0, notes: [{ ...KICK, note: 130 }] }] },
    ],
  ])('refuses %s before the backend sees it', async (_what, args) => {
    const { isError } = await call('synth_seq', args)
    expect(isError).toBe(true)
    expect(backend.seq).not.toHaveBeenCalled()
  })
})

describe('the tool list', () => {
  it('has every sc_*, app_*, synth_* and bench_* tool', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        'app_get_state',
        'app_set_params',
        'bench_capture',
        'bench_edit',
        'bench_levels',
        'bench_state',
        'sc_analyze_wav',
        'sc_boot',
        'sc_eval',
        'sc_play_and_capture',
        'sc_post_log',
        'sc_quit',
        'sc_record',
        'sc_set_volume',
        'sc_status',
        'sc_stop_all',
        'synth_clock',
        'synth_list_engines',
        'synth_load_sample',
        'synth_mix',
        'synth_mod',
        'synth_note',
        'synth_perform',
        'synth_play_notes',
        'synth_presets',
        'synth_randomize',
        'synth_select_engine',
        'synth_seq',
        'synth_set_params',
        'synth_variations',
      ].sort(),
    )
  })

  it('app_set_params documents namespaced engine params', async () => {
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'app_set_params')
    expect(tool?.description).toMatch(/<engine>\.<param>/)
    expect(tool?.description).not.toMatch(/Phase 1/)
  })
})

describe('synth_list_engines', () => {
  it('describes every engine with current values, and never boots', async () => {
    rack.setParams({ index: 7 }, 'fm')
    const { payload } = await call('synth_list_engines')
    expect(payload.activeEngine).toBe('subtractive')
    expect(payload.engines.map((e: { id: string }) => e.id)).toEqual([
      'subtractive',
      'fm',
      'wavetable',
      'additive',
      'sampler',
      'granular',
      'physical',
      'vowel',
      'drum',
      'organ',
      'fm4',
    ])
    const fm = payload.engines[1]
    expect(fm.active).toBe(false)
    expect(fm.factoryPresets).toEqual(['E-Piano', 'Bell', 'Growl Bass'])
    expect(fm.params.find((p: { id: string }) => p.id === 'index')).toMatchObject({
      min: 0,
      max: 20,
      default: 2,
      value: 7,
    })
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: false })
    expect(backend.boot).not.toHaveBeenCalled()
  })
})

describe('synth_select_engine', () => {
  it('switches the active engine and returns that engine only', async () => {
    const { payload } = await call('synth_select_engine', { engine: 'fm' })
    expect(rack.activeEngine).toBe('fm')
    expect(payload).toMatchObject({ mode: 'headless', activeEngine: 'fm', engine: 'fm' })
    expect(payload.params.index).toBe(2)
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('refuses an unknown engine', async () => {
    const { isError } = await call('synth_select_engine', { engine: 'theremin' })
    expect(isError).toBe(true)
    expect(rack.activeEngine).toBe('subtractive')
  })
})

describe('synth_set_params', () => {
  it('sets namespaced params on their engines and returns the stored, clamped values', async () => {
    const { payload } = await call('synth_set_params', {
      params: { 'fm.index': 25, 'subtractive.cutoff': 800 },
    })
    expect(payload.applied).toEqual({ 'fm.index': 20, 'subtractive.cutoff': 800 })
    expect(rack.snapshot().params.fm.index).toBe(20)
    expect(rack.activeEngine).toBe('subtractive') // setting a param never switches
  })

  it('puts bare ids on `engine`, else on the active engine', async () => {
    await call('synth_set_params', { engine: 'fm', params: { ratio: 3 } })
    expect(rack.snapshot().params.fm.ratio).toBe(3)
    const { payload } = await call('synth_set_params', { params: { cutoff: 500 } })
    expect(payload.applied).toEqual({ 'subtractive.cutoff': 500 })
  })

  it('one bad key changes nothing', async () => {
    const before = rack.snapshot().params
    for (const params of [
      { 'fm.index': 3, 'fm.nope': 1 },
      { 'fm.index': 3, 'theremin.pitch': 1 },
      { 'fm.index': 3, nope: 1 },
    ]) {
      const { isError, text } = await call('synth_set_params', { params })
      expect(isError, JSON.stringify(params)).toBe(true)
      expect(text).toMatch(/unknown param/)
    }
    expect(rack.snapshot().params).toEqual(before)
    expect(commands().filter((cmd) => cmd.op === 'setParams')).toEqual([])
  })

  it('refuses an empty set', async () => {
    expect((await call('synth_set_params', { params: {} })).isError).toBe(true)
  })
})

describe('synth_play_notes', () => {
  it('parses note names, chains starts into a melody, boots SC first', async () => {
    const { payload } = await call('synth_play_notes', {
      notes: [{ note: 'C4' }, { note: 'E4', duration: 0.25 }, { note: 67, start: 2, velocity: 50 }],
      capture: true,
    })
    expect(backend.boot).toHaveBeenCalledOnce()
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: true })
    expect(commands()).toEqual([
      {
        op: 'playNotes',
        capture: true,
        notes: [
          { note: 60, velocity: 100, start: 0, duration: 0.5 },
          { note: 64, velocity: 100, start: 0.5, duration: 0.25 },
          { note: 67, velocity: 50, start: 2, duration: 0.5 },
        ],
      },
    ])
    expect(payload).toMatchObject({ mode: 'headless', engine: 'subtractive', notes: 3 })
  })

  it('selects `engine` first, then plays on it', async () => {
    await call('synth_play_notes', { engine: 'physical', notes: [{ note: 'A3' }] })
    expect(commands().map((cmd) => cmd.op)).toEqual(['select', 'playNotes'])
    expect(rack.activeEngine).toBe('physical')
  })

  it('a bad phrase boots nothing and switches nothing', async () => {
    for (const notes of [
      [{ note: 'H2' }],
      [{ note: 'G#9' }],
      [{ note: 'C4', start: 29.9, duration: 0.5 }], // ends past 30 s
    ]) {
      const { isError } = await call('synth_play_notes', { engine: 'fm', notes })
      expect(isError, JSON.stringify(notes)).toBe(true)
    }
    expect(backend.boot).not.toHaveBeenCalled()
    expect(commands()).toEqual([])
    expect(rack.activeEngine).toBe('subtractive')
  })
})

describe('synth_load_sample', () => {
  it('boots SC and hands the path to the rack’s loader', async () => {
    const { payload } = await call('synth_load_sample', {
      path: '/Users/someone/kick.wav',
      engine: 'sampler',
    })
    expect(backend.boot).toHaveBeenCalledOnce()
    expect(commands()).toEqual([
      { op: 'loadSample', path: '/Users/someone/kick.wav', engine: 'sampler' },
    ])
    expect(payload).toMatchObject({ engine: 'sampler', sample: { name: 'x.wav' } })
  })

  it('answers with the sample’s facts, not the waveform the window draws (#132)', async () => {
    const { payload } = await call('synth_load_sample', {
      path: '/Users/someone/kick.wav',
      engine: 'sampler',
    })
    expect((payload as { sample: object }).sample).toEqual({
      name: 'x.wav',
      path: '/Users/someone/kick.wav',
    })
  })

  it('path null goes back to SuperCollider’s bundled default sample (#31)', async () => {
    const { payload, isError } = await call('synth_load_sample', { path: null, engine: 'sampler' })
    expect(isError).toBeFalsy()
    expect(commands()).toEqual([{ op: 'loadSample', path: null, engine: 'sampler' }])
    expect(payload).toMatchObject({ engine: 'sampler' })
    const { tools } = await client.listTools()
    expect(tools.find((t) => t.name === 'synth_load_sample')?.description).toMatch(
      /null.*default sample/,
    )
  })

  const booted = () =>
    manager.engineBackend.mock.calls.some(([opts]) => (opts as { ensure: boolean }).ensure)

  it('refuses a relative path before booting SC', async () => {
    const { isError, text } = await call('synth_load_sample', {
      path: 'kick.wav',
      engine: 'sampler',
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/absolute/)
    expect(backend.boot).not.toHaveBeenCalled()
    expect(booted()).toBe(false)
    expect(commands()).toEqual([])
  })

  it('refuses an engine that plays no samples before booting SC', async () => {
    const { isError, text } = await call('synth_load_sample', {
      path: '/Users/someone/kick.wav',
      engine: 'fm',
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/does not play samples/)
    expect(backend.boot).not.toHaveBeenCalled()
    expect(booted()).toBe(false)
    expect(commands()).toEqual([])
  })

  it('with no engine, checks the active one before booting, then loads into that one by name', async () => {
    const refused = await call('synth_load_sample', { path: '/Users/someone/kick.wav' })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/'subtractive' does not play samples/)
    expect(backend.boot).not.toHaveBeenCalled()
    expect(booted()).toBe(false)

    rack.select('granular')
    backend.engine.mockClear()
    const { payload } = await call('synth_load_sample', { path: '/Users/someone/kick.wav' })
    expect(backend.boot).toHaveBeenCalledOnce()
    expect(commands()).toEqual([
      { op: 'list' },
      { op: 'loadSample', path: '/Users/someone/kick.wav', engine: 'granular' },
    ])
    expect(payload).toMatchObject({ engine: 'granular' })
  })
})

describe('top-level tool inputs are strict', () => {
  it('synth_mix puts inserts on a return and on the master, and a modulation can target them (#190)', async () => {
    const { tools } = await client.listTools()
    expect(tools.find((t) => t.name === 'synth_mix')?.description).toMatch(
      /of master, on the whole mix before the master section/,
    )
    const { payload, isError } = await call('synth_mix', {
      action: 'set',
      inserts: {
        master: [{ slot: 0, type: 'drive', params: { driveDb: 6 } }],
        reverb: [{ slot: 3, type: 'eq' }],
      },
      moves: { master: [{ from: 0, to: 1 }] },
    })
    expect(isError).toBe(false)
    expect(
      payload.inserts.master.map((slot: { type: string } | null) => slot?.type ?? null),
    ).toEqual([null, 'drive', null, null])
    expect(payload.inserts.reverb[3].type).toBe('eq')
    // The engines' chains are as they were.
    expect(payload.inserts.fm).toHaveLength(4)
    const mod = await call('synth_mod', {
      action: 'set',
      assign: [
        {
          source: { kind: 'macro', index: 0 },
          target: { kind: 'insert', engine: 'master', slot: 1, param: 'driveDb' },
          depth: 0.5,
        },
      ],
    })
    expect(mod.isError).toBe(false)
    const bad = await call('synth_mix', {
      action: 'set',
      inserts: { tape: [{ slot: 0, type: 'drive' }] },
    })
    expect(bad.isError).toBe(true)
    await call('synth_mix', {
      action: 'set',
      inserts: { master: [{ slot: 1, clear: true }], reverb: [{ slot: 3, clear: true }] },
    })
  })

  it('synth_mix sets a strip’s drive send and the drive return; a modulation can target the send (#189)', async () => {
    const { payload, isError } = await call('synth_mix', {
      action: 'set',
      strips: { fm: { sendDrive: 0.5 } },
      returns: { drive: { driveDb: 30, levelDb: -6 } },
    })
    expect(isError).toBe(false)
    expect(payload.strips.fm.sendDrive).toBe(0.5)
    expect(payload.returns.drive).toEqual({ driveDb: 30, levelDb: -6 })
    expect(
      (await call('synth_mix', { action: 'set', returns: { drive: { driveDb: 99 } } })).isError,
    ).toBe(true)
    const mod = await call('synth_mod', {
      action: 'set',
      assign: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'strip', engine: 'fm', control: 'sendDrive' },
          depth: 0.5,
        },
      ],
    })
    expect(mod.isError).toBe(false)
    await call('synth_mod', {
      action: 'set',
      unassign: [{ target: { kind: 'strip', engine: 'fm', control: 'sendDrive' } }],
    })
    await call('synth_mix', {
      action: 'set',
      strips: { fm: { sendDrive: 0 } },
      returns: { drive: { driveDb: 18, levelDb: 0 } },
    })
  })

  it('synth_mix sets the reverb’s duck, 0 to 1 (#187)', async () => {
    const { payload, isError } = await call('synth_mix', {
      action: 'set',
      returns: { reverb: { duck: 0.6 } },
    })
    expect(isError).toBe(false)
    expect(payload.returns.reverb.duck).toBe(0.6)
    const bad = await call('synth_mix', { action: 'set', returns: { reverb: { duck: 1.5 } } })
    expect(bad.isError).toBe(true)
    await call('synth_mix', { action: 'set', returns: { reverb: { duck: 0 } } })
  })

  it('synth_mix freezes and brakes the delay return; the tool text says the brake is held and never stored (#185, #186)', async () => {
    const { tools } = await client.listTools()
    const schema = JSON.stringify(tools.find((t) => t.name === 'synth_mix')?.inputSchema ?? {})
    expect(schema).toMatch(/hold the loop as it is/)
    expect(schema).toMatch(/never stored: always set it false after/)
    const frozen = await call('synth_mix', {
      action: 'set',
      returns: { delay: { freeze: true, brake: true } },
    })
    expect(frozen.isError).toBe(false)
    expect(frozen.payload.returns.delay).toMatchObject({ freeze: true, brake: true })
    const released = await call('synth_mix', {
      action: 'set',
      returns: { delay: { freeze: false, brake: false } },
    })
    expect(released.payload.returns.delay).toMatchObject({ freeze: false, brake: false })
    const bad = await call('synth_mix', { action: 'set', returns: { delay: { freeze: 1 } } })
    expect(bad.isError).toBe(true)
  })

  it.each([
    ['synth_select_engine', { engine: 'fm', engin: 'fm' }, 'engin'],
    ['synth_set_params', { params: { 'fm.index': 4 }, enigne: 'fm' }, 'enigne'],
    ['synth_play_notes', { notes: [{ note: 'C4' }], captrue: true }, 'captrue'],
    ['synth_load_sample', { path: '/Users/someone/kick.wav', engnie: 'sampler' }, 'engnie'],
    ['synth_presets', { action: 'list', engien: 'fm' }, 'engien'],
    ['synth_randomize', { mode: 'mutate', sede: 3 }, 'sede'],
    ['synth_variations', { mode: 'mutate', notes: [{ note: 'C4' }], cuont: 3 }, 'cuont'],
    ['synth_list_engines', { verbose: true }, 'verbose'],
    ['synth_mix', { action: 'get', engine: 'fm' }, 'engine'],
    ['synth_mod', { action: 'set', macro: [{ index: 0, value: 1 }] }, 'macro'],
  ])('%s refuses an unknown key instead of ignoring it', async (tool, args, key) => {
    const { isError, text } = await call(tool, args)
    expect(isError).toBe(true)
    expect(text).toContain(key)
    expect(backend.engine).not.toHaveBeenCalled()
    expect(backend.boot).not.toHaveBeenCalled()
  })
})

describe('synth_randomize (#142)', () => {
  it('rolls the engine with SC off: the seed repeats the roll, back undoes it, locks hold', async () => {
    const before = rack.snapshot().params.fm
    const one = await call('synth_randomize', { mode: 'randomize', engine: 'fm', seed: 5 })
    expect(one.isError).toBeFalsy()
    expect(one.payload).toMatchObject({
      engine: 'fm',
      rolled: 'randomize',
      seed: 5,
      canGoBack: true,
    })
    expect(Object.keys(one.payload.moved).length).toBeGreaterThan(2)
    expect(one.payload.params).toMatchObject(one.payload.moved)
    expect(one.payload.params.attack).toBe(before.attack) // the envelope is locked by default
    expect(backend.boot).not.toHaveBeenCalled()

    const back = await call('synth_randomize', { mode: 'back', engine: 'fm' })
    expect(back.payload.params).toEqual(before)
    expect(back.payload).toMatchObject({ rolled: 'back', seed: null, canGoBack: false })

    const again = await call('synth_randomize', { mode: 'randomize', engine: 'fm', seed: 5 })
    expect(again.payload.moved).toEqual(one.payload.moved)

    const locked = await call('synth_randomize', {
      mode: 'mutate',
      engine: 'fm',
      locked: ['source', 'tone', 'motion', 'env', 'amp'],
    })
    expect(locked.payload.moved).toEqual({})
    expect(typeof locked.payload.seed).toBe('number')
  })

  it('refuses a spread past 1 and an unknown group', async () => {
    expect((await call('synth_randomize', { mode: 'mutate', spread: 2 })).isError).toBe(true)
    expect((await call('synth_randomize', { mode: 'mutate', locked: ['fx'] })).isError).toBe(true)
    expect(backend.engine).not.toHaveBeenCalled()
  })
})

describe('synth_variations (#143)', () => {
  const NOTES = [{ note: 'C4', duration: 0.5 }]

  it('boots SC, selects the engine, plays each seed and answers its analysis', async () => {
    const start = rack.snapshot().params.fm
    const { isError, payload } = await call('synth_variations', {
      mode: 'randomize',
      engine: 'fm',
      notes: NOTES,
      seeds: [5, 6],
    })
    expect(isError).toBeFalsy()
    expect(backend.boot).toHaveBeenCalledOnce()
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: true })
    expect(rack.activeEngine).toBe('fm')
    expect(payload).toMatchObject({ mode: 'headless', engine: 'fm', rolled: 'randomize' })
    expect(payload.baseSeed).toBeUndefined()
    expect(payload.variations).toEqual([
      {
        seed: 5,
        peakDb: -6,
        rmsDb: -20,
        centroidHz: 900,
        silent: false,
        overlap: false,
        path: '/captures/1.wav',
      },
      expect.objectContaining({ seed: 6, path: '/captures/2.wav' }),
    ])
    expect(payload.params).toEqual(start)
    expect(rack.snapshot().params.fm).toEqual(start)
    expect(rack.snapshot().rollBack).toEqual([])
    const plays = commands().filter((cmd) => cmd.op === 'playNotes')
    expect(plays).toEqual([
      {
        op: 'playNotes',
        capture: true,
        notes: [{ note: 60, velocity: 100, start: 0, duration: 0.5 }],
      },
      expect.objectContaining({ op: 'playNotes', capture: true }),
    ])
  })

  it('a seed it heard is what synth_randomize with that seed applies', async () => {
    const round = await call('synth_variations', {
      mode: 'mutate',
      engine: 'fm',
      notes: NOTES,
      seeds: [1234],
      spread: 0.5,
      locked: ['env'],
    })
    expect(round.isError).toBeFalsy()
    const applied = await call('synth_randomize', {
      mode: 'mutate',
      engine: 'fm',
      seed: 1234,
      spread: 0.5,
      locked: ['env'],
    })
    expect(Object.keys(applied.payload.moved).length).toBeGreaterThan(0)
    expect(applied.payload.params).toEqual(heard[0])
  })

  it('derives the seeds from one base seed: the same base, the same round', async () => {
    const one = await call('synth_variations', {
      mode: 'randomize',
      notes: NOTES,
      seed: 99,
      count: 3,
    })
    const two = await call('synth_variations', {
      mode: 'randomize',
      notes: NOTES,
      seed: 99,
      count: 3,
    })
    expect(one.payload.baseSeed).toBe(99)
    expect(one.payload.variations).toHaveLength(3)
    const seeds = one.payload.variations.map((v: { seed: number }) => v.seed)
    expect(two.payload.variations.map((v: { seed: number }) => v.seed)).toEqual(seeds)
    expect(heard.slice(3)).toEqual(heard.slice(0, 3))
  })

  it('plays four by default and names the base seed it drew', async () => {
    const { payload } = await call('synth_variations', { mode: 'mutate', notes: NOTES })
    expect(payload.variations).toHaveLength(4)
    expect(Number.isInteger(payload.baseSeed)).toBe(true)
    expect(payload.engine).toBe('subtractive')
  })

  it.each([
    ['nine seeds', { seeds: [1, 2, 3, 4, 5, 6, 7, 8, 9] }],
    ['no seeds', { seeds: [] }],
    ['a count of nine', { count: 9 }],
    ['a count of none', { count: 0 }],
    ['seeds and a count', { seeds: [1], count: 1 }],
    ['seeds and a base seed', { seeds: [1], seed: 3 }],
    ['back as the kind', { mode: 'back' }],
    ['a spread past 1', { spread: 1.5 }],
    ['an unknown group', { locked: ['fx'] }],
    ['a phrase past 10 s', { notes: [{ note: 'C4', start: 9.8, duration: 0.5 }] }],
    ['a bad note', { notes: [{ note: 'H2' }] }],
  ])('refuses %s before anything boots or moves', async (_name, args) => {
    const { isError } = await call('synth_variations', { mode: 'mutate', notes: NOTES, ...args })
    expect(isError).toBe(true)
    expect(backend.boot).not.toHaveBeenCalled()
    expect(backend.engine).not.toHaveBeenCalled()
  })
})

describe('synth_presets', () => {
  it('saves, lists, loads, inits and deletes user presets, with SC off', async () => {
    rack.setParams({ index: 9 }, 'fm')
    const saved = await call('synth_presets', { action: 'save', engine: 'fm', name: 'Claude 1' })
    expect(saved.payload.user).toEqual(['Claude 1'])
    expect(saved.payload.current).toEqual({ name: 'Claude 1', factory: false, dirty: false })

    const init = await call('synth_presets', { action: 'init', engine: 'fm' })
    expect(init.payload.params.index).toBe(2)
    expect(init.payload.current.name).toBeNull()

    const loaded = await call('synth_presets', { action: 'load', engine: 'fm', name: 'Claude 1' })
    expect(loaded.payload.params.index).toBe(9)

    const listed = await call('synth_presets', { action: 'list', engine: 'fm' })
    expect(listed.payload.factory).toEqual(['E-Piano', 'Bell', 'Growl Bass'])

    const deleted = await call('synth_presets', {
      action: 'delete',
      engine: 'fm',
      name: 'Claude 1',
    })
    expect(deleted.payload.user).toEqual([])
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('defaults to the active engine', async () => {
    rack.select('additive')
    const { payload } = await call('synth_presets', { action: 'list' })
    expect(payload.engine).toBe('additive')
  })

  it('needs a name to load, save or delete; factory presets are read-only', async () => {
    expect((await call('synth_presets', { action: 'save' })).text).toMatch(/needs a name/)
    const factory = await call('synth_presets', { action: 'save', engine: 'fm', name: 'Bell' })
    expect(factory.isError).toBe(true)
  })
})

describe('app_set_params', () => {
  it('returns what the app stored, not what was asked', async () => {
    appBackend = {
      mode: 'app',
      setParams: vi.fn(async () => ({ 'fm.index': 20 })),
    }
    const { payload } = await call('app_set_params', { params: { 'fm.index': 25 } })
    expect(payload).toEqual({ mode: 'app', applied: { 'fm.index': 20 } })
  })
})

describe('phraseFrom', () => {
  it('follows the previous note, and a chord shares a start', () => {
    expect(
      phraseFrom([{ note: 'C4', start: 1 }, { note: 'E4', start: 1 }, { note: 'G4' }]).map(
        ({ start }) => start,
      ),
    ).toEqual([1, 1, 1.5])
  })
})

describe('paramBatches', () => {
  it('needs an engine for bare ids', () => {
    expect(() => paramBatches({ index: 1 }, null)).toThrow(/need an engine/)
    expect(paramBatches({ index: 1, 'subtractive.res': 0.5 }, 'fm')).toEqual({
      fm: { index: 1 },
      subtractive: { res: 0.5 },
    })
  })
})

describe('synth_perform (#58, 50.7)', () => {
  it('get: the active engine’s performance block and the transpose; never boots', async () => {
    const { payload, isError } = await call('synth_perform', { action: 'get' })
    expect(isError).toBe(false)
    expect(payload).toEqual({
      mode: 'headless',
      engine: 'subtractive',
      active: true,
      performance: DEFAULT_PERFORMANCE,
      transpose: 0,
    })
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: false })
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('set: a partial block on a named engine and the transpose, as the preset block names them', async () => {
    const { payload } = await call('synth_perform', {
      action: 'set',
      engine: 'fm',
      performance: {
        arp: { on: true, mode: 'upDown', octaves: 2, division: '1/16t' },
        scale: { root: 9, name: 'naturalMinor' },
      },
      transpose: -12,
    })
    expect(payload).toMatchObject({ mode: 'headless', engine: 'fm', active: false, transpose: -12 })
    expect(payload.performance.arp).toMatchObject({ on: true, mode: 'upDown', octaves: 2 })
    expect(rack.performance('fm').scale).toEqual({ root: 9, name: 'naturalMinor' })
    expect(rack.transpose).toBe(-12)
    expect(backend.perform).toHaveBeenCalledWith({
      action: 'set',
      engine: 'fm',
      performance: {
        arp: { on: true, mode: 'upDown', octaves: 2, division: '1/16t' },
        scale: { root: 9, name: 'naturalMinor' },
      },
      transpose: -12,
    })
  })

  it('a user scale by its mask, a user chord shape', async () => {
    const { payload } = await call('synth_perform', {
      action: 'set',
      performance: {
        scale: { root: 0, mask: 0b101010110101 },
        chord: { shape: 'user', user: [0, 3, 7] },
      },
    })
    expect(payload.performance.scale).toEqual({ root: 0, mask: 0b101010110101 })
    expect(payload.performance.chord).toMatchObject({ shape: 'user', user: [0, 3, 7] })
  })

  it.each([
    ['a set that changes nothing', { action: 'set' }],
    ['an arp gate over 100 %', { action: 'set', performance: { arp: { gate: 1.5 } } }],
    ['a division the clock lacks', { action: 'set', performance: { arp: { division: '1/64' } } }],
    ['a transpose past ±24', { action: 'set', transpose: 36 }],
  ])('refuses %s and changes nothing', async (_what, args) => {
    const { isError } = await call('synth_perform', args)
    expect(isError).toBe(true)
    expect(rack.performance()).toEqual(DEFAULT_PERFORMANCE)
    expect(rack.transpose).toBe(0)
  })

  it('set: the arp pattern as a whole row; a cell may leave out its accent (#135)', async () => {
    const { payload, isError } = await call('synth_perform', {
      action: 'set',
      performance: {
        arp: {
          on: true,
          pattern: [{ kind: 'play', accent: true }, { kind: 'rest' }, { kind: 'tie' }],
        },
      },
    })
    expect(isError).toBe(false)
    const row = [
      { kind: 'play', accent: true },
      { kind: 'rest', accent: false },
      { kind: 'tie', accent: false },
    ]
    expect(payload.performance.arp.pattern).toEqual(row)
    expect(rack.arpSettings().pattern).toEqual(row)
  })

  it('a set without a row leaves the row; an empty row clears it (#135)', async () => {
    await call('synth_perform', {
      action: 'set',
      performance: { arp: { pattern: [{ kind: 'rest' }, { kind: 'play' }] } },
    })
    const kept = await call('synth_perform', {
      action: 'set',
      performance: { arp: { gate: 0.3 } },
    })
    expect(kept.payload.performance.arp.pattern).toEqual([
      { kind: 'rest', accent: false },
      { kind: 'play', accent: false },
    ])
    const cleared = await call('synth_perform', {
      action: 'set',
      performance: { arp: { pattern: [] } },
    })
    expect(cleared.isError).toBe(false)
    expect(cleared.payload.performance.arp).not.toHaveProperty('pattern')
    expect(cleared.payload.performance.arp.gate).toBe(0.3)
  })

  it.each([
    ['seventeen cells', Array.from({ length: 17 }, () => ({ kind: 'play' }))],
    ['an unknown kind', [{ kind: 'slide' }]],
    ['a gate per cell', [{ kind: 'play', gate: 0.5 }]],
    ['a row written as text', 'x.-X'],
  ])('refuses an arp pattern with %s and changes nothing (#135)', async (_what, pattern) => {
    const { isError } = await call('synth_perform', {
      action: 'set',
      performance: { arp: { on: true, pattern } },
    })
    expect(isError).toBe(true)
    expect(rack.performance()).toEqual(DEFAULT_PERFORMANCE)
  })
})

describe('synth_clock (#58, 50.7)', () => {
  it('get: tempo, source, lock and transport; never boots', async () => {
    const { payload } = await call('synth_clock', { action: 'get' })
    expect(payload).toEqual({
      mode: 'headless',
      bpm: 120,
      source: 'internal',
      locked: true,
      running: true,
      sync: 'internal',
    })
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('set: a tempo; tap: one tap of tap tempo', async () => {
    expect((await call('synth_clock', { action: 'set', bpm: 132.5 })).payload.bpm).toBe(132.5)
    await call('synth_clock', { action: 'tap' })
    expect(backend.clock).toHaveBeenLastCalledWith({ action: 'tap' })
  })

  it.each([
    ['a set that changes nothing', { action: 'set' }],
    ['a tempo under 20 BPM', { action: 'set', bpm: 5 }],
  ])('refuses %s', async (_what, args) => {
    expect((await call('synth_clock', args)).isError).toBe(true)
  })
})

describe('synth_mix (#95)', () => {
  it('get: the whole mix; never boots', async () => {
    const { payload, isError } = await call('synth_mix', { action: 'get' })
    expect(isError).toBe(false)
    expect(payload).toEqual({ mode: 'headless', ...defaultMixState() })
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: false })
    expect(backend.boot).not.toHaveBeenCalled()
    expect(backend.mix).toHaveBeenCalledWith({ action: 'get' })
  })

  it('set: strips, insert slots in order, the returns and the master section in one call', async () => {
    const { payload, isError } = await call('synth_mix', {
      action: 'set',
      strips: { fm: { levelDb: -6, mute: true }, physical: { sendDelay: 0.3 } },
      inserts: {
        fm: [
          { slot: 0, type: 'drive' },
          { slot: 0, params: { driveDb: 20 } },
          { slot: 3, type: 'eq', bypass: true },
        ],
      },
      returns: {
        reverb: { type: 'gverb', size: 0.9 },
        delay: { division: '1/4d', pingPong: true },
      },
      master: { highDb: -3, compRatio: 2 },
    })
    expect(isError).toBe(false)
    expect(payload.strips.fm).toEqual({ ...DEFAULT_STRIP, levelDb: -6, mute: true })
    expect(payload.strips.physical).toEqual({ ...DEFAULT_STRIP, sendDelay: 0.3 })
    expect(payload.inserts.fm.map((slot: { type: string } | null) => slot?.type ?? null)).toEqual([
      'drive',
      null,
      null,
      'eq',
    ])
    expect(payload.inserts.fm[0].params.driveDb).toBe(20)
    expect(payload.inserts.fm[3].bypass).toBe(true)
    expect(payload.returns.reverb).toEqual({ ...DEFAULT_RETURNS.reverb, type: 'gverb', size: 0.9 })
    expect(payload.returns.delay).toMatchObject({ division: '1/4d', pingPong: true })
    expect(payload.master).toEqual({ ...DEFAULT_MASTER_SECTION, highDb: -3, compRatio: 2 })
    const { mode: _mode, ...replied } = payload
    expect(replied).toEqual(rack.mixState())
    expect(rack.strips().fm.levelDb).toBe(-6)
  })

  it.each([
    ['a set that changes nothing', { action: 'set' }],
    ['a strip level past +6 dB', { action: 'set', strips: { fm: { levelDb: 7 } } }],
    ['an unknown engine', { action: 'set', strips: { theremin: { levelDb: 0 } } }],
    ['a slot past 3', { action: 'set', inserts: { fm: [{ slot: 4, type: 'drive' }] } }],
    [
      'a clear beside a type',
      { action: 'set', inserts: { fm: [{ slot: 0, clear: true, type: 'drive' }] } },
    ],
    ['a master ratio under 1', { action: 'set', master: { compRatio: 0 } }],
    [
      'a delay division the clock lacks',
      { action: 'set', returns: { delay: { division: '1/64' } } },
    ],
  ])('refuses %s before the backend sees it', async (_what, args) => {
    const { isError } = await call('synth_mix', args)
    expect(isError).toBe(true)
    expect(backend.mix).not.toHaveBeenCalled()
    expect(rack.mixState()).toEqual(defaultMixState())
  })

  it('a param the insert lacks is refused by the rack, whole: the strip beside it never moves', async () => {
    const { isError, text } = await call('synth_mix', {
      action: 'set',
      strips: { fm: { levelDb: -6 } },
      inserts: { fm: [{ slot: 0, type: 'drive', params: { rateHz: 1 } }] },
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/rateHz/)
    expect(rack.mixState()).toEqual(defaultMixState())
  })
})

describe('synth_mix dry/wet and delta listen (#174)', () => {
  it('the tool text gives every insert its mix and says what delta listen does', async () => {
    const { tools } = await client.listTools()
    const text = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(text).toMatch(/drive \(driveDb 0–36, toneHz 500–18000, outDb -24–6, mix 0–1\)/)
    expect(text).toMatch(/delta/)
    expect(text).toMatch(/never stored/)
  })

  it('a delta reaches the rack, which refuses it with SC off, whole', async () => {
    rack.setInsert('fm', 0, { type: 'drive' })
    const { isError, text } = await call('synth_mix', {
      action: 'set',
      strips: { fm: { levelDb: -6 } },
      delta: { engine: 'fm', slot: 0 },
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/SuperCollider/)
    expect(backend.mix).toHaveBeenCalledWith({
      action: 'set',
      strips: { fm: { levelDb: -6 } },
      delta: { engine: 'fm', slot: 0 },
    })
    expect(rack.mixState().strips.fm.levelDb).toBe(0)
    expect((await call('synth_mix', { action: 'set', delta: null })).isError).toBe(false)
  })

  it('refuses a delta on a slot past 3 before the backend sees it', async () => {
    const { isError } = await call('synth_mix', { action: 'set', delta: { engine: 'fm', slot: 4 } })
    expect(isError).toBe(true)
    expect(backend.mix).not.toHaveBeenCalled()
  })
})

describe('synth_mix resonator (#175)', () => {
  it('the tool text gives the resonator its root, decay and ratio sets by index, and synth_mod names the sets a pick', async () => {
    const { tools } = await client.listTools()
    const mix = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(mix).toMatch(
      /resonator \(rootHz 40–2000, decayMs 50–4000, ratios 0 harmonic \/ 1 octaves \/ 2 fifths \/ 3 minor \/ 4 major, outDb -24–6, mix 0–1\)/,
    )
    const mod = JSON.stringify(tools.find((t) => t.name === 'synth_mod')?.inputSchema ?? {})
    expect(mod).toMatch(/resonator’s ratios/)
  })

  it('puts a resonator in a slot, its ratio set rounded to a whole index', async () => {
    const { payload, isError } = await call('synth_mix', {
      action: 'set',
      inserts: { fm: [{ slot: 2, type: 'resonator', params: { rootHz: 110, ratios: 2.6 } }] },
    })
    expect(isError).toBe(false)
    expect(payload.inserts.fm[2]).toMatchObject({
      type: 'resonator',
      params: { rootHz: 110, ratios: 3, decayMs: 1000, mix: 1 },
    })
  })
})

describe('synth_mix width (#176)', () => {
  it('the tool text gives the width its params, and a width goes in a slot neutral at its defaults', async () => {
    const { tools } = await client.listTools()
    const mix = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(mix).toMatch(/width \(width 0–2, monoHz 20–1000, haasMs 0–25, outDb -24–6, mix 0–1\)/)
    const { payload, isError } = await call('synth_mix', {
      action: 'set',
      inserts: { fm: [{ slot: 2, type: 'width', params: { width: 0 } }] },
    })
    expect(isError).toBe(false)
    expect(payload.inserts.fm[2]).toMatchObject({
      type: 'width',
      params: { width: 0, monoHz: 20, haasMs: 0, outDb: 0, mix: 1 },
    })
  })
})

describe('synth_mix transient (#177)', () => {
  it('the tool text gives the transient shaper its params', async () => {
    const { tools } = await client.listTools()
    const mix = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(mix).toMatch(
      /transient \(attackDb -18–18, sustainDb -18–18, detectMs 5–100, outDb -24–6, mix 0–1\)/,
    )
  })
})

describe('synth_mix lofi (#178)', () => {
  it('the tool text gives the lo-fi bed its params', async () => {
    const { tools } = await client.listTools()
    const mix = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(mix).toMatch(
      /lofi \(crackle 0–50, hiss 0–1, hissHz 500–12000, sagDb 0–12, sagHz 0.05–5, mix 0–1\)/,
    )
  })
})

describe('synth_mix envfilter (#179)', () => {
  it('the tool text gives the envelope filter its params', async () => {
    const { tools } = await client.listTools()
    const mix = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(mix).toMatch(
      /envfilter \(cutoffHz 50–5000, resonance 0–0.95, sensDb 0–36, depthOct 0–8, attackMs 1–200, releaseMs 10–2000, mix 0–1\)/,
    )
  })
})

describe('synth_mix multiband (#180)', () => {
  it('the tool text gives the two-band dynamics its params', async () => {
    const { tools } = await client.listTools()
    const mix = tools.find((t) => t.name === 'synth_mix')?.description ?? ''
    expect(mix).toMatch(
      /multiband \(crossHz 60–5000, lowThresholdDb -60–0, lowRatio 1–20, highThresholdDb -60–0, highRatio 1–20, attackMs 0.1–100, releaseMs 10–1000, makeupDb 0–24, mix 0–1\)/,
    )
  })
})

describe('synth_mod (#95)', () => {
  const CUTOFF = { kind: 'param', engine: 'subtractive', param: 'cutoff' } as const

  it('get: LFOs, follower, macros and assignments; never boots', async () => {
    const { payload, isError } = await call('synth_mod', { action: 'get' })
    expect(isError).toBe(false)
    expect(payload).toEqual({ mode: 'headless', ...DEFAULT_MODULATION })
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('set: LFOs and macros by index, the follower, assign and unassign by id or target', async () => {
    const first = await call('synth_mod', {
      action: 'set',
      lfos: [{ index: 0, shape: 'square', sync: '1/2' }],
      follower: { engine: 'fm' },
      macros: [{ index: 7, value: 0.25 }],
      assign: [
        { source: { kind: 'lfo', index: 0 }, target: CUTOFF, depth: 0.5 },
        {
          source: { kind: 'macro', index: 7 },
          target: { kind: 'strip', engine: 'fm', control: 'pan' },
          depth: 1,
        },
      ],
    })
    expect(first.isError).toBe(false)
    expect(first.payload.lfos[0]).toEqual({ shape: 'square', rateHz: 1, sync: '1/2' })
    expect(first.payload.follower.engine).toBe('fm')
    expect(first.payload.macros[7]).toBe(0.25)
    expect(first.payload.assignments).toHaveLength(2)
    const id = first.payload.assignments[0].id
    const second = await call('synth_mod', {
      action: 'set',
      unassign: [id, { kind: 'strip', engine: 'fm', control: 'pan' }],
      assign: [{ source: { kind: 'follower' }, target: CUTOFF, depth: -0.3 }],
    })
    expect(second.payload.assignments).toHaveLength(1)
    expect(second.payload.assignments[0]).toMatchObject({
      source: { kind: 'follower' },
      depth: -0.3,
    })
    expect(rack.modulation().assignments).toHaveLength(1)
  })

  it.each([
    ['a set that changes nothing', { action: 'set' }],
    ['a macro past 7', { action: 'set', macros: [{ index: 8, value: 0 }] }],
    ['an LFO rate over 20 Hz', { action: 'set', lfos: [{ index: 0, rateHz: 30 }] }],
    [
      'a depth past ±1',
      { action: 'set', assign: [{ source: { kind: 'follower' }, target: CUTOFF, depth: 2 }] },
    ],
  ])('refuses %s before the backend sees it', async (_what, args) => {
    const { isError } = await call('synth_mod', args)
    expect(isError).toBe(true)
    expect(backend.mod).not.toHaveBeenCalled()
  })

  it('a target that can’t be modulated is refused by the rack, whole: the macro beside it never moves', async () => {
    const { isError, text } = await call('synth_mod', {
      action: 'set',
      macros: [{ index: 0, value: 1 }],
      assign: [
        {
          source: { kind: 'lfo', index: 0 },
          target: { kind: 'param', engine: 'subtractive', param: 'waveform' },
          depth: 1,
        },
      ],
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/can't be modulated/)
    expect(rack.modulation()).toEqual(DEFAULT_MODULATION)
  })
})

describe('synth_note: live notes of the source mcp, through the note pipeline (#58, 50.8)', () => {
  it('on: boots SC, then presses each note (names or numbers) as a live note', async () => {
    const { payload } = await call('synth_note', {
      action: 'on',
      notes: ['C4', 'E4', 67],
      velocity: 70,
    })
    expect(payload).toEqual({ mode: 'headless', action: 'on', notes: [60, 64, 67] })
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: true })
    expect(backend.boot).toHaveBeenCalled()
    expect(commands().filter((cmd) => cmd.op === 'noteOn')).toEqual([
      { op: 'noteOn', note: 60, velocity: 70, source: 'mcp' },
      { op: 'noteOn', note: 64, velocity: 70, source: 'mcp' },
      { op: 'noteOn', note: 67, velocity: 70, source: 'mcp' },
    ])
  })

  it('off: releases those notes, without booting', async () => {
    await call('synth_note', { action: 'off', notes: ['C4'] })
    expect(commands()).toEqual([{ op: 'noteOff', note: 60, source: 'mcp' }])
    expect(manager.engineBackend).toHaveBeenCalledWith({ ensure: false })
    expect(backend.boot).not.toHaveBeenCalled()
  })

  it('release: every note the MCP holds, without naming them', async () => {
    await call('synth_note', { action: 'release' })
    expect(commands()).toEqual([{ op: 'releaseSource', source: 'mcp' }])
  })

  it('on: a note refused mid-call lets go of the notes this call already pressed, and fails', async () => {
    const real = backend.engine.getMockImplementation() as (cmd: EngineCommandInput) => unknown
    backend.engine.mockImplementation(async (cmd: EngineCommandInput) => {
      if (cmd.op === 'noteOn' && cmd.note === 64) throw new Error('engine refused 64')
      return real(cmd)
    })
    const { isError, payload } = await call('synth_note', { action: 'on', notes: [60, 62, 64, 67] })
    expect(isError).toBe(true)
    expect(payload.error).toMatch(/engine refused 64/)
    expect(payload.error).toMatch(/60, 62/)
    expect(commands()).toEqual([
      { op: 'noteOn', note: 60, velocity: 100, source: 'mcp' },
      { op: 'noteOn', note: 62, velocity: 100, source: 'mcp' },
      { op: 'noteOn', note: 64, velocity: 100, source: 'mcp' },
      { op: 'noteOff', note: 60, source: 'mcp' },
      { op: 'noteOff', note: 62, source: 'mcp' },
    ])
  })

  it('off: a note refused mid-call still lets go of the rest, and names the ones that failed', async () => {
    const real = backend.engine.getMockImplementation() as (cmd: EngineCommandInput) => unknown
    backend.engine.mockImplementation(async (cmd: EngineCommandInput) => {
      if (cmd.op === 'noteOff' && cmd.note === 62) throw new Error('engine refused 62')
      return real(cmd)
    })
    const { isError, payload } = await call('synth_note', { action: 'off', notes: [60, 62, 64] })
    expect(isError).toBe(true)
    expect(payload.error).toMatch(/62/)
    expect(payload.error).toMatch(/engine refused 62/)
    expect(commands()).toEqual([
      { op: 'noteOff', note: 60, source: 'mcp' },
      { op: 'noteOff', note: 62, source: 'mcp' },
      { op: 'noteOff', note: 64, source: 'mcp' },
    ])
  })

  it.each([
    ['on without notes', { action: 'on' }],
    ['a note name it can’t read', { action: 'on', notes: ['H9'] }],
    ['a velocity over 127', { action: 'on', notes: [60], velocity: 128 }],
  ])('refuses %s before booting', async (_what, args) => {
    expect((await call('synth_note', args)).isError).toBe(true)
    expect(backend.boot).not.toHaveBeenCalled()
    expect(commands()).toEqual([])
  })
})
