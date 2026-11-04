import { describe, expect, it } from 'vitest'
import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { MonotonicAllocator } from '../server/allocators.js'
import { createSessionBuses, stripNodeId } from '../server/layout.js'
import { ENGINE_IDS, type EngineId } from './catalog.js'
import { INSERT_FREE_AFTER_MS, InsertChains, type InsertPort } from './inserts.js'
import { defaultInsertParams } from './mix/inserts.js'
import type { SynthDefFailure } from './synthdefs.js'

type Sent =
  | {
      op: '/s_new'
      def: string
      node: number
      action: number
      target: number
      params: Record<string, number>
    }
  | { op: '/n_set'; node: number; params: Record<string, number> }
  | { op: 'bundle'; timetag: bigint; messages: readonly OscMessage[] }
  | { op: '/n_free'; node: number }

class FakePort implements InsertPort {
  readonly sent: Sent[] = []
  synthDefFailures: readonly SynthDefFailure[] = []
  readonly effectNodeIds = new MonotonicAllocator(5000, 5999)
  sNew(
    def: string,
    node: number,
    action: number,
    target: number,
    params: Record<string, number> = {},
  ) {
    this.sent.push({ op: '/s_new', def, node, action, target, params: { ...params } })
  }
  nSet(node: number, params: Record<string, number>) {
    this.sent.push({ op: '/n_set', node, params: { ...params } })
  }
  bundleError: Error | null = null
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    if (this.bundleError) throw this.bundleError
    this.sent.push({ op: 'bundle', timetag, messages })
    return 1
  }
  nFree(node: number) {
    this.sent.push({ op: '/n_free', node })
  }
}

const NOW = 1_000_000
const BUSES = createSessionBuses(2).engineBuses
const busOf = (engine: EngineId) => BUSES[ENGINE_IDS.indexOf(engine)] as number
const FM_BUS = busOf('fm')

function chains(port: FakePort | null = new FakePort()) {
  const inserts = new InsertChains({ port: () => port, bus: busOf, now: () => NOW })
  return { inserts, port: port as FakePort }
}

describe('InsertChains (#90)', () => {
  it('adds an insert before the strip, bypassed, then fades it in', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    expect(port.sent).toEqual([
      {
        op: '/s_new',
        def: 'usyn-insert-drive',
        node: 5000,
        action: 2,
        target: stripNodeId('fm'),
        params: { ...defaultInsertParams('drive'), bus: FM_BUS, bypass: 1 },
      },
      { op: '/n_set', node: 5000, params: { bypass: 0 } },
    ])
    expect(inserts.slots('fm')[0]).toMatchObject({ type: 'drive', bypass: false })
  })

  it('keeps slot order on the server: a lower slot goes before the next live one', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 2, { type: 'eq' })
    inserts.set('fm', 0, { type: 'drive' })
    const spawns = port.sent.filter((s) => s.op === '/s_new')
    expect(spawns.map((s) => (s.op === '/s_new' ? s.target : 0))).toEqual([stripNodeId('fm'), 5000])
  })

  it('a knob or bypass on a live insert is one /n_set, no new node', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    port.sent.length = 0
    inserts.set('fm', 0, { params: { driveDb: 30 }, bypass: true })
    expect(port.sent).toEqual([{ op: '/n_set', node: 5000, params: { driveDb: 30, bypass: 1 } }])
    port.sent.length = 0
    inserts.set('fm', 0, { params: { driveDb: 30 } })
    expect(port.sent).toEqual([])
  })

  it('a new type in a filled slot fades the old one out (freed after the fade) and the new one in', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    port.sent.length = 0
    inserts.set('fm', 0, { type: 'gate' })
    expect(port.sent[0]).toEqual({ op: '/n_set', node: 5000, params: { bypass: 1 } })
    expect(port.sent[1]).toEqual({
      op: 'bundle',
      timetag: ntpTimetag(NOW + INSERT_FREE_AFTER_MS),
      messages: [{ address: '/n_free', args: [5000] }],
    })
    expect(port.sent[2]).toMatchObject({ op: '/s_new', def: 'usyn-insert-gate', node: 5001 })
    expect(port.sent[3]).toEqual({ op: '/n_set', node: 5001, params: { bypass: 0 } })
  })

  it('clearing a slot fades its insert out and frees it after the fade', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 1, { type: 'phaser' })
    port.sent.length = 0
    inserts.clear('fm', 1)
    expect(port.sent).toEqual([
      { op: '/n_set', node: 5000, params: { bypass: 1 } },
      {
        op: 'bundle',
        timetag: ntpTimetag(NOW + INSERT_FREE_AFTER_MS),
        messages: [{ address: '/n_free', args: [5000] }],
      },
    ])
    expect(inserts.slots('fm')).toEqual([null, null, null, null])
  })

  it('a move re-places the live nodes in their new order in one bundle, none rebuilt', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    inserts.set('fm', 1, { type: 'eq' })
    inserts.set('fm', 3, { type: 'gate' })
    port.sent.length = 0
    inserts.move('fm', 0, 2)
    expect(inserts.slots('fm').map((slot) => slot?.type ?? null)).toEqual([
      'eq',
      null,
      'drive',
      'gate',
    ])
    expect(port.sent).toEqual([
      {
        op: 'bundle',
        timetag: 1n,
        messages: [
          { address: '/n_before', args: [5002, stripNodeId('fm')] },
          { address: '/n_before', args: [5000, 5002] },
          { address: '/n_before', args: [5001, 5000] },
        ],
      },
    ])
  })

  it('with SC off it keeps the slots, and a new tree gets every chain in order, undimmed', () => {
    const { inserts } = chains(null)
    inserts.set('fm', 0, { type: 'drive', bypass: true })
    inserts.set('fm', 1, { type: 'eq' })
    const port = new FakePort()
    const live = new InsertChains({ port: () => port, bus: busOf, now: () => NOW })
    live.set('fm', 0, { type: 'drive', bypass: true })
    live.set('fm', 1, { type: 'eq' })
    port.sent.length = 0
    live.spawnAll()
    expect(
      port.sent.map((s) => (s.op === '/s_new' ? [s.def, s.target, s.params.bypass] : s.op)),
    ).toEqual([
      ['usyn-insert-eq', stripNodeId('fm'), 0],
      ['usyn-insert-drive', 5002, 1],
    ])
    expect(inserts.slots('fm')[0]).toMatchObject({ type: 'drive', bypass: true })
  })

  it('between a CmdPeriod and the rebuilt tree, a change only updates the slots; spawnAll then sends it all', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    inserts.treeGone()
    port.sent.length = 0
    inserts.set('fm', 1, { type: 'eq' })
    inserts.move('fm', 1, 0)
    inserts.clear('fm', 1)
    expect(port.sent).toEqual([])
    expect(inserts.slots('fm').map((slot) => slot?.type ?? null)).toEqual(['eq', null, null, null])
    inserts.spawnAll()
    expect(port.sent.map((s) => (s.op === '/s_new' ? s.def : s.op))).toEqual(['usyn-insert-eq'])
  })

  it('retireAll fades every live node out, frees them after the fade and forgets them; forget alone sends nothing', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    inserts.set('subtractive', 3, { type: 'tape' })
    port.sent.length = 0
    inserts.retireAll()
    expect(port.sent).toEqual([
      { op: '/n_set', node: 5001, params: { bypass: 1 } },
      { op: '/n_set', node: 5000, params: { bypass: 1 } },
      {
        op: 'bundle',
        timetag: ntpTimetag(NOW + INSERT_FREE_AFTER_MS),
        messages: [
          { address: '/n_free', args: [5001] },
          { address: '/n_free', args: [5000] },
        ],
      },
    ])
    expect(inserts.nodeOf('fm', 0)).toBeNull()
    port.sent.length = 0
    inserts.forget()
    expect(port.sent).toEqual([])
  })

  it('refuses a bad slot, a bad patch or an insert that failed to install, changing nothing', () => {
    const { inserts, port } = chains()
    expect(() => inserts.set('fm', 4, { type: 'drive' })).toThrow(RangeError)
    expect(() => inserts.set('fm', 0, { bypass: true })).toThrow(/empty/)
    port.synthDefFailures = [{ def: 'usyn-insert-phaser', error: 'boom' }]
    expect(() => inserts.set('fm', 0, { type: 'phaser' })).toThrow(/unavailable: boom/)
    expect(inserts.slots('fm')).toEqual([null, null, null, null])
    expect(port.sent).toEqual([])
  })

  it('frees a retired insert at once when its free bundle cannot go out', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    port.sent.length = 0
    port.bundleError = new Error('scsynth queue full')
    inserts.clear('fm', 0)
    expect(port.sent).toEqual([
      { op: '/n_set', node: 5000, params: { bypass: 1 } },
      { op: '/n_free', node: 5000 },
    ])
  })
})
