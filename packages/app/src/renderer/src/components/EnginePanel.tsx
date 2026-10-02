/**
 * The active engine's panel: header with the preset bar, the loaded sample for
 * engines that play one, the parameter groups in two fixed rows — the sound
 * over its shape (see lib/panel-layout.ts) — and the mod-wheel macro row. Its
 * sizes come from the height the panel has (controls.css, .engine-panel).
 */
import { defaultParams, type EngineDef, type ParamDef, presetParams } from '@usyn/sc-core/engines'
import { type CSSProperties, memo, useState } from 'react'
import { FIXTURE_MOD_WHEEL, FIXTURE_SAMPLE } from '../dev/fixture-state.js'
import { panelLayout } from '../lib/panel-layout.js'
import { useRenderCount } from '../use-render-count.js'
import { EnvelopeView } from './EnvelopeView.js'
import { ENGINE_DESCRIPTIONS, macroReach } from './engine-copy.js'
import { MacroRow } from './MacroRow.js'
import { ParamControl } from './ParamControl.js'
import { PresetBar } from './PresetBar.js'
import { SampleArea } from './SampleArea.js'

/** A module's horizontal chrome (padding + border) and the widest gap — for the width cap. */
const MODULE_CHROME_PX = 34
const MAX_GAP_PX = 24

/** Memoized: the app re-rendering (a volume change, a settings read) leaves the panel be. */
export const EnginePanel = memo(function EnginePanel({ engine }: { engine: EngineDef }) {
  useRenderCount('panel')
  const [presetName, setPresetName] = useState<string | null>(null)
  // Knob turns, on top of the preset. Local to the panel and never sent to the
  // engine: the UI store (#26) and the live panel (#27) take this over.
  const [edits, setEdits] = useState<Readonly<Record<string, number>>>({})
  const preset = engine.presets.find((p) => p.name === presetName)
  const values = { ...(preset ? presetParams(engine, preset) : defaultParams(engine)), ...edits }
  const paramValue = (param: ParamDef) => values[param.id] ?? param.default
  const selectPreset = (name: string | null) => {
    setPresetName(name)
    setEdits({})
  }
  const editParam = (id: string, value: number) => setEdits((prev) => ({ ...prev, [id]: value }))
  const layout = panelLayout(engine)

  const macroTarget = engine.macro.target
  const modFor = (param: ParamDef) =>
    param.id === macroTarget
      ? { reach: macroReach(engine, paramValue(param)), amount: FIXTURE_MOD_WHEEL }
      : undefined

  const rowFixed = layout.rowModules * MODULE_CHROME_PX + (layout.rowModules - 1) * MAX_GAP_PX
  return (
    <section
      className="engine-panel"
      aria-labelledby="engine-title"
      data-sample={layout.hasSample}
      style={
        {
          '--row-cells': layout.rowCells,
          '--row-fixed': `${rowFixed}px`,
          '--sound-cells': layout.soundCells,
          '--sound-modules': layout.soundModules,
        } as CSSProperties
      }
    >
      <header className="engine-head">
        <div className="engine-heading">
          <h2 id="engine-title">{engine.label}</h2>
          <p>{ENGINE_DESCRIPTIONS[engine.id]}</p>
        </div>
        <PresetBar engine={engine} selected={presetName} onSelect={selectPreset} />
      </header>

      {layout.hasSample && (
        <SampleArea
          sample={FIXTURE_SAMPLE}
          marker={engine.id === 'granular' ? 'Position' : 'Start'}
          markerAt={values[engine.id === 'granular' ? 'position' : 'start'] ?? 0}
        />
      )}

      {layout.rows.map((row) => (
        <div className="group-row" key={row.groups.map((group) => group.id).join()}>
          {row.groups.map((group) => (
            <section
              key={group.id}
              className="module group"
              data-group={group.id}
              style={
                {
                  '--group-cells': group.cells,
                  '--envelope-cells': group.envelopeCells,
                } as CSSProperties
              }
              aria-label={group.label}
            >
              <h3 className="module-title">{group.label}</h3>
              <div className="group-body">
                {group.envelopeCells > 0 && (
                  <EnvelopeView
                    env={{
                      attack: values.attack ?? 0,
                      decay: values.decay ?? 0,
                      sustain: values.sustain ?? 0,
                      release: values.release ?? 0,
                    }}
                  />
                )}
                {group.params.map((param) => (
                  <ParamControl
                    key={param.id}
                    param={param}
                    value={paramValue(param)}
                    onChange={(value) => editParam(param.id, value)}
                    mod={modFor(param)}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      ))}

      <MacroRow engine={engine} amount={FIXTURE_MOD_WHEEL} />
    </section>
  )
})
