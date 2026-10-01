import { join } from 'node:path'
import { z } from 'zod'
import { defaultStateDir } from '../session.js'
import { type DebouncedJsonWriter, type JsonLoadOutcome, openJsonFile } from '../util/json-file.js'
import {
  ENGINE_IDS,
  ENGINES,
  type EngineDef,
  type EngineId,
  getEngine,
  type PresetDef,
  presetParams,
} from './catalog.js'
import { MAX_PRESET_NAME } from './commands.js'
import {
  factoryPreset,
  normalizeParams,
  normalizePresetName,
  type PresetEntry,
  type PresetListing,
  type PresetStatus,
  sameName,
  sameParams,
} from './presets.js'

/**
 * Engine state and user presets on disk — what makes a sound survive a
 * restart, in sc-core so the app and headless MCP share it.
 *
 * - `state.json` `{version, activeEngine, engines: {id: {params, preset, samplePath?}}}`:
 *   the active engine and each engine's last settings. Never the wheels or the
 *   pedal — those are performance gestures, not settings.
 * - `presets.json` `{version, user: {engineId: [{name, params, samplePath?, updatedAt}]}}`:
 *   the user's presets. Factory presets live in the catalog, never on disk.
 *
 * Loading is tolerant of the catalog drifting under a saved file: unknown
 * engines and params are dropped, values clamped into today's ranges, missing
 * params given their defaults, and a stale preset reference forgotten — the
 * file stays where it is. Only a file that is not JSON, not an object at the
 * top, or of another version is set aside (`.corrupt-<ts>`, see json-file.ts),
 * and one that could not be read is never overwritten: the store then keeps
 * changes in memory only (`readOnly`).
 *
 * Saves are debounced and atomic; `flush()` / `dispose()` make the last change
 * durable or reject. Reads and changes are synchronous — the rack calls them
 * on every knob move.
 */

export const STATE_FILE = 'state.json'
export const PRESETS_FILE = 'presets.json'
/** Matches the `loadSample` command's path limit. */
export const MAX_SAMPLE_PATH = 4096

const EPOCH = new Date(0).toISOString()
const DEFAULT_ENGINE: EngineId = ENGINE_IDS[0]

export interface EngineStoreOptions {
  /** Quiet period after the last change before writing. Default 250 ms. */
  readonly debounceMs?: number
  /** Failed background writes, and the first change a read-only file holds. Default: stderr. */
  readonly onError?: (err: Error) => void
  /** The clock user presets are stamped with. */
  readonly now?: () => Date
}

export interface EngineStoreLoadOutcome {
  readonly state: JsonLoadOutcome
  readonly presets: JsonLoadOutcome
}

interface EngineSlot {
  params: Record<string, number>
  preset: string | null
  samplePath: string | null
}

interface UserPreset {
  readonly name: string
  readonly params: Readonly<Record<string, number>>
  readonly samplePath?: string
  readonly updatedAt: string
}

const samplePathSchema = z.string().min(1).max(MAX_SAMPLE_PATH)
const looseRecord = z.record(z.string(), z.unknown())

/**
 * The structure each file must have to be read at all; everything inside is
 * checked field by field when it is normalized, so drift never sets a file aside.
 */
const stateFileSchema = z.object({
  version: z.literal(1).optional(),
  activeEngine: z.unknown().optional(),
  engines: z.unknown().optional(),
})
const presetsFileSchema = z.object({
  version: z.literal(1).optional(),
  user: z.unknown().optional(),
})
type StateFile = z.infer<typeof stateFileSchema>
type PresetsFile = z.infer<typeof presetsFileSchema>

/** One engine's entry in state.json: each field falls back on its own. */
const storedEngineSchema = z.object({
  params: looseRecord.catch({}),
  preset: z.string().nullable().catch(null),
  samplePath: samplePathSchema.optional().catch(undefined),
})

/** One user preset in presets.json; a preset without a usable name is dropped. */
const storedPresetSchema = z.object({
  name: z.string(),
  params: looseRecord.catch({}),
  samplePath: samplePathSchema.optional().catch(undefined),
  updatedAt: z.iso.datetime().catch(EPOCH),
})

export class EngineStore {
  /** Where the files live; null for an in-memory store. */
  readonly dir: string | null
  readonly loadOutcome: EngineStoreLoadOutcome
  readonly #stateWriter: DebouncedJsonWriter | null
  readonly #presetsWriter: DebouncedJsonWriter | null
  readonly #now: () => Date
  #active: EngineId
  readonly #slots: Record<EngineId, EngineSlot>
  readonly #user: Record<EngineId, UserPreset[]>
  #disposing: Promise<void> | null = null

  private constructor(init: {
    dir: string | null
    loadOutcome: EngineStoreLoadOutcome
    stateWriter: DebouncedJsonWriter | null
    presetsWriter: DebouncedJsonWriter | null
    now: () => Date
    state: StateFile
    presets: PresetsFile
  }) {
    this.dir = init.dir
    this.loadOutcome = init.loadOutcome
    this.#stateWriter = init.stateWriter
    this.#presetsWriter = init.presetsWriter
    this.#now = init.now
    this.#user = normalizeUserPresets(init.presets.user)
    this.#active = isEngineId(init.state.activeEngine) ? init.state.activeEngine : DEFAULT_ENGINE
    this.#slots = normalizeSlots(init.state.engines, this.#user)
  }

  /** Load (or start) the store in `dir`, default the support dir shared by app and MCP. */
  static async open(
    dir: string = defaultStateDir(),
    opts: EngineStoreOptions = {},
  ): Promise<EngineStore> {
    const writerOpts = { debounceMs: opts.debounceMs, onError: opts.onError }
    const presets = await openJsonFile(
      join(dir, PRESETS_FILE),
      presetsFileSchema,
      (): PresetsFile => ({ version: 1 }),
      writerOpts,
    )
    const state = await openJsonFile(
      join(dir, STATE_FILE),
      stateFileSchema,
      (): StateFile => ({ version: 1 }),
      writerOpts,
    )
    return new EngineStore({
      dir,
      loadOutcome: { state: state.outcome, presets: presets.outcome },
      stateWriter: state.writer,
      presetsWriter: presets.writer,
      now: opts.now ?? (() => new Date()),
      state: state.value,
      presets: presets.value,
    })
  }

  /** A store that starts from the defaults and never touches the disk (tests, scratch racks). */
  static inMemory(opts: Pick<EngineStoreOptions, 'now'> = {}): EngineStore {
    return new EngineStore({
      dir: null,
      loadOutcome: { state: { status: 'missing' }, presets: { status: 'missing' } },
      stateWriter: null,
      presetsWriter: null,
      now: opts.now ?? (() => new Date()),
      state: { version: 1 },
      presets: { version: 1 },
    })
  }

  /** True when a file the load could not read is held unwritten (see json-file.ts). */
  get readOnly(): boolean {
    return (this.#stateWriter?.readOnly ?? false) || (this.#presetsWriter?.readOnly ?? false)
  }

  get activeEngine(): EngineId {
    return this.#active
  }

  /** The engine's full param set (a copy). */
  params(engine: EngineId): Record<string, number> {
    return { ...this.#slot(engine).params }
  }

  /** The sample a sample engine plays; null = the default one (and for other engines). */
  samplePath(engine: EngineId): string | null {
    return this.#slot(engine).samplePath
  }

  setActiveEngine(engine: EngineId): void {
    this.#assertOpen()
    getEngine(engine)
    this.#active = engine
    this.#saveState()
  }

  /** Merge `params` into the engine's set — unknown ids dropped, values clamped. */
  setParams(engine: EngineId, params: Readonly<Record<string, unknown>>): void {
    this.#assertOpen()
    const slot = this.#slot(engine)
    slot.params = normalizeParams(getEngine(engine), { ...slot.params, ...params })
    this.#saveState()
  }

  /** Remember the sample a sample engine plays (null = the default sample). Loading it is the caller's job. */
  setSamplePath(engine: EngineId, path: string | null): void {
    this.#assertOpen()
    const def = getEngine(engine)
    if (!playsSamples(def)) throw new Error(`engine '${engine}' does not play samples`)
    this.#slot(engine).samplePath = path === null ? null : samplePathSchema.parse(path)
    this.#saveState()
  }

  status(engine: EngineId): PresetStatus {
    const def = getEngine(engine)
    const slot = this.#slot(engine)
    const entry = slot.preset === null ? undefined : this.#find(def, slot.preset)
    if (!entry) return { name: null, factory: false, dirty: false }
    const sampleMoved = entry.samplePath !== undefined && entry.samplePath !== slot.samplePath
    return {
      name: entry.name,
      factory: entry.factory,
      dirty: sampleMoved || !sameParams(def, slot.params, entry.params),
    }
  }

  presets(engine: EngineId): PresetListing {
    const def = getEngine(engine)
    return {
      engine,
      factory: def.presets.map((preset) => factoryEntry(def, preset)),
      user: this.#user[engine].map(userEntry),
      current: this.status(engine),
    }
  }

  /**
   * Make `name` (any case) the engine's current preset: its full param set
   * replaces the engine's (no merge), and a user preset that carries a sample
   * brings it back. Throws if the engine has no such preset.
   */
  loadPreset(engine: EngineId, name: string): PresetEntry {
    this.#assertOpen()
    const def = getEngine(engine)
    const entry = this.#find(def, name.trim())
    if (!entry) throw new Error(`engine '${engine}' has no preset '${name.trim()}'`)
    const slot = this.#slot(engine)
    slot.params = { ...entry.params }
    if (entry.samplePath !== undefined) slot.samplePath = entry.samplePath
    slot.preset = entry.name
    this.#saveState()
    return entry
  }

  /**
   * Save the engine's current params (and, on a sample engine, its sample) as
   * user preset `name`, overwriting a user preset of that name in any case,
   * and make it current. Factory names are reserved.
   */
  savePreset(engine: EngineId, name: string): PresetEntry {
    this.#assertOpen()
    const def = getEngine(engine)
    const clean = normalizePresetName(name)
    if (factoryPreset(def, clean)) {
      throw new Error(
        `'${clean}' is a factory preset of ${engine}, and factory presets are read-only — save under another name`,
      )
    }
    this.#assertPresetsWritable()
    const slot = this.#slot(engine)
    const preset: UserPreset = {
      name: clean,
      params: { ...slot.params },
      ...(playsSamples(def) && slot.samplePath !== null ? { samplePath: slot.samplePath } : {}),
      updatedAt: this.#now().toISOString(),
    }
    const list = this.#user[engine]
    const index = list.findIndex((candidate) => sameName(candidate.name, clean))
    if (index === -1) list.push(preset)
    else list[index] = preset
    slot.preset = clean
    this.#savePresets()
    this.#saveState()
    return userEntry(preset)
  }

  /** Delete user preset `name` (any case); if it was current, the engine keeps its params with no preset. */
  deletePreset(engine: EngineId, name: string): void {
    this.#assertOpen()
    const def = getEngine(engine)
    const clean = name.trim()
    if (factoryPreset(def, clean)) {
      throw new Error(
        `'${clean}' is a factory preset of ${engine}, and factory presets are read-only`,
      )
    }
    const list = this.#user[engine]
    const index = list.findIndex((candidate) => sameName(candidate.name, clean))
    if (index === -1) throw new Error(`engine '${engine}' has no user preset '${clean}'`)
    this.#assertPresetsWritable()
    const [removed] = list.splice(index, 1)
    const slot = this.#slot(engine)
    if (removed && slot.preset !== null && sameName(slot.preset, removed.name)) slot.preset = null
    this.#savePresets()
    this.#saveState()
  }

  /** Write anything unsaved now; resolves once both files hold the latest, else rejects. */
  async flush(): Promise<void> {
    const results = await Promise.allSettled([
      this.#stateWriter?.flush(),
      this.#presetsWriter?.flush(),
    ])
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  /** Flush and stop taking changes. Safe to call again (it returns the same outcome). */
  dispose(): Promise<void> {
    this.#disposing ??= this.flush()
    return this.#disposing
  }

  #slot(engine: EngineId): EngineSlot {
    const slot = this.#slots[engine]
    if (!slot) throw new Error(`unknown engine: ${engine}`)
    return slot
  }

  /** The engine's factory or user preset called `name` (any case). */
  #find(def: EngineDef, name: string): PresetEntry | undefined {
    const factory = factoryPreset(def, name)
    if (factory) return factoryEntry(def, factory)
    const user = this.#user[def.id].find((preset) => sameName(preset.name, name))
    return user ? userEntry(user) : undefined
  }

  #assertOpen(): void {
    if (this.#disposing) throw new Error('the engine store is disposed')
  }

  #assertPresetsWritable(): void {
    if (!this.#presetsWriter?.readOnly) return
    const outcome = this.loadOutcome.presets
    const why =
      outcome.status === 'unreadable'
        ? `could not be read when it was loaded (${outcome.error.message})`
        : 'was bad and could not be set aside'
    throw new Error(
      `user presets are read-only this session: ${this.#presetsWriter.path} ${why}, so it is left as it is`,
    )
  }

  #saveState(): void {
    this.#stateWriter?.save({
      version: 1,
      activeEngine: this.#active,
      engines: Object.fromEntries(
        ENGINE_IDS.map((engine) => {
          const { params, preset, samplePath } = this.#slot(engine)
          return [
            engine,
            { params: { ...params }, preset, ...(samplePath !== null ? { samplePath } : {}) },
          ]
        }),
      ),
    })
  }

  #savePresets(): void {
    this.#presetsWriter?.save({
      version: 1,
      user: Object.fromEntries(
        ENGINE_IDS.filter((engine) => this.#user[engine].length > 0).map((engine) => [
          engine,
          this.#user[engine].map((preset) => ({ ...preset, params: { ...preset.params } })),
        ]),
      ),
    })
  }
}

function isEngineId(value: unknown): value is EngineId {
  return (ENGINE_IDS as readonly unknown[]).includes(value)
}

function playsSamples(engine: EngineDef): boolean {
  return engine.needs.includes('sample')
}

function factoryEntry(engine: EngineDef, preset: PresetDef): PresetEntry {
  return {
    name: preset.name,
    factory: true,
    params: normalizeParams(engine, presetParams(engine, preset)),
  }
}

function userEntry(preset: UserPreset): PresetEntry {
  return {
    name: preset.name,
    factory: false,
    params: { ...preset.params },
    ...(preset.samplePath !== undefined ? { samplePath: preset.samplePath } : {}),
    updatedAt: preset.updatedAt,
  }
}

/** Each catalog engine's slot from state.json's `engines`, field by field. */
function normalizeSlots(
  raw: unknown,
  user: Readonly<Record<EngineId, readonly UserPreset[]>>,
): Record<EngineId, EngineSlot> {
  const engines = looseRecord.safeParse(raw)
  const slots = {} as Record<EngineId, EngineSlot>
  for (const engine of ENGINES) {
    const entry =
      engines.success && Object.hasOwn(engines.data, engine.id)
        ? storedEngineSchema.safeParse(engines.data[engine.id])
        : null
    const stored = entry?.success ? entry.data : { params: {}, preset: null, samplePath: undefined }
    slots[engine.id] = {
      params: normalizeParams(engine, stored.params),
      preset: knownPreset(engine, stored.preset, user[engine.id]),
      samplePath: playsSamples(engine) ? (stored.samplePath ?? null) : null,
    }
  }
  return slots
}

/** A stored current-preset name, as the preset's own name — or null when it no longer exists. */
function knownPreset(
  engine: EngineDef,
  name: string | null,
  user: readonly UserPreset[],
): string | null {
  if (name === null) return null
  return (
    factoryPreset(engine, name)?.name ??
    user.find((preset) => sameName(preset.name, name))?.name ??
    null
  )
}

/**
 * presets.json's `user` map, per catalog engine: entries without a usable name
 * dropped, params normalized, case-only duplicates collapsed to the newest, and
 * a user preset a factory preset now shadows renamed rather than lost.
 */
function normalizeUserPresets(raw: unknown): Record<EngineId, UserPreset[]> {
  const byEngine = Object.fromEntries(
    ENGINE_IDS.map((engine) => [engine, []]),
  ) as unknown as Record<EngineId, UserPreset[]>
  const user = looseRecord.safeParse(raw)
  if (!user.success) return byEngine
  for (const engine of ENGINES) {
    const list = Object.hasOwn(user.data, engine.id) ? user.data[engine.id] : undefined
    if (!Array.isArray(list)) continue
    const kept: UserPreset[] = []
    for (const item of list) {
      const parsed = storedPresetSchema.safeParse(item)
      if (!parsed.success) continue
      let name: string
      try {
        name = normalizePresetName(parsed.data.name)
      } catch {
        continue
      }
      const { samplePath, updatedAt } = parsed.data
      const preset: UserPreset = {
        name,
        params: normalizeParams(engine, parsed.data.params),
        ...(playsSamples(engine) && samplePath !== undefined ? { samplePath } : {}),
        updatedAt,
      }
      const twin = kept.findIndex((candidate) => sameName(candidate.name, name))
      if (twin === -1) kept.push(preset)
      else if (savedAt(preset) > savedAt(kept[twin] as UserPreset)) kept[twin] = preset
    }
    byEngine[engine.id] = unshadow(engine, kept)
  }
  return byEngine
}

function savedAt(preset: UserPreset): number {
  const time = Date.parse(preset.updatedAt)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

/** Rename each user preset whose name a factory preset holds: "Name (user)", "Name (user 2)"… */
function unshadow(engine: EngineDef, presets: readonly UserPreset[]): UserPreset[] {
  const result = [...presets]
  result.forEach((preset, index) => {
    if (!factoryPreset(engine, preset.name)) return
    const taken = result.filter((_, other) => other !== index).map((other) => other.name)
    result[index] = { ...preset, name: freeName(engine, preset.name, taken) }
  })
  return result
}

function freeName(engine: EngineDef, name: string, taken: readonly string[]): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' (user)' : ` (user ${n})`
    const candidate = `${name.slice(0, MAX_PRESET_NAME - suffix.length).trimEnd()}${suffix}`
    const free =
      !factoryPreset(engine, candidate) && !taken.some((other) => sameName(other, candidate))
    if (free) return candidate
  }
}
