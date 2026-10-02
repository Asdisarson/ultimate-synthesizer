/**
 * One parameter as the panel draws it: a knob for continuous and int params, a
 * switch for a toggle, a segmented control for a choice — each over its label
 * and formatted value. The knob is live (it reports through `onChange`); the
 * switch and the segmented control are still static.
 */
import type { ParamDef } from '@usyn/sc-core/engines'
import { type CSSProperties, useId } from 'react'
import { cellsFor } from '../lib/panel-layout.js'
import { formatParamValue } from '../lib/param-display.js'
import { Knob } from './Knob.js'
import type { KnobFaceProps } from './KnobFace.js'

export interface ParamControlProps {
  readonly param: ParamDef
  readonly value: number
  readonly onChange: (value: number) => void
  readonly mod?: KnobFaceProps['mod']
}

export function ParamControl({ param, value, onChange, mod }: ParamControlProps) {
  const labelId = useId()
  const text = formatParamValue(param, value)
  const isKnob = param.kind === 'continuous' || param.kind === 'int'
  return (
    <div
      className="param"
      data-kind={param.kind}
      data-param={param.id}
      style={{ '--cells': cellsFor(param) } as CSSProperties}
      title={param.scope === 'noteOn' ? `${param.label} applies from the next note` : undefined}
    >
      <div className="param-control">
        {isKnob ? (
          <Knob
            param={param}
            value={value}
            valueText={text}
            labelledBy={labelId}
            onChange={onChange}
            mod={mod}
          />
        ) : (
          <StaticControl param={param} value={value} />
        )}
      </div>
      <span className="param-label" id={labelId}>
        {param.label}
      </span>
      {/* A knob reads its value out itself (aria-valuetext). */}
      {param.kind !== 'choice' && (
        <span className="param-value" aria-hidden={isKnob || undefined}>
          {text}
        </span>
      )}
    </div>
  )
}

function StaticControl({ param, value }: Pick<ParamControlProps, 'param' | 'value'>) {
  if (param.kind === 'toggle') {
    return <span className="switch" data-on={value >= 0.5} aria-hidden="true" />
  }
  const selected = Math.round(value)
  return (
    <span className="segmented" aria-hidden="true">
      {(param.choices ?? []).map((choice, index) => (
        <span key={choice} className="segment" data-selected={index === selected}>
          {choice}
        </span>
      ))}
    </span>
  )
}
