import { describe, expect, it } from 'vitest'
import { Bench } from './bench.js'
import { benchCommandSchema, runBenchCommand } from './commands.js'

const run = (bench: Bench, cmd: unknown) => runBenchCommand(bench, benchCommandSchema.parse(cmd))

describe('Bench commands', () => {
  it('builds a patch command by command, answering the ids made and the patch after', async () => {
    const bench = new Bench()
    const gen = await run(bench, { op: 'add', type: 'gen', params: { freq: 220 } })
    const comb = await run(bench, { op: 'add', type: 'comb' })
    const lever = await run(bench, { op: 'add', type: 'lever' })
    const wire = await run(bench, {
      op: 'connect',
      from: lever.id,
      to: { module: comb.id, param: 'mix' },
      depth: 0.5,
    })
    expect([gen.id, comb.id, lever.id, wire.id]).toEqual(['p1', 'p2', 'm3', 'c4'])
    await run(bench, { op: 'move', id: comb.id, index: 0 })
    await run(bench, { op: 'set', id: gen.id, params: { level: 0.4 } })
    await run(bench, { op: 'store', id: gen.id, slot: 2 })
    await run(bench, { op: 'lock', id: gen.id, param: 'freq', on: true })
    await run(bench, { op: 'bypass', id: comb.id, on: true })
    await run(bench, { op: 'depth', id: wire.id, depth: -1 })
    const { patch } = await run(bench, { op: 'level', level: 0.5 })
    expect(patch.processors.map((p) => p.id)).toEqual(['p2', 'p1'])
    expect(patch.processors[1]?.params).toMatchObject({ freq: 220, level: 0.4 })
    expect(patch.processors[1]?.snapshots[2]).toMatchObject({ freq: 220, level: 0.4 })
    expect(patch.processors[1]?.locks).toEqual(['freq'])
    expect(patch.processors[0]?.bypass).toBe(true)
    expect(patch.connections).toEqual([
      { id: 'c4', from: 'm3', to: { module: 'p2', param: 'mix' }, depth: -1 },
    ])
    expect(patch.level).toBe(0.5)
    expect((await run(bench, { op: 'get' })).patch).toEqual(patch)
  })

  it('loads a whole patch, and removes and disconnects by id', async () => {
    const bench = new Bench()
    const source = new Bench()
    const gen = source.add('gen')
    const lever = source.add('lever')
    const wire = source.connect(lever, { module: gen, param: 'freq' })
    const loaded = await run(bench, { op: 'load', patch: source.patch() })
    expect(loaded.patch).toEqual(source.patch())
    expect((await run(bench, { op: 'disconnect', id: wire })).patch.connections).toEqual([])
    expect((await run(bench, { op: 'remove', id: gen })).patch.processors).toEqual([])
  })

  it('refuses a command with a field it does not know, an unknown op and an unknown type', () => {
    expect(benchCommandSchema.safeParse({ op: 'add', type: 'gen', extra: 1 }).success).toBe(false)
    expect(benchCommandSchema.safeParse({ op: 'explode' }).success).toBe(false)
    expect(benchCommandSchema.safeParse({ op: 'add', type: 'reverb' }).success).toBe(false)
    expect(benchCommandSchema.safeParse({ op: 'sample', id: 'p1', path: null }).success).toBe(true)
  })

  it('a command the Bench refuses changes nothing', async () => {
    const bench = new Bench()
    const { id } = await run(bench, { op: 'add', type: 'gen' })
    const before = bench.patch()
    await expect(run(bench, { op: 'set', id, params: { nope: 1 } })).rejects.toThrow()
    await expect(run(bench, { op: 'levels', id })).rejects.toThrow(/reports no levels/)
    expect(bench.patch()).toEqual(before)
  })
})
