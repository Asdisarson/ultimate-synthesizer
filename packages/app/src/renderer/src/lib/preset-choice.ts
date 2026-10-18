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
import type { ParamEditor } from '../state/param-editor.js'

/** The preset the select shows — null for Init. */
export function shownPreset(
  engine: EngineDef,
  status: PresetStatus | undefined,
  params: Readonly<Record<string, number>> | undefined,
): string | null {
  if (!params || sameParams(engine, params, defaultParams(engine))) return null
  return status?.name ?? null
}

/** The command picking a named preset sends to main (Init is a param edit: `choosePreset`). */
export function presetCommand(engine: EngineDef, name: string): EngineCommandInput {
  return { op: 'presets', action: 'load', engine: engine.id, name }
}

export interface PresetChoiceDeps {
  readonly editor: Pick<ParamEditor, 'flush' | 'setAll'>
  readonly send: (cmd: EngineCommandInput) => Promise<unknown>
}

/**
 * Act on a pick. Init is a param edit, so it goes through the window's param
 * editor like a knob: sent after any knob value still waiting for its frame
 * (which would otherwise land after it), and counted, so its echo settles
 * only its own send. A preset load goes to main's store, after the editor
 * has sent what waits.
 */
export function choosePreset(
  engine: EngineDef,
  name: string | null,
  deps: PresetChoiceDeps,
): Promise<unknown> {
  if (name === null) {
    deps.editor.setAll(engine.id, defaultParams(engine))
    return Promise.resolve()
  }
  deps.editor.flush()
  return deps.send(presetCommand(engine, name))
}

/** The select option that stands for Init (the store has no preset of that name). */
export const INIT_OPTION = '__init__'

/**
 * The preset a change of the select picked (null: Init) — and the select lets
 * go of focus, so the keys typed next play and never reach its type-ahead
 * (musical typing guards a focused select too: input/use-musical-typing.ts).
 */
export function takePick(select: { readonly value: string; blur(): void }): string | null {
  select.blur()
  return select.value === INIT_OPTION ? null : select.value
}
