/**
 * The command palette's list (#222): every action it offers as a name to
 * search and a thing to run, and how what is typed narrows it. Pure: the
 * caller hands in what the actions need, so the list is testable without a
 * window.
 */
import { ENGINES, type EngineDef, type EngineId } from '@usyn/sc-core/engines'

export interface PaletteCommand {
  readonly id: string
  readonly label: string
  /** A word for the kind of action, shown dimmed beside it and searched too. */
  readonly kind: string
  readonly run: () => void
}

export interface PaletteContext {
  readonly engine: EngineDef
  readonly userPresets: readonly string[]
  readonly booted: boolean
  readonly railNarrow: boolean
  readonly selectEngine: (engine: EngineId) => void
  readonly loadPreset: (name: string | null) => void
  readonly showMixer: () => void
  readonly showScope: () => void
  readonly showBench: () => void
  readonly showEngine: () => void
  readonly panic: () => void
  readonly undo: () => void
  readonly redo: () => void
  readonly setRailNarrow: (narrow: boolean) => void
  readonly showKeyMap: () => void
  readonly showTour: () => void
}

export function paletteCommands(ctx: PaletteContext): PaletteCommand[] {
  const commands: PaletteCommand[] = [
    ...ENGINES.map((engine) => ({
      id: `engine:${engine.id}`,
      label: engine.label,
      kind: 'Engine',
      run: () => ctx.selectEngine(engine.id),
    })),
    { id: 'view:mixer', label: 'Mixer', kind: 'View', run: ctx.showMixer },
    { id: 'view:scope', label: 'Scope', kind: 'View', run: ctx.showScope },
    { id: 'view:bench', label: 'Bench', kind: 'View', run: ctx.showBench },
    { id: 'view:engine', label: 'Engine panel', kind: 'View', run: ctx.showEngine },
    {
      id: 'preset:init',
      label: 'Init',
      kind: `${ctx.engine.label} preset`,
      run: () => ctx.loadPreset(null),
    },
    ...[...ctx.engine.presets.map((preset) => preset.name), ...ctx.userPresets].map((name) => ({
      id: `preset:${name}`,
      label: name,
      kind: `${ctx.engine.label} preset`,
      run: () => ctx.loadPreset(name),
    })),
    { id: 'edit:undo', label: 'Undo', kind: 'Edit', run: ctx.undo },
    { id: 'edit:redo', label: 'Redo', kind: 'Edit', run: ctx.redo },
    {
      id: 'rail:narrow',
      label: ctx.railNarrow ? 'Show the engine names on the rail' : 'Fold the rail to icons',
      kind: 'Layout',
      run: () => ctx.setRailNarrow(!ctx.railNarrow),
    },
    {
      id: 'view:perform',
      label: 'Performance mode: scope, macros and keys',
      kind: 'View',
      run: () => {
        ctx.showScope()
        ctx.setRailNarrow(true)
      },
    },
    { id: 'help:keys', label: 'Key map', kind: 'Help', run: ctx.showKeyMap },
    { id: 'help:tour', label: 'Tour of the window', kind: 'Help', run: ctx.showTour },
  ]
  // Panic needs SC: offered only while it runs.
  if (ctx.booted) {
    commands.push({
      id: 'sound:panic',
      label: 'Panic: stop all sound',
      kind: 'Sound',
      run: ctx.panic,
    })
  }
  return commands
}

/**
 * The commands every word of `query` is found in (the label or the kind, any
 * case), best first: a label that starts with the query, then one with a word
 * that does, then the rest, each in the list's own order.
 */
export function filterCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...commands]
  const whole = words.join(' ')
  const rank = (command: PaletteCommand): number | null => {
    const label = command.label.toLowerCase()
    const text = `${label} ${command.kind.toLowerCase()}`
    if (!words.every((word) => text.includes(word))) return null
    if (label.startsWith(whole)) return 0
    if (label.split(/\s+/).some((word) => word.startsWith(words[0] as string))) return 1
    return 2
  }
  return commands
    .map((command, index) => ({ command, index, rank: rank(command) }))
    .filter(
      (entry): entry is { command: PaletteCommand; index: number; rank: number } =>
        entry.rank !== null,
    )
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.command)
}
