import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../engines/catalog.js'
import { NODE_ID_BASE } from './allocators.js'
import {
  BENCH_GROUP,
  CLICK_GROUP,
  ENGINES_GROUP,
  engineGroupId,
  engineGroupIds,
  INSERT_SLOTS,
  LATER_ENGINE_GROUPS,
  LATER_STRIP_NODES,
  MASTER_INSERTS_GROUP,
  MODULATION_GROUP,
  RECORDER_GROUP,
  RETURN_INSERTS_GROUP,
  RETURNS_GROUP,
  SCOPE_TAP_NODE,
  STRIPS_GROUP,
  stripNodeId,
  stripNodeIds,
} from './layout.js'

describe('node tree layout', () => {
  it('puts the engines parent group at 999_990_000', () => {
    expect(ENGINES_GROUP).toBe(999_990_000)
  })

  it('gives each engine its own child group, in engine-rail order', () => {
    // The first seven keep the ids they always had; an engine past them takes
    // its ids from a block of its own (#193).
    expect(ENGINE_IDS.slice(0, 7).map(engineGroupId)).toEqual([
      999_990_001, 999_990_002, 999_990_003, 999_990_004, 999_990_005, 999_990_006, 999_990_007,
    ])
    expect(ENGINE_IDS.slice(7).map(engineGroupId)).toEqual(
      ENGINE_IDS.slice(7).map((_, i) => LATER_ENGINE_GROUPS + i),
    )
    expect(LATER_ENGINE_GROUPS).toBe(999_990_020)
    expect(engineGroupIds()).toEqual(ENGINE_IDS.map(engineGroupId))
  })

  it('puts the modulation group right before the engines (#92)', () => {
    expect(MODULATION_GROUP).toBe(999_989_999)
    expect(MODULATION_GROUP).toBeLessThan(ENGINES_GROUP)
    expect(MODULATION_GROUP).toBeGreaterThan(4 * 2 ** 26)
  })

  it('gives the channel strips their own group after the engines, one node per engine (#87), and the returns theirs (#91)', () => {
    expect(STRIPS_GROUP).toBe(999_990_008)
    expect(RETURNS_GROUP).toBe(999_990_009)
    expect(ENGINE_IDS.slice(0, 7).map(stripNodeId)).toEqual([
      999_990_010, 999_990_011, 999_990_012, 999_990_013, 999_990_014, 999_990_015, 999_990_016,
    ])
    expect(ENGINE_IDS.slice(7).map(stripNodeId)).toEqual(
      ENGINE_IDS.slice(7).map((_, i) => LATER_STRIP_NODES + i),
    )
    expect(LATER_STRIP_NODES).toBe(999_990_040)
    expect(stripNodeIds()).toEqual(ENGINE_IDS.map(stripNodeId))
  })

  it('never reuses an id: groups, strips and the scope tap are all distinct', () => {
    const ids = [
      MODULATION_GROUP,
      ENGINES_GROUP,
      ...engineGroupIds(),
      STRIPS_GROUP,
      RETURNS_GROUP,
      ...stripNodeIds(),
      RETURN_INSERTS_GROUP,
      MASTER_INSERTS_GROUP,
      BENCH_GROUP,
      SCOPE_TAP_NODE,
      RECORDER_GROUP,
      CLICK_GROUP,
    ]
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('the Bench’s group (#231) sits past both later blocks and under the scope tap', () => {
    expect(BENCH_GROUP).toBe(999_990_060)
    expect(BENCH_GROUP).toBeGreaterThanOrEqual(LATER_STRIP_NODES + 20)
    expect(BENCH_GROUP).toBeLessThan(SCOPE_TAP_NODE)
  })

  it('the recorder’s group and the click’s sit past the scope tap, in that order at the root tail (#133)', () => {
    expect(RECORDER_GROUP).toBe(999_990_101)
    expect(CLICK_GROUP).toBe(999_990_102)
    expect(RECORDER_GROUP).toBeGreaterThan(SCOPE_TAP_NODE)
    expect(CLICK_GROUP).toBeGreaterThan(RECORDER_GROUP)
    expect(CLICK_GROUP).toBeLessThan(NODE_ID_BASE)
  })

  it('gives each strip four insert slots (#88, #90)', () => {
    expect(INSERT_SLOTS).toBe(4)
  })

  it('has room for twenty engines past the seventh: both blocks end before the scope tap and never meet', () => {
    expect(Math.max(...engineGroupIds())).toBeLessThan(LATER_STRIP_NODES)
    expect(LATER_ENGINE_GROUPS + 20).toBeLessThanOrEqual(LATER_STRIP_NODES)
    expect(LATER_STRIP_NODES + 20).toBeLessThanOrEqual(SCOPE_TAP_NODE)
    expect(Math.max(...stripNodeIds())).toBeLessThan(SCOPE_TAP_NODE)
    expect(LATER_ENGINE_GROUPS).toBeGreaterThan(MASTER_INSERTS_GROUP)
  })

  it('stays clear of sclang’s node ids (4 clients × 2^26) and Node’s own blocks', () => {
    const ids = [ENGINES_GROUP, ...engineGroupIds(), STRIPS_GROUP, ...stripNodeIds()]
    for (const id of ids) {
      expect(id).toBeGreaterThan(4 * 2 ** 26)
      expect(id).toBeLessThan(NODE_ID_BASE)
    }
  })

  it('the insert groups (#190) take ids no strip or engine group has, however the rail grows up to them', () => {
    const taken = new Set([
      ENGINES_GROUP,
      MODULATION_GROUP,
      STRIPS_GROUP,
      RETURNS_GROUP,
      ...engineGroupIds(),
      ...stripNodeIds(),
    ])
    expect(taken.has(RETURN_INSERTS_GROUP)).toBe(false)
    expect(taken.has(MASTER_INSERTS_GROUP)).toBe(false)
    expect(RETURN_INSERTS_GROUP).not.toBe(MASTER_INSERTS_GROUP)
  })
})
