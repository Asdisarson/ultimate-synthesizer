import { clampParam, type EngineDef, type EngineId, type PresetDef } from './catalog.js'
import { MAX_PRESET_NAME } from './commands.js'
import type { EffectsBlock } from './mix/effects-block.js'
import type { PerformanceBlock } from './perform/schema.js'
import type { SliceBlock } from './slices.js'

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
   * The params, the performance block, the effects block or the Sampler's
   * slices differ from that preset's — or, for a user preset that carries a
   * sample, another sample is loaded. Always false when `name` is null.
   */
  readonly dirty: boolean
}

export interface PresetEntry {
  readonly name: string
  /** Factory presets ship with the catalog and are read-only; their names are reserved. */
  readonly factory: boolean
  /** The full param set the preset loads (a factory preset's overrides on the defaults). */
  readonly params: Readonly<Record<string, number>>
  /** The performance block the preset loads (50.2): the defaults where it stored none. */
  readonly performance: PerformanceBlock
  /** The effects block the preset loads (#94): empty where it stored none. */
  readonly effects: EffectsBlock
  /** A Sampler preset saved as a kit: its slices (#132). Absent: the preset holds none. */
  readonly slices?: SliceBlock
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
 * What a stored name never keeps, all invisible (#41): "Warm" + U+200B + "Pad"
 * shows as "WarmPad" yet would be another name.
 * - Format characters (\p{Cf}): the zero-width space (U+200B), the direction
 *   marks and bidi controls (U+200E–U+200F, U+202A–U+202E, U+2066–U+2069,
 *   U+061C), the word joiner and invisible operators (U+2060–U+2064), the BOM
 *   (U+FEFF), the soft hyphen, stray tag characters… — except those that
 *   change what real text shows: the zero-width joiner and non-joiner (U+200D,
 *   U+200C: emoji sequences such as a family, Persian and Indic words), and
 *   the tag characters of a flag sequence after U+1F3F4 (Scotland's flag).
 * - Other zero-width marks: the combining grapheme joiner (U+034F) and the
 *   variation selectors (U+FE00–U+FE0F).
 */
const STRIPPED_CHARACTERS =
  /\u{1F3F4}[\u{E0020}-\u{E007F}]+|(?![\u{200C}\u{200D}])(?:\p{Cf}|\u{034F}|[\u{FE00}-\u{FE0F}])/gu

/**
 * Fillers that show as a blank as wide as a space or wider: the braille blank
 * (U+2800) and the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0). A name
 * holds a plain space in their place — "Acid" + U+2800 + "Bass" is "Acid
 * Bass" — and a trailing one is trimmed.
 */
const BLANK_FILLERS = /[\u{115F}\u{1160}\u{2800}\u{3164}\u{FFA0}]/gu

/** The replacer for a match of a strip pattern: a flag sequence stays whole, anything else goes. */
function keepFlag(match: string): string {
  return match.startsWith('\u{1F3F4}') ? match : ''
}

/** A name as compared and stored: NFC, its invisible characters gone, blank fillers as spaces. */
function canonicalName(name: string): string {
  return name.normalize('NFC').replace(STRIPPED_CHARACTERS, keepFlag).replace(BLANK_FILLERS, ' ')
}

/**
 * A preset name as stored: NFC, invisible characters stripped and blank
 * fillers made spaces (canonicalName), trimmed, 1–MAX_PRESET_NAME characters
 * (UTF-16 units, as the command schema counts them), one line. Throws with the
 * reason otherwise. Whether it looks like a factory name is `factoryLookalike`'s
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
 * Pad"), of Unicode normal form, and of invisible characters (canonicalName).
 */
export function sameName(a: string, b: string): boolean {
  return canonicalName(a).toLowerCase() === canonicalName(b).toLowerCase()
}

/** The engine's factory preset called `name` (any case), if there is one. */
export function factoryPreset(engine: EngineDef, name: string): PresetDef | undefined {
  return engine.presets.find((preset) => sameName(preset.name, name))
}

/**
 * Cyrillic, Greek and Cherokee letters (lower case) that look like a Latin one, each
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
  // Cherokee capitals that pass for Latin ones: Ꭺ Ᏼ Ꮯ Ꭰ Ꭼ Ꮐ Ꮋ Ꭻ Ꮶ Ꮮ Ꮇ Ꮲ Ꮪ Ꭲ Ꮩ Ꮃ Ꮓ —
  // keyed on the lower case each folds to first (U+AB70–U+ABBF; Ᏼ's is U+13FC).
  ['\u{ab7a}', 'a'],
  ['\u{13fc}', 'b'],
  ['\u{abaf}', 'c'],
  ['\u{ab70}', 'd'],
  ['\u{ab7c}', 'e'],
  ['\u{ab90}', 'g'],
  ['\u{ab8b}', 'h'],
  ['\u{ab7b}', 'j'],
  ['\u{abb6}', 'k'],
  ['\u{abae}', 'l'],
  ['\u{ab87}', 'm'],
  ['\u{abb2}', 'p'],
  ['\u{abaa}', 's'],
  ['\u{ab72}', 't'],
  ['\u{aba9}', 'v'],
  ['\u{ab83}', 'w'],
  ['\u{ab93}', 'z'],
])

/**
 * One vertical stroke, after the folds above: a capital I (lower-cased), l,
 * the digit 1 and the bar read as one another in most UI fonts — "DigitaI
 * PIuck", with capital Is, passes for "Digital Pluck".
 */
const VERTICAL_STROKES: ReadonlySet<string> = new Set(['i', 'l', '1', '|'])

/** What the key drops: what a stored name drops, and the joiners it keeps (U+200C, U+200D). */
const KEY_STRIPPED = /\u{1F3F4}[\u{E0020}-\u{E007F}]+|\p{Cf}|\u{034F}|[\u{FE00}-\u{FE0F}]/gu

/**
 * What a name looks like, for spotting a lookalike: compatibility-normalised
 * (NFKC folds fullwidth letters, ligatures, ℓ…); then — NFKC turns some
 * fillers into others, so after it — invisible characters gone (the joiners
 * too) and blank fillers as spaces; lower case; each Cyrillic, Greek or
 * Cherokee lookalike as the Latin letter it passes for; every vertical stroke
 * (i, l, 1, |) as one; white space collapsed to single spaces. Not every
 * confusable in Unicode (UTS #39): the ones a Latin name is likely spoofed with.
 */
function lookalikeKey(name: string): string {
  const visible = name
    .normalize('NFKC')
    .replace(KEY_STRIPPED, keepFlag)
    .replace(BLANK_FILLERS, ' ')
    .toLowerCase()
  let folded = ''
  for (const char of visible) {
    const latin = LATIN_LOOKALIKES.get(char) ?? char
    folded += VERTICAL_STROKES.has(latin) ? 'l' : latin
  }
  return folded.replace(/\s+/gu, ' ').trim()
}

/** Whether two names read the same (lookalikeKey): "Bell" and "BeII", or one name in two cases. */
export function looksAlike(a: string, b: string): boolean {
  return lookalikeKey(a) === lookalikeKey(b)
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
