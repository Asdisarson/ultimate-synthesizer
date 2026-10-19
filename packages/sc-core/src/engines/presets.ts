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
 * Format characters (\p{Cf}): zero-width spaces and joiners (U+200B–U+200D),
 * the direction marks and bidi controls (U+200E–U+200F, U+202A–U+202E,
 * U+2066–U+2069, U+061C), the word joiner and invisible operators
 * (U+2060–U+2064), the BOM (U+FEFF), the soft hyphen… All invisible, so a
 * name never keeps one: "Warm\u200BPad" shows as "WarmPad" yet is another name.
 */
const FORMAT_CHARACTERS = /\p{Cf}/gu

/** A name as compared and stored: NFC, with its format characters gone. */
function canonicalName(name: string): string {
  return name.normalize('NFC').replace(FORMAT_CHARACTERS, '')
}

/**
 * A preset name as stored: NFC, invisible format characters stripped,
 * trimmed, 1–MAX_PRESET_NAME characters, one line. Throws with the reason
 * otherwise. Whether it looks like a factory name is `factoryLookalike`'s
 * call, not this one's — a stored name that does is renamed on load, never dropped.
 */
export function normalizePresetName(name: string): string {
  const trimmed = canonicalName(name).trim()
  if (trimmed.length === 0) throw new Error('a preset needs a name')
  if (trimmed.length > MAX_PRESET_NAME) {
    throw new Error(`a preset name is at most ${MAX_PRESET_NAME} characters`)
  }
  if (BAD_NAME_CHARACTER.test(trimmed)) {
    throw new Error('a preset name cannot contain control characters or line breaks')
  }
  return trimmed
}

/**
 * Preset names are unique per engine regardless of case ("warm pad" is "Warm
 * Pad"), of Unicode normal form, and of invisible format characters.
 */
export function sameName(a: string, b: string): boolean {
  return canonicalName(a).toLowerCase() === canonicalName(b).toLowerCase()
}

/** The engine's factory preset called `name` (any case), if there is one. */
export function factoryPreset(engine: EngineDef, name: string): PresetDef | undefined {
  return engine.presets.find((preset) => sameName(preset.name, name))
}

/**
 * Cyrillic and Greek letters (lower case) that look like a Latin one, each
 * with the Latin letter it passes for: "Acid Bass" typed with a Cyrillic А and
 * с reads as the factory "Acid Bass". Upper-case lookalikes fold to these
 * first (Cyrillic Н and Greek Η both land on h). Not every confusable in
 * Unicode: the scripts a Latin name is likely to be spoofed with. The keys are
 * escapes, so none of them can be misread as the Latin letter in review.
 */
const LATIN_LOOKALIKES: ReadonlyMap<string, string> = new Map([
  // Cyrillic: а в е һ н і ј к ӏ м о р ԛ ѕ с т ѵ ԝ х у ү ԁ
  ['\u0430', 'a'],
  ['\u0432', 'b'],
  ['\u0435', 'e'],
  ['\u04bb', 'h'],
  ['\u043d', 'h'],
  ['\u0456', 'i'],
  ['\u0458', 'j'],
  ['\u043a', 'k'],
  ['\u04cf', 'l'],
  ['\u043c', 'm'],
  ['\u043e', 'o'],
  ['\u0440', 'p'],
  ['\u051b', 'q'],
  ['\u0455', 's'],
  ['\u0441', 'c'],
  ['\u0442', 't'],
  ['\u0475', 'v'],
  ['\u051d', 'w'],
  ['\u0445', 'x'],
  ['\u0443', 'y'],
  ['\u04af', 'y'],
  ['\u0501', 'd'],
  // Greek: α β ϲ ε η ι ϳ κ μ ν ο ρ τ υ γ χ ζ
  ['\u03b1', 'a'],
  ['\u03b2', 'b'],
  ['\u03f2', 'c'],
  ['\u03b5', 'e'],
  ['\u03b7', 'h'],
  ['\u03b9', 'i'],
  ['\u03f3', 'j'],
  ['\u03ba', 'k'],
  ['\u03bc', 'm'],
  ['\u03bd', 'v'],
  ['\u03bf', 'o'],
  ['\u03c1', 'p'],
  ['\u03c4', 't'],
  ['\u03c5', 'y'],
  ['\u03b3', 'y'],
  ['\u03c7', 'x'],
  ['\u03b6', 'z'],
  // Latin letters that pass for another: dotless ı, script ɑ
  ['\u0131', 'i'],
  ['\u0251', 'a'],
])

/**
 * What a name looks like, for spotting a lookalike: compatibility-normalised
 * (NFKC folds fullwidth letters, ligatures, ℓ…), invisible characters gone,
 * lower case, each Cyrillic or Greek lookalike as the Latin letter it passes
 * for, and white space collapsed to single spaces.
 */
function lookalikeKey(name: string): string {
  let folded = ''
  for (const char of name.normalize('NFKC').replace(FORMAT_CHARACTERS, '').toLowerCase()) {
    folded += LATIN_LOOKALIKES.get(char) ?? char
  }
  return folded.replace(/\s+/gu, ' ').trim()
}

/**
 * The engine's factory preset that `name` is or looks like: its own name in
 * any case, or one that reads the same ("Acid Bass" with Cyrillic letters,
 * "Acid  Bass", fullwidth "Ａｃｉｄ Bass"). No user preset may take such a
 * name — in the list it would pass for the read-only factory one.
 */
export function factoryLookalike(engine: EngineDef, name: string): PresetDef | undefined {
  const key = lookalikeKey(name)
  return engine.presets.find((preset) => lookalikeKey(preset.name) === key)
}
