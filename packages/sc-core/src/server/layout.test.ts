import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../engines/catalog.js'
import { NODE_ID_BASE } from './allocators.js'
import {
  ENGINES_GROUP,
  engineGroupId,
  engineGroupIds,
  INSERT_SLOTS,
  MASTER_INSERTS_GROUP,
  MODULATION_GROUP,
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
    expect(ENGINE_IDS.map(engineGroupId)).toEqual([
      999_990_001, 999_990_002, 999_990_003, 999_990_004, 999_990_005, 999_990_006, 999_990_007,
    ])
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
    expect(ENGINE_IDS.map(stripNodeId)).toEqual([
      999_990_010, 999_990_011, 999_990_012, 999_990_013, 999_990_014, 999_990_015, 999_990_016,
    ])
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
      SCOPE_TAP_NODE,
    ]
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('gives each strip four insert slots (#88, #90)', () => {
    expect(INSERT_SLOTS).toBe(4)
  })

  it('has room for every engine: the engine groups end before STRIPS, the strips before the scope tap', () => {
    expect(Math.max(...engineGroupIds())).toBeLessThan(STRIPS_GROUP)
    expect(Math.max(...stripNodeIds())).toBeLessThan(SCOPE_TAP_NODE)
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
