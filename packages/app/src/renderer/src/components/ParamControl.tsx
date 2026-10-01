/**
 * One parameter as the panel draws it: a knob for continuous and int params, a
 * switch for a toggle, a segmented control for a choice — each over its label
 * and formatted value. Static in the look prototype.
 */
import type { ParamDef } from '@usyn/sc-core/engines'
import type { CSSProperties } from 'react'
import { formatParamValue, toNorm, zeroNorm } from '../lib/param-display.js'
import { KnobFace, type KnobFaceProps } from './KnobFace.js'

export interface ParamControlProps {
  readonly param: ParamDef
  readonly value: number
  readonly mod?: KnobFaceProps['mod']
}

/** How many knob cells a param's control takes in its group. */
export function cellsFor(param: ParamDef): number {
  return param.kind === 'choice' ? Math.max(2, (param.choices?.length ?? 2) * 0.75) : 1
}

export function ParamControl({ param, value, mod }: ParamControlProps) {
  const text = formatParamValue(param, value)
  return (
    <div
      className="param"
      data-kind={param.kind}
      data-param={param.id}
      style={{ '--cells': cellsFor(param) } as CSSProperties}
      title={param.scope === 'noteOn' ? `${param.label} applies from the next note` : undefined}
    >
      <div className="param-control">
        <ControlVisual param={param} value={value} mod={mod} />
      </div>
      <span className="param-label">{param.label}</span>
      {param.kind !== 'choice' && <span className="param-value">{text}</span>}
    </div>
  )
}

function ControlVisual({ param, value, mod }: ParamControlProps) {
  if (param.kind === 'toggle') {
    return <span className="switch" data-on={value >= 0.5} aria-hidden="true" />
  }
  if (param.kind === 'choice') {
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
  return <KnobFace norm={toNorm(param, value)} origin={zeroNorm(param)} mod={mod} />
}
