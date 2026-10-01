/**
 * The active engine's panel: header with the preset bar, the loaded sample for
 * engines that play one, the parameter groups in catalog order (the envelope
 * group with its drawing), and the mod-wheel macro row.
 */
import {
  defaultParams,
  type EngineDef,
  PARAM_GROUPS,
  type ParamDef,
  presetParams,
} from '@usyn/sc-core/engines'
import { type CSSProperties, useState } from 'react'
import { FIXTURE_MOD_WHEEL, FIXTURE_SAMPLE } from '../dev/fixture-state.js'
import { EnvelopeView } from './EnvelopeView.js'
import { ENGINE_DESCRIPTIONS, macroReach } from './engine-copy.js'
import { MacroRow } from './MacroRow.js'
import { cellsFor, ParamControl } from './ParamControl.js'
import { PresetBar } from './PresetBar.js'
import { SampleArea } from './SampleArea.js'

/** The envelope drawing takes the width of this many knob cells. */
const ENVELOPE_CELLS = 3

export function EnginePanel({ engine }: { engine: EngineDef }) {
  const [presetName, setPresetName] = useState<string | null>(null)
  const preset = engine.presets.find((p) => p.name === presetName)
  const values = preset ? presetParams(engine, preset) : defaultParams(engine)
  const paramValue = (param: ParamDef) => values[param.id] ?? param.default

  const groups = PARAM_GROUPS.map((group) => ({
    ...group,
    params: engine.params.filter((p) => p.group === group.id),
  })).filter((group) => group.params.length > 0)

  const macroTarget = engine.macro.target
  const modFor = (param: ParamDef) =>
    param.id === macroTarget
      ? { reach: macroReach(engine, paramValue(param)), amount: FIXTURE_MOD_WHEEL }
      : undefined

  return (
    <section className="engine-panel" aria-labelledby="engine-title">
      <header className="engine-head">
        <div className="engine-heading">
          <h2 id="engine-title">{engine.label}</h2>
          <p>{ENGINE_DESCRIPTIONS[engine.id]}</p>
        </div>
        <PresetBar engine={engine} selected={presetName} onSelect={setPresetName} />
      </header>

      {engine.needs.includes('sample') && (
        <SampleArea
          sample={FIXTURE_SAMPLE}
          marker={engine.id === 'granular' ? 'Position' : 'Start'}
          markerAt={values[engine.id === 'granular' ? 'position' : 'start'] ?? 0}
        />
      )}

      <div className="groups">
        {groups.map((group) => {
          const isEnv = group.id === 'env'
          const cells =
            group.params.reduce((sum, p) => sum + cellsFor(p), 0) + (isEnv ? ENVELOPE_CELLS : 0)
          return (
            <section
              key={group.id}
              className="module group"
              data-group={group.id}
              style={{ '--group-cells': cells } as CSSProperties}
              aria-label={group.label}
            >
              <h3 className="module-title">{group.label}</h3>
              <div className="group-body">
                {isEnv && (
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
                    mod={modFor(param)}
                  />
                ))}
              </div>
            </section>
          )
        })}
      </div>

      <MacroRow engine={engine} amount={FIXTURE_MOD_WHEEL} />
    </section>
  )
}
