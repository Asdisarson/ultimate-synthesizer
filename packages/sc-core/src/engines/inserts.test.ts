import { describe, expect, it, vi } from 'vitest'
import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { MonotonicAllocator } from '../server/allocators.js'
import { createSessionBuses, stripNodeId } from '../server/layout.js'
import { ENGINE_IDS, type EngineId } from './catalog.js'
import { type ChainAnchor, INSERT_FREE_AFTER_MS, InsertChains, type InsertPort } from './inserts.js'
import { defaultInsertParams, type InsertOwner } from './mix/inserts.js'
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
const busOf = (engine: InsertOwner) => BUSES[ENGINE_IDS.indexOf(engine as EngineId)] as number
/** An engine's chain ends right before its strip. */
const anchorOf = (engine: InsertOwner): ChainAnchor => ({
  before: stripNodeId(engine as EngineId),
})
const FM_BUS = busOf('fm')

function chains(port: FakePort | null = new FakePort()) {
  const inserts = new InsertChains({
    port: () => port,
    bus: busOf,
    anchor: anchorOf,
    now: () => NOW,
  })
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

  it('a chain that ends at a group’s tail (a return’s, the master’s, #190): its last node goes to the tail, the others before the next, and a move keeps that', () => {
    const port = new FakePort()
    const GROUP = 999_990_018
    const inserts = new InsertChains({
      port: () => port,
      bus: () => 0,
      anchor: () => ({ tailOf: GROUP }),
      now: () => NOW,
    })
    inserts.set('master', 0, { type: 'drive' })
    inserts.set('master', 2, { type: 'eq' })
    // A lower slot added later goes before the next live one, not to the tail.
    inserts.set('master', 1, { type: 'gate' })
    const spawned = port.sent.flatMap((s) =>
      s.op === '/s_new' ? [[s.def, s.action, s.target]] : [],
    )
    expect(spawned).toEqual([
      ['usyn-insert-drive', 1, GROUP],
      ['usyn-insert-eq', 1, GROUP],
      ['usyn-insert-gate', 2, 5001],
    ])
    port.sent.length = 0
    inserts.move('master', 0, 2)
    expect(inserts.slots('master').map((slot) => slot?.type ?? null)).toEqual([
      'gate',
      'eq',
      'drive',
      null,
    ])
    expect(port.sent).toEqual([
      {
        op: 'bundle',
        timetag: 1n,
        messages: [
          { address: '/g_tail', args: [GROUP, 5000] },
          { address: '/n_before', args: [5001, 5000] },
          { address: '/n_before', args: [5002, 5001] },
        ],
      },
    ])
    // The engines' chains are untouched by a bus chain's.
    expect(inserts.slots('fm').every((slot) => slot === null)).toBe(true)
  })

  it('a chain with no bus on this scsynth (the master’s on a mono output, #190) keeps its insert in the slot and spawns nothing', () => {
    const port = new FakePort()
    const inserts = new InsertChains({
      port: () => port,
      bus: () => {
        throw new Error("the master's inserts need a stereo output")
      },
      anchor: () => ({ tailOf: 999_990_018 }),
      now: () => NOW,
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(inserts.set('master', 0, { type: 'drive' }).type).toBe('drive')
      inserts.spawnAll()
      expect(port.sent).toEqual([])
      expect(inserts.nodeOf('master', 0)).toBeNull()
      expect(inserts.slots('master')[0]?.type).toBe('drive')
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/need a stereo output/))
    } finally {
      logged.mockRestore()
    }
  })

  it('with SC off it keeps the slots, and a new tree gets every chain in order, undimmed', () => {
    const { inserts } = chains(null)
    inserts.set('fm', 0, { type: 'drive', bypass: true })
    inserts.set('fm', 1, { type: 'eq' })
    const port = new FakePort()
    const live = new InsertChains({
      port: () => port,
      bus: busOf,
      anchor: anchorOf,
      now: () => NOW,
    })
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

describe('InsertChains delta listen (#174)', () => {
  /** Chains with one live drive in fm's slot 0 and an eq in slot 1, sends cleared, delta on slot 0. */
  function listening() {
    let ended = 0
    const port = new FakePort()
    const inserts = new InsertChains({
      port: () => port,
      bus: busOf,
      anchor: anchorOf,
      now: () => NOW,
      onDeltaEnd: () => {
        ended += 1
      },
    })
    inserts.set('fm', 0, { type: 'drive' })
    inserts.set('fm', 1, { type: 'eq' })
    inserts.setDelta({ engine: 'fm', slot: 0 })
    port.sent.length = 0
    return { inserts, port, ended: () => ended }
  }

  it('turns the node’s delta on, and moving it to another insert turns the first one off: one at a time', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive' })
    inserts.set('subtractive', 2, { type: 'gate' })
    port.sent.length = 0
    expect(inserts.delta()).toBeNull()
    inserts.setDelta({ engine: 'fm', slot: 0 })
    expect(port.sent).toEqual([{ op: '/n_set', node: 5000, params: { delta: 1 } }])
    expect(inserts.delta()).toEqual({ engine: 'fm', slot: 0 })
    port.sent.length = 0
    inserts.setDelta({ engine: 'fm', slot: 0 })
    expect(port.sent).toEqual([])
    inserts.setDelta({ engine: 'subtractive', slot: 2 })
    expect(port.sent).toEqual([
      { op: '/n_set', node: 5000, params: { delta: 0 } },
      { op: '/n_set', node: 5001, params: { delta: 1 } },
    ])
    port.sent.length = 0
    inserts.setDelta(null)
    expect(port.sent).toEqual([{ op: '/n_set', node: 5001, params: { delta: 0 } }])
    expect(inserts.delta()).toBeNull()
  })

  it('a bypassed insert can be listened to (its delta is silence); an empty slot, a bad slot or no tree cannot', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'drive', bypass: true })
    inserts.setDelta({ engine: 'fm', slot: 0 })
    expect(inserts.delta()).toEqual({ engine: 'fm', slot: 0 })
    expect(() => inserts.setDelta({ engine: 'fm', slot: 1 })).toThrow(/no insert/)
    expect(() => inserts.setDelta({ engine: 'fm', slot: 4 })).toThrow(RangeError)
    expect(inserts.delta()).toEqual({ engine: 'fm', slot: 0 })
    const off = chains(null).inserts
    off.set('fm', 0, { type: 'drive' })
    expect(() => off.setDelta({ engine: 'fm', slot: 0 })).toThrow(/SuperCollider/)
    expect(off.delta()).toBeNull()
    inserts.treeGone()
    port.sent.length = 0
    expect(() => inserts.setDelta({ engine: 'fm', slot: 0 })).toThrow(/SuperCollider/)
    expect(port.sent).toEqual([])
  })

  it('a filled slot with no node is refused in the check, so a request carrying it changes nothing', () => {
    // A slot filled with SC off, then a tree whose spawn never reached it.
    let port: FakePort | null = null
    const inserts = new InsertChains({
      port: () => port,
      bus: busOf,
      anchor: anchorOf,
      now: () => NOW,
    })
    inserts.set('fm', 0, { type: 'drive' })
    port = new FakePort()
    expect(() => inserts.assertDelta({ engine: 'fm', slot: 0 })).toThrow(/silent/)
    // As the rack checks a set: its own copy of the slots, the insert moved by the set.
    const moved = [null, ...inserts.slots('fm').slice(0, 3)]
    expect(() => inserts.assertDelta({ engine: 'fm', slot: 1 }, moved)).toThrow(/silent/)
    // A set that puts a new insert there spawns its node: the check lets it through.
    const retyped = [...inserts.slots('fm')]
    retyped[0] = inserts.prepare(retyped[0] ?? null, { type: 'eq' })
    expect(() => inserts.assertDelta({ engine: 'fm', slot: 0 }, retyped)).not.toThrow()
    expect(port.sent).toEqual([])
  })

  it('an insert whose def this boot could not install has no delta: refused, nothing sent', () => {
    const { inserts, port } = chains()
    inserts.set('fm', 0, { type: 'phaser' })
    // A new tree on a scsynth that failed the phaser: the slot stays, its node is never built.
    port.synthDefFailures = [{ def: 'usyn-insert-phaser', error: 'boom' }]
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    inserts.spawnAll()
    logged.mockRestore()
    port.sent.length = 0
    expect(() => inserts.setDelta({ engine: 'fm', slot: 0 })).toThrow(/unavailable: boom/)
    expect(inserts.delta()).toBeNull()
    expect(port.sent).toEqual([])
  })

  it('a knob, or a change to another slot, leaves it on', () => {
    const { inserts, port, ended } = listening()
    inserts.set('fm', 0, { params: { driveDb: 20, mix: 0.5 } })
    inserts.set('fm', 1, { bypass: true })
    expect(inserts.delta()).toEqual({ engine: 'fm', slot: 0 })
    expect(port.sent).toEqual([
      { op: '/n_set', node: 5000, params: { driveDb: 20, mix: 0.5 } },
      { op: '/n_set', node: 5001, params: { bypass: 1 } },
    ])
    expect(ended()).toBe(0)
  })

  it('bypassing the insert ends it, in the same /n_set', () => {
    const { inserts, port, ended } = listening()
    inserts.set('fm', 0, { bypass: true })
    expect(port.sent).toEqual([{ op: '/n_set', node: 5000, params: { bypass: 1, delta: 0 } }])
    expect(inserts.delta()).toBeNull()
    expect(ended()).toBe(1)
  })

  it('removing or replacing the insert ends it before the fade, so the fade goes to the dry and not to silence', () => {
    const removed = listening()
    removed.inserts.clear('fm', 0)
    expect(removed.port.sent.slice(0, 2)).toEqual([
      { op: '/n_set', node: 5000, params: { delta: 0 } },
      { op: '/n_set', node: 5000, params: { bypass: 1 } },
    ])
    expect(removed.inserts.delta()).toBeNull()
    expect(removed.ended()).toBe(1)

    const replaced = listening()
    replaced.inserts.set('fm', 0, { type: 'gate' })
    expect(replaced.port.sent.slice(0, 2)).toEqual([
      { op: '/n_set', node: 5000, params: { delta: 0 } },
      { op: '/n_set', node: 5000, params: { bypass: 1 } },
    ])
    expect(replaced.port.sent).toContainEqual(
      expect.objectContaining({ op: '/s_new', def: 'usyn-insert-gate' }),
    )
    expect(replaced.inserts.delta()).toBeNull()
  })

  it('a move in its engine ends it; a move in another engine does not', () => {
    const elsewhere = listening()
    elsewhere.inserts.set('subtractive', 0, { type: 'tape' })
    elsewhere.inserts.set('subtractive', 1, { type: 'eq' })
    elsewhere.inserts.move('subtractive', 0, 1)
    expect(elsewhere.inserts.delta()).toEqual({ engine: 'fm', slot: 0 })

    const moved = listening()
    moved.inserts.move('fm', 1, 0)
    expect(moved.port.sent[0]).toEqual({ op: '/n_set', node: 5000, params: { delta: 0 } })
    expect(moved.inserts.delta()).toBeNull()
    expect(moved.ended()).toBe(1)
  })

  it('a rebuilt tree, a CmdPeriod or leaving the tree ends it; a new node never starts in delta', () => {
    const rebuilt = listening()
    rebuilt.inserts.spawnAll()
    expect(rebuilt.inserts.delta()).toBeNull()
    expect(rebuilt.ended()).toBe(1)
    for (const sent of rebuilt.port.sent) {
      if (sent.op === '/s_new') expect(sent.params.delta).toBeUndefined()
    }

    const gone = listening()
    gone.inserts.treeGone()
    expect(gone.port.sent).toEqual([])
    expect(gone.inserts.delta()).toBeNull()
    expect(gone.ended()).toBe(1)

    const left = listening()
    left.inserts.retireAll()
    expect(left.port.sent[0]).toEqual({ op: '/n_set', node: 5000, params: { delta: 0 } })
    expect(left.inserts.delta()).toBeNull()
  })

  it('endDelta(engine) ends it only when it is on that engine (a preset load)', () => {
    const { inserts, port, ended } = listening()
    inserts.endDelta('subtractive')
    expect(inserts.delta()).toEqual({ engine: 'fm', slot: 0 })
    inserts.endDelta('fm')
    expect(port.sent).toEqual([{ op: '/n_set', node: 5000, params: { delta: 0 } }])
    expect(inserts.delta()).toBeNull()
    expect(ended()).toBe(1)
  })
})
