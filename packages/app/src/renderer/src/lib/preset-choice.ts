/**
 * What the preset select shows and sends. The presets live in main's store
 * (sc-core `EngineStore`): picking one sends a `presets load`, so the knobs
 * move by main's echo like any other change, and an MCP load moves the select.
 *
 * "Init" is the engine's defaults, which the store has no preset for: picking
 * it sets every param back to its default, and the select reads Init whenever
 * every param sits at its default. Otherwise it reads the preset main loaded
 * last (save, save-as, delete and the dirty dot are the preset bar's, #30).
 */
import {
  defaultParams,
  type EngineCommandInput,
  type EngineDef,
  type PresetStatus,
  sameParams,
} from '@usyn/sc-core/engines'

/** The preset the select shows — null for Init. */
export function shownPreset(
  engine: EngineDef,
  status: PresetStatus | undefined,
  params: Readonly<Record<string, number>> | undefined,
): string | null {
  if (!params || sameParams(engine, params, defaultParams(engine))) return null
  return status?.name ?? null
}

/** The command a pick sends: a preset load, or (null, Init) every default. */
export function presetCommand(engine: EngineDef, name: string | null): EngineCommandInput {
  if (name === null) return { op: 'setParams', engine: engine.id, params: defaultParams(engine) }
  return { op: 'presets', action: 'load', engine: engine.id, name }
}
