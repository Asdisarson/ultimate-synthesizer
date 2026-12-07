import { getEngine } from '@usyn/sc-core/engines'
import { describe, expect, it, vi } from 'vitest'
import { filterCommands, type PaletteContext, paletteCommands } from './palette.js'

function context(over: Partial<PaletteContext> = {}): PaletteContext {
  return {
    engine: getEngine('fm'),
    userPresets: ['My Bell'],
    booted: true,
    railNarrow: false,
    selectEngine: vi.fn(),
    loadPreset: vi.fn(),
    showMixer: vi.fn(),
    showScope: vi.fn(),
    showBench: vi.fn(),
    showEngine: vi.fn(),
    panic: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    setRailNarrow: vi.fn(),
    showKeyMap: vi.fn(),
    showTour: vi.fn(),
    ...over,
  }
}

describe('the command palette (#222)', () => {
  it("offers every engine, the views, the engine's presets and the user's, and the edits", () => {
    const ids = paletteCommands(context()).map((command) => command.id)
    for (const id of [
      'engine:subtractive',
      'engine:fm4',
      'view:mixer',
      'view:scope',
      'preset:init',
      'preset:My Bell',
      'edit:undo',
      'rail:narrow',
      'help:keys',
      'sound:panic',
    ]) {
      expect(ids).toContain(id)
    }
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("offers Panic only while SC runs, and names the rail's command by what it would do", () => {
    const off = paletteCommands(context({ booted: false, railNarrow: true }))
    expect(off.some((command) => command.id === 'sound:panic')).toBe(false)
    expect(off.find((command) => command.id === 'rail:narrow')?.label).toMatch(
      /Show the engine names/,
    )
  })

  it('each command runs its own action with its own argument', () => {
    const ctx = context()
    const commands = paletteCommands(ctx)
    commands.find((command) => command.id === 'engine:drum')?.run()
    expect(ctx.selectEngine).toHaveBeenCalledWith('drum')
    commands.find((command) => command.id === 'preset:My Bell')?.run()
    expect(ctx.loadPreset).toHaveBeenCalledWith('My Bell')
    commands.find((command) => command.id === 'preset:init')?.run()
    expect(ctx.loadPreset).toHaveBeenLastCalledWith(null)
    commands.find((command) => command.id === 'rail:narrow')?.run()
    expect(ctx.setRailNarrow).toHaveBeenCalledWith(true)
  })

  it('narrows by every word typed, in the name or the kind, best match first', () => {
    const commands = paletteCommands(context())
    expect(filterCommands(commands, '')).toHaveLength(commands.length)
    expect(filterCommands(commands, 'dru')[0]?.id).toBe('engine:drum')
    expect(filterCommands(commands, 'scope')[0]?.id).toBe('view:scope')
    // "fm" starts FM and FM 4 before anything that merely mentions it (an FM preset's kind).
    expect(
      filterCommands(commands, 'fm')
        .slice(0, 2)
        .map((command) => command.id),
    ).toEqual(['engine:fm', 'engine:fm4'])
    expect(filterCommands(commands, 'bell preset').map((command) => command.id)).toContain(
      'preset:My Bell',
    )
    expect(filterCommands(commands, 'zzzz')).toEqual([])
  })
})
