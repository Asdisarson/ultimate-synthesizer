import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OscMessage } from '../osc/types.js'
import { BufnumAllocator, createEffectNodeIdAllocator } from '../server/allocators.js'
import { BENCH_GROUP, createSessionBuses } from '../server/layout.js'
import { nSetMessage, sNewMessage } from '../server/sc-server.js'
import type { ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { BENCH_FREE_AFTER_MS, Bench, type BenchPort } from './bench.js'
import {
  BENCH_BASE_DEF,
  BENCH_OUT_DEF,
  BENCH_REC_DEF,
  benchDefName,
  DEFAULT_MORPH_SECONDS,
} from './defs.js'
import { defaultParams } from './modules.js'

/** With `on`, a player's sound file is taken as read: the fake scsynth has no files. */
const samples = vi.hoisted(() => ({ on: false }))
vi.mock('../engines/samples.js', async (original) => {
  const actual = await original<typeof import('../engines/samples.js')>()
  return {
    ...actual,
    importSample: (source: string, audioDir: string) =>
      samples.on
        ? Promise.resolve({
            sourcePath: source,
            copyPath: `${audioDir}/samples/${source.split('/').pop()}`,
          })
        : actual.importSample(source, audioDir),
  }
})

/** A scsynth that records what it is sent; bundles are kept whole. */
class FakePort extends TypedEmitter<ScSessionEvents> {
  state: SessionState = 'ready'
  masterNodeId: number | null = 5000
  buses = createSessionBuses(2)
  bufnums = new BufnumAllocator()
  effectNodeIds = createEffectNodeIdAllocator()
  synthDefFailures: { def: string; error: string }[] = []
  audioDir = '/nowhere/audio'
  resourceDir: string | null = '/nowhere/resources'
  bundles: { timetag: bigint; messages: OscMessage[] }[] = []
  buffers: OscMessage[] = []
  holdBuffers: (() => void)[] | null = null
  levels = new Float32Array([0.5, 0.4, 0.2, 0.1])

  sNew(def: string, node: number, action: number, target: number, params = {}): void {
    this.sendBundle(1n, [sNewMessage(def, node, action, target, params)])
  }
  nSet(node: number, params: Record<string, number>): void {
    this.sendBundle(1n, [nSetMessage(node, params)])
  }
  nFree(node: number): void {
    this.sendBundle(1n, [{ address: '/n_free', args: [node] }])
  }
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    this.bundles.push({ timetag, messages: [...messages] })
    return 1
  }
  bufferCommand(msg: OscMessage): Promise<void> {
    this.buffers.push(msg)
    if (msg.address === '/b_allocReadChannel' && String(msg.args[1]).includes('bad')) {
      return Promise.reject(new Error(`cannot read ${msg.args[1]}`))
    }
    if (!this.holdBuffers) return Promise.resolve()
    return new Promise((resolve) => this.holdBuffers?.push(resolve))
  }
  /** What `/g_queryTree` finds in a group: the tests put strays here. */
  readonly tree = new Map<number, { node: number; def: string }[]>()
  /** Every group asked for, in order. */
  readonly treeQueries: number[] = []
  treeError: Error | null = null
  async synthsIn(group: number): Promise<readonly { node: number; def: string }[]> {
    this.treeQueries.push(group)
    if (this.treeError) throw this.treeError
    return this.tree.get(group) ?? []
  }
  rate = 44_100
  async bufferInfo(bufnum: number) {
    return { bufnum, frames: 0, channels: 1, sampleRate: this.rate }
  }
  async bufferGetn(): Promise<Float32Array> {
    return this.levels
  }
  fire<K extends keyof ScSessionEvents & string>(
    event: K,
    ...args: Parameters<ScSessionEvents[K]>
  ) {
    this.emit(event, ...args)
  }
  get sent(): OscMessage[] {
    return this.bundles.flatMap((b) => b.messages)
  }
  take(): OscMessage[] {
    const sent = this.sent
    this.bundles = []
    return sent
  }
  /** The `/s_new`s so far: [def, node, action, target]. */
  spawns(): (string | number)[][] {
    return this.sent.filter((m) => m.address === '/s_new').map((m) => m.args.slice(0, 4) as never)
  }
}

const args = (msg: OscMessage | undefined) => msg?.args as (string | number)[]
const param = (msg: OscMessage | undefined, name: string) => {
  const a = args(msg)
  const start = msg?.address === '/s_new' ? 4 : 1
  for (let i = start; i + 1 < a.length; i += 2) if (a[i] === name) return a[i + 1]
  return undefined
}
const nodeOf = (port: FakePort, def: string, nth = 0) =>
  port.spawns().filter((s) => s[0] === def)[nth]?.[1] as number

let port: FakePort
let bench: Bench
let errors: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  port = new FakePort()
  bench = new Bench({ now: () => 1_000_000 })
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  bench.detach()
  vi.useRealTimers()
  errors.mockRestore()
})

describe('the Bench on a tree', () => {
  it('attached to a ready session, puts its output at the tail of its group, on a bus from the session’s allocator', () => {
    bench.attach(port as unknown as BenchPort)
    const [out] = port.sent
    expect(args(out).slice(0, 4)).toEqual([BENCH_OUT_DEF, expect.any(Number), 1, BENCH_GROUP])
    const bus = param(out, 'bus') as number
    expect(bus).toBeGreaterThan(Math.max(...port.buses.engineBuses, ...port.buses.returnBuses))
    expect(param(out, 'level')).toBe(1)
    expect(args(out)[1]).toBeGreaterThanOrEqual(port.effectNodeIds.start)
  })

  it('sends nothing before the tree exists, and spawns once it does', () => {
    port.state = 'booting'
    port.masterNodeId = null
    bench.attach(port as unknown as BenchPort)
    bench.add('gen')
    expect(port.sent).toEqual([])
    port.state = 'ready'
    port.masterNodeId = 5000
    port.fire('state', 'ready')
    port.fire('master', 5000)
    expect(port.spawns().map((s) => s[0])).toEqual([BENCH_OUT_DEF, benchDefName('gen')])
  })

  it('keeps the chain in node order: a new processor goes before the next one that runs, the last before the output', () => {
    bench.attach(port as unknown as BenchPort)
    const out = nodeOf(port, BENCH_OUT_DEF)
    bench.add('gen')
    bench.add('comb')
    const gen = nodeOf(port, benchDefName('gen'))
    const comb = nodeOf(port, benchDefName('comb'))
    bench.add('band', { at: 1 })
    bench.add('gain', { at: 0 })
    expect(port.spawns().slice(1)).toEqual([
      [benchDefName('gen'), gen, 2, out],
      [benchDefName('comb'), comb, 2, out],
      [benchDefName('band'), expect.any(Number), 2, comb],
      [benchDefName('gain'), expect.any(Number), 2, gen],
    ])
    expect(bench.patch().processors.map((p) => p.type)).toEqual(['gain', 'gen', 'band', 'comb'])
  })

  it('a processor starts with its bus, its params and the default glide', () => {
    bench.attach(port as unknown as BenchPort)
    bench.add('comb', { params: { pitch: 60 } })
    const spawn = port.sent.find((m) => m.args[0] === benchDefName('comb'))
    expect(param(spawn, 'bus')).toBe(param(port.sent[0], 'bus'))
    expect(param(spawn, 'pitch')).toBe(60)
    expect(param(spawn, 'mix')).toBe(defaultParams('comb').mix)
    expect(param(spawn, 'morph')).toBe(DEFAULT_MORPH_SECONDS)
    expect(param(spawn, 'bypass')).toBe(0)
  })

  it('moves a processor with one /n_before', () => {
    bench.attach(port as unknown as BenchPort)
    const a = bench.add('gen')
    bench.add('comb')
    bench.add('gain')
    const gen = nodeOf(port, benchDefName('gen'))
    const out = nodeOf(port, BENCH_OUT_DEF)
    const comb = nodeOf(port, benchDefName('comb'))
    port.take()
    bench.move(a, 2)
    expect(port.take()).toEqual([{ address: '/n_before', args: [gen, out] }])
    bench.move(a, 0)
    expect(port.take()).toEqual([{ address: '/n_before', args: [gen, comb] }])
    expect(bench.patch().processors.map((p) => p.type)).toEqual(['gen', 'comb', 'gain'])
  })

  it('sets params clamped, and refuses a set that names an unknown one before anything moves', () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('comb')
    const node = nodeOf(port, benchDefName('comb'))
    port.take()
    bench.set(id, { pitch: 500, mix: 0.1 })
    expect(port.take()).toEqual([nSetMessage(node, { pitch: 96, mix: 0.1 })])
    expect(() => bench.set(id, { pitch: 40, nope: 1 })).toThrow(/comb has no param nope/)
    expect(() => bench.set(id, { pitch: Number.NaN })).toThrow(/finite/)
    expect(() => bench.set('p99', { pitch: 1 })).toThrow(/no processor p99/)
    expect(port.take()).toEqual([])
    expect(bench.patch().processors[0]?.params.pitch).toBe(96)
  })

  it('removes a processor by fading its bypass, then a free scheduled after the fade', () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('gen')
    const node = nodeOf(port, benchDefName('gen'))
    port.bundles = []
    bench.remove(id)
    expect(port.bundles[0]?.messages).toEqual([nSetMessage(node, { bypass: 1 })])
    expect(port.bundles[1]?.messages).toEqual([{ address: '/n_free', args: [node] }])
    expect(port.bundles[1]?.timetag).toBeGreaterThan(1n)
    expect(BENCH_FREE_AFTER_MS).toBeGreaterThanOrEqual(40)
    expect(bench.patch().processors).toEqual([])
  })
})

describe('connections', () => {
  it('the first connection on a param spawns its base at the group’s head, the modulator right after it, and maps the param, in one bundle', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb', { params: { pitch: 50 } })
    const mod = bench.add('agitate', { params: { rate: 3 } })
    const node = nodeOf(port, benchDefName('comb'))
    port.bundles = []
    bench.connect(mod, { module: comb, param: 'pitch' }, 0.5)
    expect(port.bundles).toHaveLength(1)
    const [base, motion, map] = port.bundles[0]?.messages ?? []
    expect(args(base).slice(0, 4)).toEqual([BENCH_BASE_DEF, expect.any(Number), 0, BENCH_GROUP])
    expect(param(base, 'value')).toBe(50)
    expect(args(motion).slice(0, 4)).toEqual([
      benchDefName('agitate'),
      expect.any(Number),
      3,
      args(base)[1],
    ])
    expect(param(motion, 'bus')).toBe(param(base, 'bus'))
    expect(param(motion, 'depth')).toBe(0.5)
    expect(param(motion, 'span')).toBe(96 - 24)
    expect(param(motion, 'rate')).toBe(3)
    expect(map).toEqual({ address: '/n_map', args: [node, 'pitch', param(base, 'bus')] })
  })

  it('never /n_sets a mapped control: a modulated param’s value goes to its base node', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const mod = bench.add('lever')
    const node = nodeOf(port, benchDefName('comb'))
    bench.connect(mod, { module: comb, param: 'pitch' })
    const base = nodeOf(port, BENCH_BASE_DEF)
    port.take()
    bench.set(comb, { pitch: 70, mix: 0.3 })
    expect(port.take()).toEqual([nSetMessage(node, { mix: 0.3 }), nSetMessage(base, { value: 70 })])
  })

  it('every connection is a node of its own: one modulator on two params, and twice on one', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const mod = bench.add('agitate')
    bench.connect(mod, { module: comb, param: 'pitch' })
    bench.connect(mod, { module: comb, param: 'mix' })
    bench.connect(mod, { module: comb, param: 'pitch' }, -2)
    const motions = port.sent.filter((m) => m.args[0] === benchDefName('agitate'))
    const bases = port.sent.filter((m) => m.args[0] === BENCH_BASE_DEF)
    expect(motions).toHaveLength(3)
    expect(new Set(motions.map((m) => args(m)[1])).size).toBe(3)
    expect(bases).toHaveLength(2)
    expect(param(motions[2], 'bus')).toBe(param(motions[0], 'bus'))
    expect(param(motions[1], 'bus')).not.toBe(param(motions[0], 'bus'))
    expect(port.sent.filter((m) => m.address === '/n_map')).toHaveLength(2)
    // A modulator's param reaches each of its connections.
    port.take()
    bench.set(mod, { rate: 9 })
    expect(port.take()).toEqual(motions.map((m) => nSetMessage(args(m)[1] as number, { rate: 9 })))
  })

  it('the last connection off a param unmaps it, puts its value back and frees the base', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb', { params: { pitch: 50 } })
    const mod = bench.add('agitate')
    const node = nodeOf(port, benchDefName('comb'))
    const first = bench.connect(mod, { module: comb, param: 'pitch' })
    const second = bench.connect(mod, { module: comb, param: 'pitch' })
    const base = nodeOf(port, BENCH_BASE_DEF)
    const motions = port
      .spawns()
      .filter((s) => s[0] === benchDefName('agitate'))
      .map((s) => s[1])
    port.take()
    bench.disconnect(first)
    expect(port.take()).toEqual([{ address: '/n_free', args: [motions[0]] }])
    bench.disconnect(second)
    expect(port.take()).toEqual([
      { address: '/n_map', args: [node, 'pitch', -1] },
      nSetMessage(node, { pitch: 50 }),
      { address: '/n_free', args: [base] },
      { address: '/n_free', args: [motions[1]] },
    ])
    bench.set(comb, { pitch: 51 })
    expect(port.take()).toEqual([nSetMessage(node, { pitch: 51 })])
  })

  it('refuses a connection from or to nothing, and removing a module takes its connections', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const mod = bench.add('peak')
    expect(() => bench.connect('m9', { module: comb, param: 'pitch' })).toThrow(/no modulator m9/)
    expect(() => bench.connect(mod, { module: 'p9', param: 'pitch' })).toThrow(/no processor p9/)
    expect(() => bench.connect(mod, { module: comb, param: 'nope' })).toThrow(/no param nope/)
    expect(() => bench.connect(mod, { module: mod, param: 'rate' })).toThrow(
      /cannot move its own rate/,
    )
    bench.connect(mod, { module: comb, param: 'pitch' })
    bench.remove(mod)
    expect(bench.patch().connections).toEqual([])
    expect(bench.patch().modulators).toEqual([])
  })

  it('a connection onto a modulator moves each of that modulator’s connection nodes on its own (#238)', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const gen = bench.add('gen')
    const agitate = bench.add('agitate', { params: { rate: 2 } })
    const lever = bench.add('lever', { params: { value: 0.5 } })
    bench.connect(agitate, { module: comb, param: 'pitch' })
    bench.connect(agitate, { module: gen, param: 'level' })
    const [first, second] = [0, 1].map((nth) => nodeOf(port, benchDefName('agitate'), nth))
    port.take()

    const onto = bench.connect(lever, { module: agitate, param: 'rate' }, 0.5)
    const sent = port.take()
    const bases = sent.filter((m) => m.address === '/s_new' && m.args[0] === BENCH_BASE_DEF)
    const levers = sent.filter((m) => m.address === '/s_new' && m.args[0] === benchDefName('lever'))
    const maps = sent.filter((m) => m.address === '/n_map')
    // One base, one lever node and one map for each of the agitate's two nodes.
    expect(bases.map((m) => param(m, 'value'))).toEqual([2, 2])
    expect(levers).toHaveLength(2)
    expect(levers.map((m) => param(m, 'span'))).toEqual([49.99, 49.99])
    expect(maps.map((m) => m.args.slice(0, 2))).toEqual([
      [first, 'rate'],
      [second, 'rate'],
    ])
    expect(new Set(maps.map((m) => m.args[2])).size).toBe(2)

    // The modulated rate goes to the two bases, never to the mapped controls; the rest to the nodes.
    bench.set(agitate, { rate: 5, amount: 0.25 })
    const set = port.take()
    expect(set.filter((m) => m.address === '/n_set').map((m) => m.args)).toEqual([
      [bases[0]?.args[1], 'value', 5],
      [first, 'amount', 0.25],
      [bases[1]?.args[1], 'value', 5],
      [second, 'amount', 0.25],
    ])

    // A third connection of the agitate brings a lever node of its own with it.
    const third = bench.connect(agitate, { module: comb, param: 'mix' })
    expect(
      port
        .take()
        .filter((m) => m.address === '/s_new')
        .map((m) => m.args[0]),
    ).toEqual([BENCH_BASE_DEF, benchDefName('agitate'), BENCH_BASE_DEF, benchDefName('lever')])
    // Taking it off frees its node, the lever node that moved it and both bases.
    bench.disconnect(third)
    expect(port.take().filter((m) => m.address === '/n_free')).toHaveLength(4)

    // Taking the lever off puts each rate back and frees the two lever nodes and their bases.
    bench.disconnect(onto)
    const off = port.take()
    expect(off.filter((m) => m.address === '/n_map').map((m) => m.args)).toEqual([
      [first, 'rate', -1],
      [second, 'rate', -1],
    ])
    expect(off.filter((m) => m.address === '/n_set').map((m) => m.args)).toEqual([
      [first, 'rate', 5],
      [second, 'rate', 5],
    ])
    expect(off.filter((m) => m.address === '/n_free')).toHaveLength(4)
  })

  it('refuses a loop between modulators, and comes back whole on a rebuilt tree (#238)', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const agitate = bench.add('agitate')
    const lever = bench.add('lever')
    const peak = bench.add('peak')
    bench.connect(agitate, { module: comb, param: 'pitch' })
    bench.connect(lever, { module: agitate, param: 'amount' })
    bench.connect(peak, { module: lever, param: 'value' })
    expect(() => bench.connect(agitate, { module: peak, param: 'rate' })).toThrow(/close a loop/)
    expect(() => bench.connect(agitate, { module: lever, param: 'smooth' })).toThrow(/close a loop/)
    const patch = bench.patch()
    expect(patch.connections).toHaveLength(3)

    port.take()
    port.fire('cmdPeriod')
    port.masterNodeId = 5001
    port.fire('master', 5001)
    const defs = port
      .take()
      .filter((m) => m.address === '/s_new')
      .map((m) => m.args[0])
    // The comb's pitch, the agitate on it, the lever on that agitate, the peak on that lever.
    expect(defs.filter((d) => d === BENCH_BASE_DEF)).toHaveLength(3)
    for (const type of ['agitate', 'lever', 'peak'] as const) {
      expect(defs.filter((d) => d === benchDefName(type))).toHaveLength(1)
    }

    // The same patch loads again as it was; a stored loop is dropped.
    const again = new Bench()
    expect(again.load(patch).connections).toEqual(patch.connections)
    const looped = again.load({
      ...patch,
      connections: [
        ...patch.connections,
        { id: 'c99', from: agitate, to: { module: peak, param: 'rate' }, depth: 1 },
      ],
    })
    expect(looped.connections).toEqual(patch.connections)

    // Removing the modulator in the middle takes the connections from it and onto it.
    bench.remove(lever)
    expect(bench.patch().connections.map((c) => c.from)).toEqual([agitate])
    expect(port.take().filter((m) => m.address === '/n_free')).toHaveLength(4)
  })

  it('refuses a connection that would pass the cap on connection nodes (#238)', () => {
    const comb = bench.add('comb')
    const mods = Array.from({ length: 4 }, () => bench.add('lever'))
    for (let i = 0; i < 40; i++) bench.connect(mods[0] as string, { module: comb, param: 'mix' })
    // Each of these runs once for every one of the 40.
    bench.connect(mods[1] as string, { module: mods[0] as string, param: 'value' })
    bench.connect(mods[2] as string, { module: mods[0] as string, param: 'value' })
    expect(() =>
      bench.connect(mods[3] as string, { module: mods[0] as string, param: 'smooth' }),
    ).toThrow(/at most 128 nodes/)
    expect(bench.patch().connections).toHaveLength(42)
  })

  it('triggers a Peak on each of its connections, and nothing else has a trigger', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const peak = bench.add('peak')
    const lever = bench.add('lever')
    bench.connect(peak, { module: comb, param: 'mix' })
    const node = nodeOf(port, benchDefName('peak'))
    port.take()
    bench.trigger(peak)
    expect(port.take()).toEqual([nSetMessage(node, { t_trig: 1 })])
    expect(() => bench.trigger(lever)).toThrow(/lever has no trigger/)
  })
})

describe('snapshots', () => {
  it('a recall with a morph sends the glide and the values in one bundle, and puts the glide back when it is over', () => {
    vi.useFakeTimers()
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb', { params: { pitch: 40 } })
    const node = nodeOf(port, benchDefName('comb'))
    bench.store(comb, 0)
    bench.set(comb, { pitch: 80, mix: 0.1 })
    port.bundles = []
    bench.recall(comb, 0, 4)
    expect(port.bundles).toHaveLength(1)
    expect(port.bundles[0]?.messages).toEqual([
      nSetMessage(node, { pitch: 40, mix: defaultParams('comb').mix as number, morph: 4 }),
    ])
    vi.advanceTimersByTime(3999)
    expect(port.bundles).toHaveLength(1)
    vi.advanceTimersByTime(2)
    expect(port.bundles[1]?.messages).toEqual([nSetMessage(node, { morph: DEFAULT_MORPH_SECONDS })])
  })

  it('a knob move during a morph ends the glide with its own bundle', () => {
    vi.useFakeTimers()
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const node = nodeOf(port, benchDefName('comb'))
    bench.store(comb, 3)
    bench.set(comb, { pitch: 80 })
    bench.recall(comb, 3, 10)
    port.bundles = []
    bench.set(comb, { pitch: 30 })
    expect(port.take()).toEqual([nSetMessage(node, { pitch: 30, morph: DEFAULT_MORPH_SECONDS })])
    vi.advanceTimersByTime(20_000)
    expect(port.take()).toEqual([])
  })

  it('a recall leaves a locked param, an empty slot throws, a roll skips locks and levels', () => {
    bench.attach(port as unknown as BenchPort)
    const gen = bench.add('gen')
    bench.store(gen, 7)
    bench.set(gen, { freq: 900, ratio: 3 })
    bench.lock(gen, 'freq', true)
    bench.recall(gen, 7)
    expect(bench.patch().processors[0]?.params).toMatchObject({ freq: 900, ratio: 1.5 })
    expect(() => bench.recall(gen, 2)).toThrow(/nothing in snapshot 2/)
    expect(() => bench.store(gen, 8)).toThrow(RangeError)
    bench.randomize(gen, { rng: () => 1 })
    const rolled = bench.patch().processors[0]?.params
    expect(rolled).toMatchObject({ freq: 900, ratio: 4, count: 8, level: 0.2 })
    expect(bench.patch().processors[0]?.locks).toEqual(['freq'])
  })
})

describe('trees and sessions', () => {
  it('after a CmdPeriod sends nothing until the tree is rebuilt, then spawns the whole patch again: chain order, values, maps', () => {
    bench.attach(port as unknown as BenchPort)
    const gen = bench.add('gen')
    const comb = bench.add('comb')
    const mod = bench.add('agitate')
    bench.connect(mod, { module: comb, param: 'pitch' })
    const bus = param(port.sent[0], 'bus')
    port.fire('cmdPeriod', 1)
    port.take()
    bench.set(gen, { freq: 333 })
    expect(port.take()).toEqual([])
    port.masterNodeId = 5001
    port.fire('master', 5001)
    const spawns = port.spawns()
    expect(spawns.map((s) => s[0])).toEqual([
      BENCH_OUT_DEF,
      benchDefName('comb'),
      benchDefName('gen'),
      BENCH_BASE_DEF,
      benchDefName('agitate'),
    ])
    expect(spawns[1]?.[3]).toBe(spawns[0]?.[1])
    expect(spawns[2]?.[3]).toBe(spawns[1]?.[1])
    expect(param(port.sent[0], 'bus')).toBe(bus)
    expect(
      param(
        port.sent.find((m) => m.args[0] === benchDefName('gen')),
        'freq',
      ),
    ).toBe(333)
    expect(port.sent.at(-1)).toEqual({
      address: '/n_map',
      args: [spawns[1]?.[1], 'pitch', expect.any(Number)],
    })
    // The same master again is the same tree: nothing more.
    port.take()
    port.fire('master', 5001)
    expect(port.take()).toEqual([])
  })

  describe('a stray node on a rebuilt tree', () => {
    const frees = (p: FakePort) =>
      p.sent.filter((m) => m.address === '/n_free').map((m) => args(m)[0] as number)

    it('a node whose /s_new landed on the rebuilt tree before the CmdPeriod was heard is freed, the respawn is not', async () => {
      bench.attach(port as unknown as BenchPort)
      bench.add('gen')
      const stray = nodeOf(port, benchDefName('gen'))
      port.fire('cmdPeriod')
      port.take()
      // scsynth ran that /s_new after the rebuild: the node lives on the new tree.
      port.tree.set(BENCH_GROUP, [{ node: stray, def: benchDefName('gen') }])
      port.masterNodeId = 5001
      port.fire('master', 5001)
      const respawned = nodeOf(port, benchDefName('gen'))
      const out = nodeOf(port, BENCH_OUT_DEF)
      port.tree
        .get(BENCH_GROUP)
        ?.push({ node: respawned, def: benchDefName('gen') }, { node: out, def: BENCH_OUT_DEF })
      await vi.waitFor(() => expect(frees(port)).toEqual([stray]))
      expect(port.treeQueries).toEqual([BENCH_GROUP])
      expect(respawned).toBeGreaterThan(stray)
    })

    it('frees nothing on a clean rebuild, and asks nothing at boot', async () => {
      bench.attach(port as unknown as BenchPort)
      bench.add('gen')
      await Promise.resolve()
      expect(port.treeQueries).toEqual([])
      port.fire('cmdPeriod')
      port.take()
      port.masterNodeId = 5001
      port.fire('master', 5001)
      port.tree.set(BENCH_GROUP, [
        { node: nodeOf(port, benchDefName('gen')), def: benchDefName('gen') },
        { node: nodeOf(port, BENCH_OUT_DEF), def: BENCH_OUT_DEF },
      ])
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(1))
      await Promise.resolve()
      expect(frees(port)).toEqual([])
    })

    it('a node below the allocator’s start is never freed', async () => {
      bench.attach(port as unknown as BenchPort)
      port.fire('cmdPeriod')
      port.take()
      port.tree.set(BENCH_GROUP, [{ node: port.effectNodeIds.start - 1, def: 'not-ours' }])
      port.masterNodeId = 5001
      port.fire('master', 5001)
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(1))
      await Promise.resolve()
      expect(frees(port)).toEqual([])
    })

    it('two CmdPeriods in a row: the second rebuilt tree is checked against the later bound', async () => {
      bench.attach(port as unknown as BenchPort)
      port.fire('cmdPeriod')
      port.masterNodeId = 5001
      port.fire('master', 5001)
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(1))
      // Sent on the first rebuilt tree, then a second CmdPeriod it outlives.
      bench.add('gen')
      const stray = nodeOf(port, benchDefName('gen'))
      port.fire('cmdPeriod')
      port.take()
      port.tree.set(BENCH_GROUP, [{ node: stray, def: benchDefName('gen') }])
      port.masterNodeId = 5002
      port.fire('master', 5002)
      await vi.waitFor(() => expect(frees(port)).toEqual([stray]))
    })

    it('an allocator with no id left does not throw out of the CmdPeriod, and the last bound still holds', async () => {
      bench.attach(port as unknown as BenchPort)
      bench.add('gen')
      const stray = nodeOf(port, benchDefName('gen'))
      port.fire('cmdPeriod')
      port.masterNodeId = 5001
      port.fire('master', 5001)
      await vi.waitFor(() => expect(port.treeQueries).toHaveLength(1))
      vi.spyOn(port.effectNodeIds, 'alloc').mockImplementationOnce(() => {
        throw new Error('allocator exhausted')
      })
      expect(() => port.fire('cmdPeriod')).not.toThrow()
      port.take()
      port.tree.set(BENCH_GROUP, [{ node: stray, def: benchDefName('gen') }])
      port.masterNodeId = 5002
      port.fire('master', 5002)
      await vi.waitFor(() => expect(frees(port)).toEqual([stray]))
    })

    it('a failed query frees nothing and says so', async () => {
      bench.attach(port as unknown as BenchPort)
      port.fire('cmdPeriod')
      port.take()
      port.treeError = new Error('no /g_queryTree.reply within 3000ms')
      port.masterNodeId = 5001
      port.fire('master', 5001)
      await vi.waitFor(() =>
        expect(errors).toHaveBeenCalledWith(expect.stringContaining('stray Bench nodes')),
      )
      expect(frees(port)).toEqual([])
    })

    it('a tree that changed while the query was out is left alone', async () => {
      bench.attach(port as unknown as BenchPort)
      bench.add('gen')
      const stray = nodeOf(port, benchDefName('gen'))
      port.fire('cmdPeriod')
      port.tree.set(BENCH_GROUP, [{ node: stray, def: benchDefName('gen') }])
      port.masterNodeId = 5001
      port.fire('master', 5001)
      // Another CmdPeriod before the reply is read: the next rebuild checks its own tree.
      port.fire('cmdPeriod')
      port.take()
      await Promise.resolve()
      await Promise.resolve()
      expect(frees(port)).toEqual([])
    })
  })

  it('a new scsynth gets everything again from its own allocators', () => {
    bench.attach(port as unknown as BenchPort)
    bench.add('gen')
    port.state = 'crashed'
    port.fire('state', 'crashed')
    port.take()
    bench.set('p1', { freq: 200 })
    expect(port.take()).toEqual([])
    port.buses = createSessionBuses(2)
    port.bufnums = new BufnumAllocator()
    port.effectNodeIds = createEffectNodeIdAllocator()
    port.state = 'ready'
    port.masterNodeId = 7000
    port.fire('state', 'ready')
    expect(port.spawns().map((s) => s[0])).toEqual([BENCH_OUT_DEF, benchDefName('gen')])
    expect(param(port.sent[1], 'freq')).toBe(200)
  })

  it('a def scsynth could not install leaves that module silent and says so', () => {
    port.synthDefFailures = [{ def: benchDefName('comb'), error: 'no such UGen' }]
    bench.attach(port as unknown as BenchPort)
    bench.add('comb')
    bench.add('gen')
    expect(port.spawns().map((s) => s[0])).toEqual([BENCH_OUT_DEF, benchDefName('gen')])
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('usyn-bench-comb is silent'))
  })

  it('detaching frees every node it holds', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const mod = bench.add('lever')
    bench.connect(mod, { module: comb, param: 'mix' })
    const nodes = port.spawns().map((s) => s[1])
    port.take()
    bench.detach()
    const freed = port
      .take()
      .filter((m) => m.address === '/n_free')
      .map((m) => m.args[0])
    expect([...freed].sort()).toEqual([...nodes].sort())
    bench.add('gen')
    expect(port.take()).toEqual([])
  })
})

describe('buffers', () => {
  it('a patch loaded while a buffer is on its way still gets its node', async () => {
    port.holdBuffers = []
    bench.attach(port as unknown as BenchPort)
    bench.add('viz')
    bench.load(bench.patch())
    expect(port.buffers.filter((m) => m.address === '/b_alloc')).toHaveLength(2)
    for (const done of port.holdBuffers) done()
    port.holdBuffers = null
    await bench.settled()
    expect(port.spawns().filter((s) => s[0] === benchDefName('viz'))).toHaveLength(1)
    expect(port.bufnums.blocks()).toHaveLength(1)
  })

  it('a modulated param set while its processor waits for its buffer reaches the base node', () => {
    port.holdBuffers = []
    bench.attach(port as unknown as BenchPort)
    const play = bench.add('play')
    const mod = bench.add('lever')
    bench.connect(mod, { module: play, param: 'rate' })
    const base = nodeOf(port, BENCH_BASE_DEF)
    port.take()
    bench.set(play, { rate: 2 })
    expect(port.take()).toEqual([nSetMessage(base, { value: 2 })])
  })

  it('a connection dropped between a CmdPeriod and the new tree gives its bus back', () => {
    bench.attach(port as unknown as BenchPort)
    const comb = bench.add('comb')
    const mod = bench.add('lever')
    const connection = bench.connect(mod, { module: comb, param: 'mix' })
    expect(port.buses.control.blocks()).toHaveLength(1)
    port.fire('cmdPeriod')
    bench.disconnect(connection)
    expect(port.buses.control.blocks()).toEqual([])
  })

  it('a detach gives a bufnum back once scsynth has freed its buffer', async () => {
    bench.attach(port as unknown as BenchPort)
    bench.add('viz')
    await bench.settled()
    const bufnum = port.buffers[0]?.args[0] as number
    bench.detach()
    await bench.settled()
    expect(port.buffers.at(-1)).toEqual({ address: '/b_free', args: [bufnum] })
    expect(port.bufnums.blocks()).toEqual([])
  })

  it('a tree rebuilt while a buffer is on its way starts no second load', async () => {
    port.holdBuffers = []
    bench.attach(port as unknown as BenchPort)
    bench.add('viz')
    port.fire('cmdPeriod')
    port.masterNodeId = 6000
    port.fire('master', 6000)
    expect(port.buffers).toHaveLength(1)
    for (const done of port.holdBuffers) done()
    port.holdBuffers = null
    await bench.settled()
    expect(port.spawns().filter((s) => s[0] === benchDefName('viz'))).toHaveLength(1)
    expect(port.bufnums.blocks()).toHaveLength(1)
  })

  it('a visualizer’s node follows its buffer, and reports what scsynth wrote there', async () => {
    port.holdBuffers = []
    bench.attach(port as unknown as BenchPort)
    bench.add('gen')
    const viz = bench.add('viz')
    expect(port.spawns().map((s) => s[0])).toEqual([BENCH_OUT_DEF, benchDefName('gen')])
    await expect(bench.levels(viz)).rejects.toThrow(/not running/)
    expect(port.buffers).toEqual([{ address: '/b_alloc', args: [expect.any(Number), 4, 1] }])
    const bufnum = port.buffers[0]?.args[0] as number
    expect(bufnum).toBeGreaterThanOrEqual(256)
    for (const done of port.holdBuffers) done()
    port.holdBuffers = null
    await bench.settled()
    const spawn = port.sent.find((m) => m.args[0] === benchDefName('viz'))
    expect(param(spawn, 'buf')).toBe(bufnum)
    expect(args(spawn)[3]).toBe(nodeOf(port, BENCH_OUT_DEF))
    expect(await bench.levels(viz)).toEqual({
      peak: [0.5, expect.closeTo(0.4)],
      rms: [expect.closeTo(0.2), expect.closeTo(0.1)],
    })
    bench.remove(viz)
    await bench.settled()
    expect(port.buffers.at(-1)).toEqual({ address: '/b_free', args: [bufnum] })
  })

  it('only a visualizer reports levels and only a player takes a sample', async () => {
    bench.attach(port as unknown as BenchPort)
    const gen = bench.add('gen')
    await expect(bench.levels(gen)).rejects.toThrow(/gen reports no levels/)
    await expect(bench.setSample(gen, null)).rejects.toThrow(/gen plays no sample/)
    const play = bench.add('play')
    await expect(bench.setSample(play, 'kick.wav')).rejects.toThrow(/must be absolute/)
    expect(bench.patch().processors.find((p) => p.id === play)?.sample).toBeNull()
  })

  it('overlapping sample changes each load their own file, and a failure puts back the file that plays', async () => {
    samples.on = true
    try {
      bench.attach(port as unknown as BenchPort)
      const play = bench.add('play')
      await bench.settled()
      const name = () => bench.patch().processors.find((p) => p.id === play)?.sample
      const first = bench.setSample(play, '/a/bad.wav')
      const second = bench.setSample(play, '/a/good.wav')
      await expect(first).rejects.toThrow(/bad\.wav/)
      await expect(second).resolves.toBeUndefined()
      expect(name()).toBe('/a/good.wav')
      const reads = port.buffers
        .filter((m) => m.address === '/b_allocReadChannel')
        .map((m) => String(m.args[1]).split('/').pop())
      expect(reads.slice(-2)).toEqual(['bad.wav', 'good.wav'])
      // A bad file after a good one: the good one's name comes back, not an older one.
      await expect(bench.setSample(play, '/a/bad2.wav')).rejects.toThrow(/bad2/)
      expect(name()).toBe('/a/good.wav')
    } finally {
      samples.on = false
    }
  })

  it('a failed sample change never falls back to a file another patch loaded', async () => {
    samples.on = true
    try {
      bench.attach(port as unknown as BenchPort)
      const play = bench.add('play')
      await bench.settled()
      await bench.setSample(play, '/a/good.wav')
      const other = structuredClone(bench.patch())
      for (const p of other.processors) if (p.id === play) p.sample = '/a/bad.wav'
      bench.load(other)
      await bench.settled()
      await expect(bench.setSample(play, '/a/bad2.wav')).rejects.toThrow(/bad2/)
      expect(bench.patch().processors.find((p) => p.id === play)?.sample).toBeNull()
    } finally {
      samples.on = false
    }
  })

  it('a sample scsynth cannot be given rejects with the reason and keeps the old name', async () => {
    bench.attach(port as unknown as BenchPort)
    const play = bench.add('play')
    await bench.settled()
    await expect(bench.setSample(play, '/nowhere/missing.wav')).rejects.toThrow(/missing\.wav/)
    expect(bench.patch().processors.find((p) => p.id === play)?.sample).toBeNull()
  })
})

describe('recording into a player (#242)', () => {
  beforeEach(() => {
    samples.on = true
  })
  afterEach(() => {
    samples.on = false
  })

  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }

  it('makes a buffer at scsynth’s own rate, records right before the player, and swaps the buffer in once the recorder ends', async () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('play')
    await bench.settled()
    const player = nodeOf(port, benchDefName('play'))
    const first = param(
      port.sent.find((m) => args(m)[0] === benchDefName('play')),
      'buf',
    )
    port.take()
    port.buffers = []
    let done = false
    const recording = bench.record(id, 2, 'bench').then(() => {
      done = true
    })
    await settle()
    // 48 kHz was the guess; the fake scsynth runs at 44.1 kHz.
    const allocs = port.buffers.filter((m) => m.address === '/b_alloc')
    expect(allocs.map((m) => m.args[1])).toEqual([96_000, 88_200])
    const bufnum = allocs[0]?.args[0] as number
    expect(bufnum).not.toBe(first)
    const [rec] = port.take()
    expect(args(rec).slice(0, 4)).toEqual([BENCH_REC_DEF, expect.any(Number), 2, player])
    expect(param(rec, 'bus')).toBe(port.buses.benchBus)
    expect(param(rec, 'buf')).toBe(bufnum)
    expect(done).toBe(false)
    await expect(bench.record(id, 1)).rejects.toThrow(/recording already/)

    port.fire('nodeEnd', args(rec)[1] as number)
    await recording
    expect(port.take()).toEqual([nSetMessage(player, { buf: bufnum })])
    expect(port.buffers.at(-1)).toEqual({ address: '/b_free', args: [first] })
  })

  it('records an engine from that engine’s bus', async () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('play')
    await bench.settled()
    port.take()
    const recording = bench.record(id, 1, 'fm')
    await settle()
    const [rec] = port.take()
    expect(param(rec, 'bus')).toBe(port.buses.engineBuses[1])
    port.fire('nodeEnd', args(rec)[1] as number)
    await recording
  })

  it('a CmdPeriod cuts a recording short: the old sound stays and the new buffer is freed', async () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('play')
    await bench.settled()
    port.take()
    port.buffers = []
    const recording = bench.record(id, 1)
    await settle()
    const [rec] = port.take()
    const bufnum = param(rec, 'buf')
    port.fire('cmdPeriod', 1)
    port.fire('nodeEnd', args(rec)[1] as number)
    await expect(recording).rejects.toThrow(/cut short/)
    expect(port.buffers.at(-1)).toEqual({ address: '/b_free', args: [bufnum] })
    expect(port.sent.some((m) => m.address === '/n_set')).toBe(false)
  })

  it('a recording cut short by a new scsynth frees nothing on it', async () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('play')
    await bench.settled()
    port.take()
    port.buffers = []
    const recording = bench.record(id, 1)
    await settle()
    const [rec] = port.take()
    // scsynth dies and a new one comes up with its own buses and the same bufnum range.
    port.state = 'booting'
    port.fire('state', 'booting')
    port.buses = createSessionBuses(2)
    port.state = 'ready'
    port.buffers = []
    port.fire('state', 'ready')
    port.fire('nodeEnd', args(rec)[1] as number)
    await expect(recording).rejects.toThrow(/cut short/)
    expect(
      port.buffers.some((m) => m.address === '/b_free' && m.args[0] === param(rec, 'buf')),
    ).toBe(false)
  })

  it('a second recording asked for at once is refused, and a detach mid-recording frees the buffer on the scsynth it was made on', async () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('play')
    await bench.settled()
    port.take()
    port.buffers = []
    const recording = bench.record(id, 1)
    await expect(bench.record(id, 1)).rejects.toThrow(/recording already/)
    await settle()
    const [rec] = port.take()
    bench.detach()
    port.buffers = []
    port.fire('nodeEnd', args(rec)[1] as number)
    await expect(recording).rejects.toThrow(/cut short/)
    expect(port.buffers).toContainEqual({ address: '/b_free', args: [param(rec, 'buf')] })
    // And the player may record again once it is back.
    bench.attach(port as unknown as BenchPort)
    await bench.settled()
    const again = bench.record(id, 1)
    await settle()
    port.fire('nodeEnd', args(port.take().find((m) => args(m)[0] === BENCH_REC_DEF))[1] as number)
    await again
  })

  it('refuses a module that is no player, a length out of range, and a player that is not running', async () => {
    const off = bench.add('play')
    await expect(bench.record(off, 1)).rejects.toThrow(/not running/)
    bench.attach(port as unknown as BenchPort)
    const gen = bench.add('gen')
    await expect(bench.record(gen, 1)).rejects.toThrow(/records nothing/)
    await expect(bench.record(off, 31)).rejects.toThrow(/seconds long/)
    await expect(bench.record(off, 0)).rejects.toThrow(/seconds long/)
  })

  it('a trigger starts a player’s one-shot', async () => {
    bench.attach(port as unknown as BenchPort)
    const id = bench.add('play', { params: { loop: 0 } })
    await bench.settled()
    const player = nodeOf(port, benchDefName('play'))
    port.take()
    bench.trigger(id)
    expect(port.take()).toEqual([nSetMessage(player, { t_trig: 1 })])
  })
})

describe('the patch', () => {
  it('loads what it dumped, on the tree too', () => {
    bench.attach(port as unknown as BenchPort)
    const gen = bench.add('gen', { params: { freq: 220 } })
    const comb = bench.add('comb')
    const mod = bench.add('agitate')
    bench.connect(mod, { module: comb, param: 'pitch' }, 0.4)
    bench.store(gen, 1)
    bench.lock(comb, 'mix', true)
    bench.bypass(comb, true)
    bench.setLevel(0.5)
    const patch = bench.patch()
    const other = new Bench()
    const second = new FakePort()
    other.attach(second as unknown as BenchPort)
    expect(other.load(JSON.parse(JSON.stringify(patch)))).toEqual(patch)
    expect(second.spawns().map((s) => s[0])).toEqual([
      BENCH_OUT_DEF,
      BENCH_OUT_DEF,
      benchDefName('comb'),
      benchDefName('gen'),
      BENCH_BASE_DEF,
      benchDefName('agitate'),
    ])
    expect(
      param(
        second.sent.find((m) => m.args[0] === benchDefName('comb')),
        'bypass',
      ),
    ).toBe(1)
    // A module added after a load never takes an id the patch holds.
    expect(other.add('gain')).not.toBe(gen)
    expect(new Set(other.patch().processors.map((p) => p.id)).size).toBe(3)
    other.detach()
  })

  it('tells its listeners of every change, and holds to its limits', () => {
    const seen: number[] = []
    bench.on('change', (patch) => seen.push(patch.processors.length))
    for (let i = 0; i < 16; i++) bench.add('gain')
    expect(seen.at(-1)).toBe(16)
    expect(() => bench.add('gain')).toThrow(/at most 16 processors/)
    expect(() => bench.add('nope' as never)).toThrow(/unknown module/)
    expect(() => bench.setLevel(Number.NaN)).toThrow(/finite/)
    bench.setLevel(9)
    expect(bench.patch().level).toBe(2)
  })
})
