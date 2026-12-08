/**
 * The engine panel's K2 grid view (Settings, Engine view): the engine's params
 * four wide, sixteen a page, in the order the Xone:K2's Engine mode holds them
 * (lib/panel-layout.ts `k2GridPages`): the four encoders on top, then three
 * rows of pots. A knob on screen sits where its K2 control is. A slot past the
 * engine's last param is an empty cell that keeps its place, so the columns
 * stay lined up with the hardware.
 *
 * The page is the panel's to choose (`page`): the K2's own while one is turning
 * the engine's params, else the pager's. The grid draws what it is given; the
 * controls are the panel's `ParamControl`s, handed in.
 */
import type { EngineDef, ParamDef } from '@usyn/sc-core/engines'
import type { ReactNode } from 'react'
import { K2_GRID_ROW_LABELS, k2GridPage, k2PagerText } from '../lib/panel-layout.js'
import { keepFocus } from './sequencer/TrackList.js'

export function K2Grid({
  engine,
  page,
  pages,
  byK2,
  onPage,
  control,
}: {
  engine: EngineDef
  /** 0-based, within `pages`. */
  page: number
  pages: number
  /** A K2 is turning this engine's params: it holds the page, the pager only shows it. */
  byK2: boolean
  onPage: (page: number) => void
  control: (param: ParamDef) => ReactNode
}) {
  const grid = k2GridPage(engine, page)
  const holder = byK2 ? 'The K2 turns the page' : undefined
  return (
    <section className="module k2-grid" aria-label="K2 grid" data-page={page} data-by-k2={byK2}>
      {pages > 1 && (
        <div className="k2-pager">
          {/* Nothing here takes focus: musical typing owns the keyboard. */}
          <button
            type="button"
            className="k2-pager-button"
            aria-label="Previous page"
            title={holder ?? 'Previous page'}
            disabled={byK2 || page <= 0}
            onMouseDown={keepFocus}
            onClick={() => onPage(page - 1)}
          >
            ‹
          </button>
          <span className="k2-pager-text" aria-live="polite">
            {k2PagerText(page, pages)}
          </span>
          <button
            type="button"
            className="k2-pager-button"
            aria-label="Next page"
            title={holder ?? 'Next page'}
            disabled={byK2 || page >= pages - 1}
            onMouseDown={keepFocus}
            onClick={() => onPage(page + 1)}
          >
            ›
          </button>
        </div>
      )}
      <div className="k2-rows">
        {grid.rows.map((cells, row) => (
          <div className="k2-row" key={K2_GRID_ROW_LABELS[row]} data-row={row}>
            <span className="k2-row-label">{K2_GRID_ROW_LABELS[row]}</span>
            {cells.map((param, column) => (
              <div
                className="k2-cell"
                // A column of a row is its place whatever it holds.
                // biome-ignore lint/suspicious/noArrayIndexKey: the cell's place is its identity
                key={column}
                data-column={column}
                data-empty={param ? undefined : true}
              >
                {param && control(param)}
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  )
}
