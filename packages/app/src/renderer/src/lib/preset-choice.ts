/**
 * What the preset bar shows and sends. The presets live in main's store
 * (sc-core `EngineStore`): every pick, save and delete is a `presets` command
 * to main, so the knobs move by main's echo like any other change, and an MCP
 * load, save or delete moves the bar too.
 *
 * "Init" is the engine's defaults, which the store holds no preset for:
 * picking it is main's `init` op — every param to its default and no current
 * preset, in one change — so after Init and an edit, main names no preset and
 * Save has no stale name to overwrite (#27's note on #30). The select reads
 * the preset main names, and Init when it names none.
 */
import {
  defaultParams,
  type EngineCommandInput,
  type EngineDef,
  factoryLookalike,
  looksAlike,
  normalizePresetName,
  type PresetStatus,
  presetParams,
  sameName,
  sameParams,
} from '@usyn/sc-core/engines'
import type { ParamEditor } from '../state/param-editor.js'

/** What the preset bar is doing: idle, naming a save-as, or confirming a replace or delete. */
export type PresetBarMode =
  | { readonly kind: 'idle' }
  | { readonly kind: 'naming'; readonly draft: string; readonly problem: string | null }
  | { readonly kind: 'replace'; readonly existing: string }
  | { readonly kind: 'delete'; readonly name: string }

/**
 * The bar's mode once main refuses the action started from `mode`. A refused
 * save-as keeps its field open with the typed name and main's reason, so a
 * read-only file or a lock timeout never costs the user their typing; any
 * other refusal returns to idle (the bar shows the reason inline).
 */
export function modeAfterRefusal(mode: PresetBarMode, reason: string): PresetBarMode {
  return mode.kind === 'naming' ? { ...mode, problem: reason } : { kind: 'idle' }
}

/** The preset the select shows — null for Init (and before main's snapshot). */
export function shownPreset(status: PresetStatus | undefined): string | null {
  return status?.name ?? null
}

/**
 * The dirty dot: the params moved off the current preset (main's verdict), or
 * — on Init, which main keeps no verdict for — off the engine's defaults.
 */
export function isPresetDirty(
  engine: EngineDef,
  status: PresetStatus | undefined,
  params: Readonly<Record<string, number>> | undefined,
): boolean {
  if (status?.name) return status.dirty
  return params !== undefined && !sameParams(engine, params, defaultParams(engine))
}

/**
 * The values the loaded preset holds, where the window knows them: the
 * engine's defaults on Init, a factory preset's from the catalog. Null on a
 * user preset (its values are main's), so nothing is marked against it.
 */
export function presetBaseline(
  engine: EngineDef,
  status: PresetStatus | undefined,
): Readonly<Record<string, number>> | null {
  if (!status?.name) return defaultParams(engine)
  if (!status.factory) return null
  const preset = engine.presets.find((candidate) => candidate.name === status.name)
  return preset ? presetParams(engine, preset) : null
}

/**
 * The user preset Save overwrites: the one main reports current — never what
 * the select's DOM says. Null on a factory preset or Init (nothing of the
 * user's to overwrite), where Save becomes Save as.
 */
export function saveTarget(status: PresetStatus | undefined): string | null {
  return status?.name && !status.factory ? status.name : null
}

/** A typed Save-as name, checked before anything is sent. */
export type NameCheck =
  | { readonly kind: 'new'; readonly name: string }
  /** A user preset has it (any case): confirm before replacing `existing`. */
  | { readonly kind: 'replace'; readonly name: string; readonly existing: string }
  | { readonly kind: 'invalid'; readonly message: string }

/** Check a Save-as name against the store's rules: shown inline, never thrown. */
export function checkPresetName(
  engine: EngineDef,
  raw: string,
  userNames: readonly string[],
): NameCheck {
  let name: string
  try {
    name = normalizePresetName(raw)
  } catch (err) {
    return {
      kind: 'invalid',
      message: capitalize(err instanceof Error ? err.message : String(err)),
    }
  }
  const factory = factoryLookalike(engine, name)
  if (factory) {
    return {
      kind: 'invalid',
      message: sameName(factory.name, name)
        ? `“${factory.name}” is a factory preset — pick another name`
        : `“${name}” looks like the factory preset “${factory.name}” — pick another name`,
    }
  }
  const existing = userNames.find((candidate) => sameName(candidate, name))
  if (existing) return { kind: 'replace', name, existing }
  // A new name only: saving over a preset adds no lookalike (#41 review).
  const lookalike = userNames.find((candidate) => looksAlike(candidate, name))
  if (lookalike) {
    return {
      kind: 'invalid',
      message: `“${name}” looks like your preset “${lookalike}” — pick another name`,
    }
  }
  return { kind: 'new', name }
}

/** The command picking a preset sends to main (null: Init). */
export function presetCommand(engine: EngineDef, name: string | null): EngineCommandInput {
  return name === null
    ? { op: 'presets', action: 'init', engine: engine.id }
    : { op: 'presets', action: 'load', engine: engine.id, name }
}

export interface PresetChoiceDeps {
  readonly editor: Pick<ParamEditor, 'flush'>
  readonly send: (cmd: EngineCommandInput) => Promise<unknown>
}

/**
 * Act on a pick: a preset load or Init goes to main's store, after the param
 * editor has sent what waits (a queued knob value would otherwise land after
 * it and move a knob off the preset).
 */
export function choosePreset(
  engine: EngineDef,
  name: string | null,
  deps: PresetChoiceDeps,
): Promise<unknown> {
  deps.editor.flush()
  return deps.send(presetCommand(engine, name))
}

/** Save the engine's current knobs as user preset `name` — after the knob values still waiting to be sent. */
export function savePreset(
  engine: EngineDef,
  name: string,
  deps: PresetChoiceDeps,
): Promise<unknown> {
  deps.editor.flush()
  return deps.send({ op: 'presets', action: 'save', engine: engine.id, name })
}

export function deletePreset(
  engine: EngineDef,
  name: string,
  deps: Pick<PresetChoiceDeps, 'send'>,
): Promise<unknown> {
  return deps.send({ op: 'presets', action: 'delete', engine: engine.id, name })
}

/** The select option that stands for Init; no preset's option value can equal it. */
export const INIT_OPTION = 'init'
const PRESET_OPTION_PREFIX = 'preset:'

/** A select option's value: Init's, or the preset's name behind a prefix. */
export function optionValue(name: string | null): string {
  return name === null ? INIT_OPTION : `${PRESET_OPTION_PREFIX}${name}`
}

/**
 * The preset a change of the select picked (null: Init) — and the select lets
 * go of focus, so the keys typed next play and never reach its type-ahead
 * (musical typing guards a focused select too: input/use-musical-typing.ts).
 */
export function takePick(select: { readonly value: string; blur(): void }): string | null {
  select.blur()
  return select.value.startsWith(PRESET_OPTION_PREFIX)
    ? select.value.slice(PRESET_OPTION_PREFIX.length)
    : null
}

/** Main's reason for refusing a command, without Electron's "Error invoking remote method …" wrapper. */
export function commandError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
