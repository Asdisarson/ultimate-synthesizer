/**
 * How the engine panel lays out its parameter groups: always two rows — the
 * sound (source, tone, motion) over its shape (envelope, amp) — so the panel's
 * height depends only on whether a sample module sits on top, never on how
 * flex-wrap happens to break at a given width. Columns line up across the rows
 * instead of nearly lining up: the Amp module is sized to one column of the
 * sound row (controls.css), so its knob sits under that row's last knob, and
 * the envelope drawing stretches so both rows hold the same number of knob
 * cells — where the rows also hold the same number of modules, every column of
 * the envelope row shares the sound row's pitch.
 */
import { type EngineDef, PARAM_GROUPS, type ParamDef, type ParamGroup } from '@usyn/sc-core/engines'

/** The envelope drawing's narrowest width, in knob cells. */
export const ENVELOPE_MIN_CELLS = 3

const ROW_OF_GROUP: Readonly<Record<(typeof PARAM_GROUPS)[number]['id'], 0 | 1>> = {
  source: 0,
  tone: 0,
  motion: 0,
  env: 1,
  amp: 1,
}

export interface GroupLayout {
  readonly id: ParamGroup
  readonly label: string
  readonly params: readonly ParamDef[]
  /** Knob cells the group spans, its envelope drawing included. */
  readonly cells: number
  /** The envelope drawing's width in knob cells; 0 for groups without one. */
  readonly envelopeCells: number
  /**
   * A picture of the group's own settings drawn in the row's spare cells
   * (#216): the Drum's decays, FM 4's algorithm. Only where the row has the
   * room already, so no panel grows for one.
   */
  readonly picture?: { readonly kind: PanelPicture; readonly cells: number }
}

export type PanelPicture = 'drumDecays' | 'fm4Algorithm'

/** Which group of which engine carries a picture, and the fewest spare cells it is worth drawing in. */
const PICTURES: readonly {
  readonly engine: string
  readonly group: ParamGroup
  readonly kind: PanelPicture
  readonly minCells: number
}[] = [
  { engine: 'drum', group: 'env', kind: 'drumDecays', minCells: 3 },
  { engine: 'fm4', group: 'source', kind: 'fm4Algorithm', minCells: 1 },
]

export interface RowLayout {
  readonly groups: readonly GroupLayout[]
}

export interface PanelLayout {
  readonly rows: readonly RowLayout[]
  /** Cells in the busiest row — with `rowModules`, what bounds the knob size by width. */
  readonly rowCells: number
  /** Modules in that row. */
  readonly rowModules: number
  /** Knob cells and modules in the sound row (the first) — its column pitch sizes Amp. */
  readonly soundCells: number
  readonly soundModules: number
  readonly hasSample: boolean
}

/** How many knob cells a param's control takes in its group. */
export function cellsFor(param: ParamDef): number {
  return param.kind === 'choice' ? Math.max(2, (param.choices?.length ?? 2) * 0.75) : 1
}

const sumCells = (params: readonly ParamDef[]) => params.reduce((sum, p) => sum + cellsFor(p), 0)

export function panelLayout(engine: EngineDef): PanelLayout {
  // The drawn ADSR needs its four params: the Drum's Envelope group is decays only (#194).
  const hasAdsr = ['attack', 'decay', 'sustain', 'release'].every((id) =>
    engine.params.some((p) => p.id === id),
  )
  const envelopeBase = hasAdsr ? ENVELOPE_MIN_CELLS : 0
  const groups = PARAM_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    row: ROW_OF_GROUP[group.id],
    params: engine.params.filter((p) => p.group === group.id),
  })).filter((group) => group.params.length > 0)

  const baseCells = (group: (typeof groups)[number]) =>
    sumCells(group.params) + (group.id === 'env' ? envelopeBase : 0)
  const rowTotals = [0, 1].map((row) =>
    groups.filter((g) => g.row === row).reduce((sum, g) => sum + baseCells(g), 0),
  )
  const rowCells = Math.max(...rowTotals)

  const rows = [0, 1].map((row) => {
    const slack = rowCells - (rowTotals[row] ?? 0)
    return {
      groups: groups
        .filter((g) => g.row === row)
        .map((g): GroupLayout => {
          const envelopeCells = g.id === 'env' && hasAdsr ? ENVELOPE_MIN_CELLS + slack : 0
          // The envelope drawing has the row's slack where there is one; a picture has it otherwise.
          const wanted = PICTURES.find((p) => p.engine === engine.id && p.group === g.id)
          const picture =
            wanted && envelopeCells === 0 && slack >= wanted.minCells
              ? { kind: wanted.kind, cells: slack }
              : undefined
          return {
            id: g.id,
            label: g.label,
            params: g.params,
            cells: sumCells(g.params) + envelopeCells + (picture?.cells ?? 0),
            envelopeCells,
            ...(picture && { picture }),
          }
        }),
    }
  })

  const busiest = rowTotals.indexOf(rowCells)
  return {
    rows,
    rowCells,
    rowModules: rows[busiest]?.groups.length ?? 1,
    soundCells: rowTotals[0] ?? 0,
    soundModules: rows[0]?.groups.length ?? 0,
    hasSample: engine.needs.includes('sample'),
  }
}
