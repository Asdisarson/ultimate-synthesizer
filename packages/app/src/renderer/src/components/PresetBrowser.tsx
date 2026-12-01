/**
 * The preset browser (#218): the engine's presets as a list to search, with a
 * star on each and the presets loaded last across engines on top. It sits
 * beside the preset bar's select, which stays what it was. The search field
 * is a text field and takes focus when the browser opens (it opens on a
 * press that asked for it); a pick closes it and hands focus back.
 */
import type { EngineDef, EngineId } from '@usyn/sc-core/engines'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cleanTags, withFavourite, withTags } from '../../../shared/ui-prefs.js'
import { type BrowseRow, browsePresets } from '../lib/preset-browse.js'
import { inputActions, useInput } from '../state/app-stores.js'
import { selectUi } from '../state/input.js'
import { usyn } from '../usyn-client.js'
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

  // The row whose tags are being typed (#219), as `section:engine:name`: a preset can sit in
  // several sections (a starred recent), and only the row pressed opens its field. Two fields
  // would take focus from each other, and each closes when it loses it.
  const [tagging, setTagging] = useState<string | null>(null)
  // What the last export or import did, said in the browser's foot.
  const [filed, setFiled] = useState<
    | { readonly kind: 'exported'; readonly file: string }
    | { readonly kind: 'imported'; readonly name: string }
    | { readonly kind: 'failed'; readonly reason: string }
    | null
  >(null)
  const failed = (err: unknown) =>
    setFiled({ kind: 'failed', reason: err instanceof Error ? err.message : String(err) })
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
                    {row.tags.length > 0 && (
                      <span className="preset-tags">{row.tags.join(' · ')}</span>
                    )}
                    {row.from && <span className="preset-pick-from">{row.from}</span>}
                  </button>
                  <button
                    type="button"
                    className="preset-tag"
                    aria-label={`Tags of ${row.name}`}
                    title="Tags: words to find this preset by"
                    onClick={() => setTagging(`${section.id}:${row.engine}:${row.name}`)}
                  >
                    #
                  </button>
                  {tagging === `${section.id}:${row.engine}:${row.name}` && (
                    <input
                      className="preset-tag-field"
                      type="text"
                      data-typing-zone
                      spellCheck={false}
                      // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to type
                      autoFocus
                      placeholder="pad, dark, slow"
                      aria-label={`Tags of ${row.name}, separated by commas`}
                      defaultValue={row.tags.join(', ')}
                      onBlur={() => setTagging(null)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          inputActions.setUi({
                            tags: withTags(
                              ui.tags,
                              row.engine,
                              row.name,
                              cleanTags(event.currentTarget.value),
                            ),
                          })
                          setTagging(null)
                        } else if (event.key === 'Escape') setTagging(null)
                        else return
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {/* Presets as files (#219): main writes, names and reads them. */}
      <div className="preset-files">
        <button
          type="button"
          className="button"
          data-action="export"
          title={`Save ${engine.label}'s knobs as they are now to a file`}
          onClick={() =>
            usyn
              .exportPreset(engine.id)
              .then((file) => setFiled({ kind: 'exported', file }), failed)
          }
        >
          Export
        </button>
        <button
          type="button"
          className="button"
          data-action="import"
          title="Load a preset from a file, as a new preset of its engine"
          onClick={() =>
            usyn
              .importPreset()
              .then((done) => done && setFiled({ kind: 'imported', name: done.name }), failed)
          }
        >
          Import…
        </button>
        <span className="preset-filed" role="status">
          {filed?.kind === 'exported' && (
            <>
              Saved {filed.file}
              <button
                type="button"
                className="scope-reveal"
                onClick={() => void usyn.revealExport()}
              >
                Show in Finder
              </button>
            </>
          )}
          {filed?.kind === 'imported' && `Imported as “${filed.name}”`}
          {filed?.kind === 'failed' && `Could not: ${filed.reason}`}
        </span>
      </div>
    </div>
  )
}
