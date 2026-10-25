import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../engines/catalog.js'
import { NODE_ID_BASE } from './allocators.js'
import { ENGINES_GROUP, engineGroupId, engineGroupIds } from './layout.js'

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

  it('stays clear of sclang’s node ids (4 clients × 2^26) and Node’s own blocks', () => {
    const ids = [ENGINES_GROUP, ...engineGroupIds()]
    for (const id of ids) {
      expect(id).toBeGreaterThan(4 * 2 ** 26)
      expect(id).toBeLessThan(NODE_ID_BASE)
    }
  })
})
