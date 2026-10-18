/**
 * Preset bar: Init, the factory presets from the catalog, an empty user group,
 * and Save / Save as. Picking a preset loads it in main's preset store (the
 * panel sends it, lib/preset-choice.ts), and the select shows what main
 * reports; user presets and saving arrive with the preset-bar ticket (#30). Save writes
 * back to a user preset, so it is off on Init and the factory ones (nothing of
 * the user's to overwrite); Save as… always makes a new one.
 */
import type { EngineDef } from '@usyn/sc-core/engines'
import { INIT_OPTION, takePick } from '../lib/preset-choice.js'
import { ChevronIcon } from './icons.js'

export function PresetBar({
  engine,
  selected,
  onSelect,
}: {
  engine: EngineDef
  selected: string | null
  onSelect: (name: string | null) => void
}) {
  // No user presets exist until the preset store lands (#30).
  const isUserPreset = selected !== null && !engine.presets.some((p) => p.name === selected)
  return (
    <div className="preset-bar">
      <label className="preset-select">
        <span className="visually-hidden">Preset</span>
        <select
          value={selected ?? INIT_OPTION}
          // Lets go of focus too: the keys typed next play, not pick (see takePick).
          onChange={(event) => onSelect(takePick(event.currentTarget))}
        >
          <option value={INIT_OPTION}>Init</option>
          <optgroup label="Factory">
            {engine.presets.map((preset) => (
              <option key={preset.name} value={preset.name}>
                {preset.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="User">
            <option disabled value="__none__">
              No saved presets yet
            </option>
          </optgroup>
        </select>
        <ChevronIcon />
      </label>
      <button
        type="button"
        className="button"
        disabled={!isUserPreset}
        title={isUserPreset ? undefined : 'Factory presets can’t be overwritten — use Save as…'}
      >
        Save
      </button>
      <button type="button" className="button">
        Save as…
      </button>
    </div>
  )
}
