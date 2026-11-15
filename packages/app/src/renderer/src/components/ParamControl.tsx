/**
 * One parameter as the panel draws it: a knob for continuous and int params, a
 * switch for a toggle, a segmented control for a choice — each over its label
 * and formatted value. Every control reports through `onChange`: a knob drag
 * as `held` until `onRelease`, everything else (a click, a key, the wheel) as
 * a one-off. A knob also shows its MIDI learn state (#93): a badge with the
 * controller that moves it, a pulse while it waits for one, and a right-click
 * menu to learn or unlearn — on the Mac only: the control surface (#110) has no
 * learn UI at all.
 */
import type { ParamDef } from '@usyn/sc-core/engines'
import { type CSSProperties, type MouseEvent, useCallback, useId, useState } from 'react'
import { ccLabel, type KnobLearn, UNLEARNED } from '../lib/midi-learn-view.js'
import { cellsFor } from '../lib/panel-layout.js'
import { formatParamValue } from '../lib/param-display.js'
import { isSurface } from '../lib/surface-mode.js'
import { Knob } from './Knob.js'
import type { KnobFaceProps } from './KnobFace.js'
import { KnobMenu, type KnobMenuActions } from './KnobMenu.js'
import { Switch } from './Switch.js'

export interface ParamControlProps {
  readonly param: ParamDef
  readonly value: number
  /** `held`: a knob drag moved it, and holds it until `onRelease`. */
  readonly onChange: (value: number, held: boolean) => void
  readonly onRelease: () => void
  readonly mod?: KnobFaceProps['mod']
  /** The knob's MIDI learn state and what its menu does (#93); a switch or a choice has none. */
  readonly learn?: KnobLearn
  readonly learnActions?: KnobMenuActions
}

export function ParamControl({
  param,
  value,
  onChange,
  onRelease,
  mod,
  learn: macLearn = UNLEARNED,
  learnActions: macActions,
}: ParamControlProps) {
  const surface = isSurface()
  const learn = surface ? UNLEARNED : macLearn
  const learnActions = surface ? undefined : macActions
  const labelId = useId()
  const text = formatParamValue(param, value)
  const isKnob = param.kind === 'continuous' || param.kind === 'int'
  const [menu, setMenu] = useState(false)
  const closeMenu = useCallback(() => setMenu(false), [])
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    setMenu(true)
  }
  const hint = param.scope === 'noteOn' ? `${param.label} applies from the next note` : null
  const midi = learn.mapped ? ccLabel(learn.mapped) : null
  return (
    <div
      className="param"
      data-kind={param.kind}
      data-param={param.id}
      data-midi={midi ?? undefined}
      data-learning={learn.learning || undefined}
      style={{ '--cells': cellsFor(param) } as CSSProperties}
      title={[hint, midi && `${midi} moves it`].filter(Boolean).join('. ') || undefined}
    >
      <div className="param-control">
        {isKnob ? (
          <Knob
            param={param}
            value={value}
            valueText={text}
            labelledBy={labelId}
            onChange={onChange}
            onRelease={onRelease}
            mod={mod}
            onContextMenu={learnActions && onContextMenu}
          />
        ) : param.kind === 'toggle' ? (
          <Switch
            checked={value >= 0.5}
            label={param.label}
            onChange={(on) => onChange(on ? param.max : param.min, false)}
          />
        ) : (
          <Segmented param={param} value={value} labelledBy={labelId} onChange={onChange} />
        )}
        {learn.mapped && (
          <span className="knob-midi" aria-hidden="true">
            {learn.mapped.controller}
          </span>
        )}
        {menu && learnActions && (
          <KnobMenu learn={learn} actions={learnActions} onClose={closeMenu} />
        )}
      </div>
      <span className="param-label" id={labelId}>
        {param.label}
      </span>
      {/* A knob reads its value out itself (aria-valuetext), a switch its state. */}
      {param.kind !== 'choice' && (
        <span className="param-value" aria-hidden={isKnob || param.kind === 'toggle' || undefined}>
          {text}
        </span>
      )}
    </div>
  )
}

/** A choice param's options as a row of pressable segments; the chosen one is pressed. */
function Segmented({
  param,
  value,
  labelledBy,
  onChange,
}: Pick<ParamControlProps, 'param' | 'value' | 'onChange'> & { labelledBy: string }) {
  const selected = Math.round(value)
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look; the group is named by the param label
    <div className="segmented" role="group" aria-labelledby={labelledBy}>
      {(param.choices ?? []).map((choice, index) => (
        <button
          key={choice}
          type="button"
          className="segment"
          data-selected={index === selected}
          aria-pressed={index === selected}
          onClick={() => {
            if (index !== selected) onChange(index, false)
          }}
        >
          {choice}
        </button>
      ))}
    </div>
  )
}
