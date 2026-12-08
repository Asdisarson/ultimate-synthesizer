/**
 * How the window is laid out and what it remembers of the user's taste (#206,
 * the interface pack): one block of `settings.json`, the Mac's. Read
 * tolerantly, like the typing layout: a value this build doesn't know takes
 * its default, so a hand-edited or newer file is never set aside for it. A
 * patch replaces the whole block (the window merges before it sends).
 */
import { ENGINE_IDS, type EngineId } from '@usyn/sc-core/engines'

/** The zoom steps the Settings offer; 1 is the size the app was drawn at. */
export const UI_SCALES = [1, 1.1, 1.25] as const
export type UiScale = (typeof UI_SCALES)[number]

export const UI_DENSITIES = ['comfortable', 'compact'] as const
export type UiDensity = (typeof UI_DENSITIES)[number]

/**
 * How the engine panel draws an engine: today's knobs in two rows, every
 * parameter as a slider row, the playing view (the macro knobs large over
 * the output display), or the K2 grid (the knobs four wide, each where the
 * Xone:K2's own control for it is). The Mac window's; the control surface
 * draws knobs.
 */
export const UI_ENGINE_VIEWS = ['knobs', 'sliders', 'performance', 'k2'] as const
export type UiEngineView = (typeof UI_ENGINE_VIEWS)[number]

/** How many recently loaded presets are kept, newest first. */
export const MAX_RECENT_PRESETS = 8
/** A cap on starred presets per engine: far above any real use, so a bad file can't grow the block. */
export const MAX_FAVOURITES = 200
const MAX_NAME = 120

export interface RecentPreset {
  readonly engine: EngineId
  readonly name: string
}

export interface UiPrefs {
  /** The rail as icons only (#208). */
  readonly railNarrow: boolean
  readonly scale: UiScale
  readonly density: UiDensity
  readonly engineView: UiEngineView
  /** The first-run tour has been shown (#223). */
  readonly seenTour: boolean
  /** Starred preset names per engine (#218). */
  readonly favourites: Readonly<Partial<Record<EngineId, readonly string[]>>>
  /** The presets loaded last, newest first, across engines (#218). */
  readonly recents: readonly RecentPreset[]
  /** The user's tags on presets, per engine and preset name (#219): lower case, each once. */
  readonly tags: Readonly<Partial<Record<EngineId, Readonly<Record<string, readonly string[]>>>>>
}

export const DEFAULT_UI_PREFS: UiPrefs = {
  railNarrow: false,
  scale: 1,
  density: 'comfortable',
  engineView: 'knobs',
  seenTour: false,
  favourites: {},
  recents: [],
  tags: {},
}

const isEngine = (value: unknown): value is EngineId =>
  (ENGINE_IDS as readonly unknown[]).includes(value)
/** A preset name that is safe as a key of a plain object: never one of Object.prototype's own. */
const isName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_NAME &&
  !Object.hasOwn(Object.prototype, value)

/** Whatever was stored or sent, as a whole and valid block. Never throws. */
export function normalizeUiPrefs(value: unknown): UiPrefs {
  if (typeof value !== 'object' || value === null) return DEFAULT_UI_PREFS
  const raw = value as Record<string, unknown>
  const favourites: Partial<Record<EngineId, string[]>> = {}
  if (typeof raw.favourites === 'object' && raw.favourites !== null) {
    for (const [engine, names] of Object.entries(raw.favourites)) {
      if (!isEngine(engine) || !Array.isArray(names)) continue
      const kept = [...new Set(names.filter(isName))].slice(0, MAX_FAVOURITES)
      if (kept.length > 0) favourites[engine] = kept
    }
  }
  const recents: RecentPreset[] = []
  if (Array.isArray(raw.recents)) {
    for (const entry of raw.recents) {
      const item = entry as { engine?: unknown; name?: unknown } | null
      if (!item || !isEngine(item.engine) || !isName(item.name)) continue
      if (recents.some((r) => r.engine === item.engine && r.name === item.name)) continue
      recents.push({ engine: item.engine, name: item.name })
      if (recents.length === MAX_RECENT_PRESETS) break
    }
  }
  const tags: Partial<Record<EngineId, Record<string, string[]>>> = {}
  if (typeof raw.tags === 'object' && raw.tags !== null) {
    for (const [engine, byName] of Object.entries(raw.tags)) {
      if (!isEngine(engine) || typeof byName !== 'object' || byName === null) continue
      const kept: Record<string, string[]> = {}
      for (const [name, list] of Object.entries(byName).slice(0, MAX_FAVOURITES)) {
        const clean = isName(name) ? cleanTags(list) : []
        if (clean.length > 0) kept[name] = clean
      }
      if (Object.keys(kept).length > 0) tags[engine] = kept
    }
  }
  return {
    railNarrow: raw.railNarrow === true,
    scale: (UI_SCALES as readonly unknown[]).includes(raw.scale) ? (raw.scale as UiScale) : 1,
    density: (UI_DENSITIES as readonly unknown[]).includes(raw.density)
      ? (raw.density as UiDensity)
      : 'comfortable',
    engineView: (UI_ENGINE_VIEWS as readonly unknown[]).includes(raw.engineView)
      ? (raw.engineView as UiEngineView)
      : 'knobs',
    seenTour: raw.seenTour === true,
    favourites,
    recents,
    tags,
  }
}

/** The most tags one preset carries, and a tag's longest. */
export const MAX_TAGS = 8
const MAX_TAG = 24

/** Tags as typed ("Pad, dark  pad") made a clean list: trimmed, lower case, each once, capped. */
export function cleanTags(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const seen = new Set<string>()
  for (const part of parts) {
    if (typeof part !== 'string') continue
    const tag = part.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, MAX_TAG)
    if (tag) seen.add(tag)
    if (seen.size === MAX_TAGS) break
  }
  return [...seen]
}

/** `tags` with a preset's tags set (an empty list clears them). */
export function withTags(
  tags: UiPrefs['tags'],
  engine: EngineId,
  name: string,
  list: readonly string[],
): UiPrefs['tags'] {
  const { [name]: _dropped, ...others } = tags[engine] ?? {}
  const mine = list.length > 0 ? { ...others, [name]: [...list] } : others
  const { [engine]: _engine, ...rest } = tags
  return Object.keys(mine).length > 0 ? { ...rest, [engine]: mine } : rest
}

/** `recents` with a preset put first (and once), trimmed to the cap. */
export function withRecent(recents: readonly RecentPreset[], recent: RecentPreset): RecentPreset[] {
  return [
    recent,
    ...recents.filter((r) => !(r.engine === recent.engine && r.name === recent.name)),
  ].slice(0, MAX_RECENT_PRESETS)
}

/** `favourites` with `name` starred or unstarred on `engine`. */
export function withFavourite(
  favourites: UiPrefs['favourites'],
  engine: EngineId,
  name: string,
  on: boolean,
): UiPrefs['favourites'] {
  const others = (favourites[engine] ?? []).filter((candidate) => candidate !== name)
  const next = on ? [...others, name] : others
  const { [engine]: _dropped, ...rest } = favourites
  return next.length > 0 ? { ...rest, [engine]: next } : rest
}

/** The block without a preset that is gone: its star, its tags and its place in the recents. */
export function withoutPreset(
  prefs: UiPrefs,
  engine: EngineId,
  name: string,
): Pick<UiPrefs, 'favourites' | 'tags' | 'recents'> {
  return {
    favourites: withFavourite(prefs.favourites, engine, name, false),
    tags: withTags(prefs.tags, engine, name, []),
    recents: prefs.recents.filter((recent) => !(recent.engine === engine && recent.name === name)),
  }
}
