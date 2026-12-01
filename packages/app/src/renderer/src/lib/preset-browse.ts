/**
 * What the preset browser lists (#218): the engine's presets in sections,
 * narrowed by what is typed. Recents come first and cross engines (a row says
 * its engine); then the engine's starred presets, its factory ones, the
 * user's. A starred preset shows under Favourites and stays in its own section.
 */
import { type EngineDef, type EngineId, getEngine } from '@usyn/sc-core/engines'
import type { RecentPreset, UiPrefs } from '../../../shared/ui-prefs.js'

export interface BrowseRow {
  readonly engine: EngineId
  readonly name: string
  readonly starred: boolean
  /** The user's tags on it (#219). */
  readonly tags: readonly string[]
  /** The engine's label, on a row that is not the browsed engine's (a recent). */
  readonly from?: string
}

export interface BrowseSection {
  readonly id: 'recent' | 'favourites' | 'factory' | 'user'
  readonly title: string
  readonly rows: readonly BrowseRow[]
}

/** Every word typed is in the name or is the start of one of the row's tags. */
const matches = (row: BrowseRow, query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const name = row.name.toLowerCase()
  return words.every((word) => name.includes(word) || row.tags.some((tag) => tag.startsWith(word)))
}

/** The sections with at least one row, in order. `query` is matched anywhere in a name, any case. */
export function browsePresets(
  engine: EngineDef,
  userNames: readonly string[],
  prefs: Pick<UiPrefs, 'favourites' | 'recents'> & Partial<Pick<UiPrefs, 'tags'>>,
  query: string,
): BrowseSection[] {
  const text = query.trim()
  const starredOn = (id: EngineId) => new Set(prefs.favourites[id] ?? [])
  const mine = starredOn(engine.id)
  const known = new Set([...engine.presets.map((preset) => preset.name), ...userNames])
  // An own key only: a preset named "constructor" has no tags, not Object's function.
  const tagsOf = (id: EngineId, name: string): readonly string[] => {
    const byName = prefs.tags?.[id]
    return byName && Object.hasOwn(byName, name) ? (byName[name] ?? []) : []
  }
  const row = (name: string): BrowseRow => ({
    engine: engine.id,
    name,
    starred: mine.has(name),
    tags: tagsOf(engine.id, name),
  })
  // A recent whose preset is gone (a deleted user preset of this engine) is left out.
  const recents = prefs.recents
    .filter((recent: RecentPreset) => recent.engine !== engine.id || known.has(recent.name))
    .map(
      (recent): BrowseRow => ({
        engine: recent.engine,
        name: recent.name,
        starred: starredOn(recent.engine).has(recent.name),
        tags: tagsOf(recent.engine, recent.name),
        ...(recent.engine !== engine.id && { from: getEngine(recent.engine).label }),
      }),
    )
  const sections: BrowseSection[] = [
    { id: 'recent', title: 'Recent', rows: recents },
    {
      id: 'favourites',
      title: 'Favourites',
      rows: [...known].filter((name) => mine.has(name)).map(row),
    },
    { id: 'factory', title: 'Factory', rows: engine.presets.map((preset) => row(preset.name)) },
    { id: 'user', title: 'User', rows: userNames.map(row) },
  ]
  return sections
    .map((section) => ({ ...section, rows: section.rows.filter((r) => matches(r, text)) }))
    .filter((section) => section.rows.length > 0)
}
