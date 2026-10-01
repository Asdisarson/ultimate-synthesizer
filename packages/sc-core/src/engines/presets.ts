import { clampParam, type EngineDef, type EngineId, type PresetDef } from './catalog.js'
import { MAX_PRESET_NAME } from './commands.js'

/**
 * Preset rules and shapes shared by the engine store, the rack and the
 * renderer's preset bar. Browser-safe (exported from `@usyn/sc-core/engines`):
 * no `node:*`.
 */

/** Which preset an engine's params came from, and whether they have moved off it since. */
export interface PresetStatus {
  /** The preset last loaded or saved on this engine; null = none. */
  readonly name: string | null
  readonly factory: boolean
  /**
   * The params differ from that preset's — or, for a user preset that carries
   * a sample, another sample is loaded. Always false when `name` is null.
   */
  readonly dirty: boolean
}

export interface PresetEntry {
  readonly name: string
  /** Factory presets ship with the catalog and are read-only; their names are reserved. */
  readonly factory: boolean
  /** The full param set the preset loads (a factory preset's overrides on the defaults). */
  readonly params: Readonly<Record<string, number>>
  /** User presets on sample engines: the sample that was loaded when it was saved. */
  readonly samplePath?: string
  /** User presets: when it was last saved (ISO 8601). */
  readonly updatedAt?: string
}

/** One engine's presets — what the `presets` op returns. */
export interface PresetListing {
  readonly engine: EngineId
  /** In catalog order. */
  readonly factory: readonly PresetEntry[]
  /** In the order first saved (overwriting keeps a preset's place). */
  readonly user: readonly PresetEntry[]
  readonly current: PresetStatus
}

/**
 * Params as an engine holds them, from anything a file or a sender supplied:
 * every catalog param present (missing or non-numeric → its default), ids the
 * engine doesn't have dropped, values clamped (and rounded for int/choice).
 * This is what keeps saved state loadable when the catalog drifts — a param
 * removed, added, or given a new range.
 */
export function normalizeParams(
  engine: EngineDef,
  raw: Readonly<Record<string, unknown>>,
): Record<string, number> {
  const params: Record<string, number> = {}
  for (const param of engine.params) {
    const value = Object.hasOwn(raw, param.id) ? raw[param.id] : undefined
    params[param.id] =
      typeof value === 'number' && Number.isFinite(value) ? clampParam(param, value) : param.default
  }
  return params
}

/** Whether two param sets agree on every one of the engine's params (other keys ignored). */
export function sameParams(
  engine: EngineDef,
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  return engine.params.every(
    (param) =>
      Object.hasOwn(a, param.id) && Object.hasOwn(b, param.id) && a[param.id] === b[param.id],
  )
}

/** C0/C1 controls and the Unicode line/paragraph separators. */
const BAD_NAME_CHARACTER = /[\p{Cc}\p{Zl}\p{Zp}]/u

/**
 * A preset name as stored: trimmed, 1–MAX_PRESET_NAME characters, one line.
 * Throws with the reason otherwise.
 */
export function normalizePresetName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length === 0) throw new Error('a preset needs a name')
  if (trimmed.length > MAX_PRESET_NAME) {
    throw new Error(`a preset name is at most ${MAX_PRESET_NAME} characters`)
  }
  if (BAD_NAME_CHARACTER.test(trimmed)) {
    throw new Error('a preset name cannot contain control characters or line breaks')
  }
  return trimmed
}

/** Preset names are unique per engine regardless of case ("warm pad" is "Warm Pad"). */
export function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** The engine's factory preset called `name` (any case), if there is one. */
export function factoryPreset(engine: EngineDef, name: string): PresetDef | undefined {
  return engine.presets.find((preset) => sameName(preset.name, name))
}
