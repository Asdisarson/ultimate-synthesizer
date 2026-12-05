import { ENGINES, type EngineId, getEngine } from '@usyn/sc-core/engines'
import { describe, expect, it } from 'vitest'
import {
  cellsFor,
  ENVELOPE_MIN_CELLS,
  panelLayout,
  SLIDER_MAX_COLUMNS,
  SLIDER_MAX_ROWS,
  sliderLayout,
} from './panel-layout.js'

const ids = (engine: EngineId) =>
  panelLayout(getEngine(engine)).rows.map((row) => row.groups.map((group) => group.id))

const rowCells = (row: { groups: readonly { cells: number }[] }) =>
  row.groups.reduce((sum, group) => sum + group.cells, 0)

describe('panelLayout', () => {
  it('puts the sound on the first row and envelope + amp on the second, for every engine', () => {
    expect(ids('subtractive')).toEqual([
      ['source', 'tone'],
      ['env', 'amp'],
    ])
    expect(ids('fm')).toEqual([
      ['source', 'tone', 'motion'],
      ['env', 'amp'],
    ])
    expect(ids('granular')).toEqual([
      ['source', 'motion'],
      ['env', 'amp'],
    ])
    for (const engine of ENGINES) {
      const layout = panelLayout(engine)
      expect(layout.rows).toHaveLength(2)
      const placed = layout.rows.flatMap((row) => row.groups.flatMap((g) => g.params))
      expect(placed.map((p) => p.id)).toEqual(engine.params.map((p) => p.id)) // catalog order, none lost
    }
  })

  it('stretches the envelope drawing so both rows hold the same cells — shared column pitch', () => {
    const subtractive = panelLayout(getEngine('subtractive'))
    const [sound, shape] = subtractive.rows
    // Seven source knobs, Sync and its two (#197), four tone knobs.
    expect(rowCells(sound ?? { groups: [] })).toBe(14)
    expect(rowCells(shape ?? { groups: [] })).toBe(14)
    expect(shape?.groups[0]?.envelopeCells).toBe(ENVELOPE_MIN_CELLS + 6)
    expect(subtractive.rowCells).toBe(14)
  })

  it('never shrinks the envelope below its minimum when the sound row is lighter', () => {
    const fm = panelLayout(getEngine('fm'))
    expect(fm.rows[1]?.groups[0]?.envelopeCells).toBe(ENVELOPE_MIN_CELLS)
    expect(fm.rowCells).toBe(ENVELOPE_MIN_CELLS + 4 + 1) // env knobs + drawing + level
  })

  it('reports the sound row, whose column pitch the Amp module takes', () => {
    expect(panelLayout(getEngine('subtractive'))).toMatchObject({ soundCells: 14, soundModules: 2 })
    expect(panelLayout(getEngine('fm'))).toMatchObject({ soundCells: 5, soundModules: 3 })
    for (const engine of ENGINES) {
      const layout = panelLayout(engine)
      expect(layout.soundModules).toBe(layout.rows[0]?.groups.length)
      expect(layout.rows[1]?.groups.at(-1)?.id).toBe('amp') // Amp closes the second row
    }
  })

  it('reports the busiest row for the width limit, and whether a sample module sits on top', () => {
    const sampler = panelLayout(getEngine('sampler'))
    expect(sampler.hasSample).toBe(true)
    expect(panelLayout(getEngine('physical')).hasSample).toBe(false)
    for (const engine of ENGINES) {
      const layout = panelLayout(engine)
      const busiest = Math.max(...layout.rows.map(rowCells))
      expect(layout.rowCells).toBe(busiest)
      expect(layout.rowModules).toBeGreaterThanOrEqual(2)
    }
  })
})

describe('cellsFor', () => {
  it('gives knobs and switches one cell and a choice room for its segments', () => {
    const physical = getEngine('physical')
    const model = physical.params.find((p) => p.id === 'model')
    const brightness = physical.params.find((p) => p.id === 'brightness')
    expect(model && cellsFor(model)).toBeGreaterThanOrEqual(2)
    expect(brightness && cellsFor(brightness)).toBe(1)
  })

  it("draws a picture in a row's spare cells, and only there (#216)", () => {
    const drum = panelLayout(getEngine('drum'))
    const env = drum.rows[1]?.groups.find((group) => group.id === 'env')
    expect(env?.picture?.kind).toBe('drumDecays')
    // The picture takes the slack: both rows hold the same cells, as with an envelope.
    const total = (row: number) =>
      drum.rows[row]?.groups.reduce((sum, group) => sum + group.cells, 0)
    expect(total(1)).toBe(total(0))
    expect(panelLayout(getEngine('fm4')).rows[0]?.groups[0]?.picture?.kind).toBe('fm4Algorithm')
    // No picture where an envelope already has the room, or the row has none to spare.
    for (const id of ['subtractive', 'organ', 'fm'] as const) {
      const layout = panelLayout(getEngine(id))
      expect(layout.rows.flatMap((row) => row.groups).some((group) => group.picture)).toBe(false)
    }
  })
})

describe('the sliders view: every param a row, a long group in balanced columns', () => {
  it('loses no param and keeps their order, on every engine', () => {
    for (const engine of ENGINES) {
      const layout = sliderLayout(engine)
      const ids = layout.groups.flatMap((group) => group.columns.flat().map((param) => param.id))
      expect([...ids].sort(), engine.id).toEqual(engine.params.map((param) => param.id).sort())
      for (const group of layout.groups) {
        expect(group.columns.flat(), `${engine.id} ${group.id}`).toEqual(group.params)
      }
    }
  })

  it('no column is over the cap, and no engine needs more columns than 1280 px holds', () => {
    for (const engine of ENGINES) {
      const layout = sliderLayout(engine)
      for (const group of layout.groups) {
        expect(group.columns.length, `${engine.id} ${group.id}`).toBeGreaterThan(0)
        for (const column of group.columns) {
          expect(column.length, `${engine.id} ${group.id}`).toBeLessThanOrEqual(SLIDER_MAX_ROWS)
          expect(column.length).toBeGreaterThan(0)
        }
      }
      expect(layout.columns, engine.id).toBe(
        layout.groups.reduce((sum, group) => sum + group.columns.length, 0),
      )
      expect(layout.columns, engine.id).toBeLessThanOrEqual(SLIDER_MAX_COLUMNS)
      expect(layout.rows, engine.id).toBe(
        Math.max(...layout.groups.flatMap((group) => group.columns.map((c) => c.length))),
      )
    }
  })

  it("FM 4's twelve envelope knobs are two columns of six", () => {
    const env = sliderLayout(getEngine('fm4')).groups.find((group) => group.id === 'env')
    expect(env?.columns.map((column) => column.length)).toEqual([6, 6])
  })

  it('a group that fits is one column', () => {
    const layout = sliderLayout(getEngine('fm'))
    expect(layout.groups.every((group) => group.columns.length === 1)).toBe(true)
  })
})
