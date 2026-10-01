/**
 * Preset bar placeholder: the factory presets from the catalog, an empty user
 * group, and Save / Save as. Picking a preset only redraws the panel here — the
 * preset store and saving arrive with the preset-bar ticket (#30).
 */
import type { EngineDef } from '@usyn/sc-core/engines'
import { ChevronIcon } from './icons.js'

const INIT = '__init__'

export function PresetBar({
  engine,
  selected,
  onSelect,
}: {
  engine: EngineDef
  selected: string | null
  onSelect: (name: string | null) => void
}) {
  return (
    <div className="preset-bar">
      <label className="preset-select">
        <span className="visually-hidden">Preset</span>
        <select
          value={selected ?? INIT}
          onChange={(event) => onSelect(event.target.value === INIT ? null : event.target.value)}
        >
          <option value={INIT}>Init</option>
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
      <button type="button" className="button">
        Save
      </button>
      <button type="button" className="button">
        Save as…
      </button>
    </div>
  )
}
