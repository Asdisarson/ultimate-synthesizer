/**
 * The preset browser (#218): the engine's presets as a list to search, with a
 * star on each and the presets loaded last across engines on top. It sits
 * beside the preset bar's select, which stays what it was. The search field
 * is a text field and takes focus when the browser opens (it opens on a
 * press that asked for it); a pick closes it and hands focus back.
 */
import type { EngineDef, EngineId } from '@usyn/sc-core/engines'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { withFavourite } from '../../../shared/ui-prefs.js'
import { type BrowseRow, browsePresets } from '../lib/preset-browse.js'
import { inputActions, useInput } from '../state/app-stores.js'
import { selectUi } from '../state/input.js'
import { useDismissLayer } from './use-dismiss-layer.js'

export function PresetBrowser({
  engine,
  current,
  userNames,
  onPick,
  onClose,
}: {
  engine: EngineDef
  /** The preset the engine is on, marked in the list. */
  current: string | null
  userNames: readonly string[]
  onPick: (engine: EngineId, name: string) => void
  onClose: () => void
}) {
  const ui = useInput(selectUi)
  const [query, setQuery] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  useDismissLayer(true, onClose)
  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element
      if (!box.current?.contains(target) && !target.closest?.('.preset-browse')) onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [onClose])

  const sections = browsePresets(engine, userNames, ui, query)
  const star = (row: BrowseRow) =>
    inputActions.setUi({
      favourites: withFavourite(ui.favourites, row.engine, row.name, !row.starred),
    })

  return (
    <div ref={box} className="popover preset-browser" role="dialog" aria-label="Presets">
      <input
        ref={field}
        className="preset-search"
        type="text"
        data-typing-zone
        spellCheck={false}
        placeholder={`Search ${engine.label} presets`}
        aria-label="Search presets"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          const first = sections[0]?.rows[0]
          if (first) onPick(first.engine, first.name)
        }}
      />
      <div className="preset-list">
        {sections.length === 0 && <p className="preset-none">No preset matches “{query.trim()}”</p>}
        {sections.map((section) => (
          <section key={section.id} data-section={section.id}>
            <h4 className="preset-section">{section.title}</h4>
            <ul>
              {section.rows.map((row) => (
                <li key={`${row.engine}:${row.name}`} className="preset-row">
                  <button
                    type="button"
                    className="preset-star"
                    aria-pressed={row.starred}
                    aria-label={row.starred ? `Unstar ${row.name}` : `Star ${row.name}`}
                    onClick={() => star(row)}
                  >
                    {row.starred ? '★' : '☆'}
                  </button>
                  <button
                    type="button"
                    className="preset-pick"
                    data-current={row.engine === engine.id && row.name === current}
                    data-name={row.name}
                    onClick={() => onPick(row.engine, row.name)}
                  >
                    <span className="preset-pick-name">{row.name}</span>
                    {row.from && <span className="preset-pick-from">{row.from}</span>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}
