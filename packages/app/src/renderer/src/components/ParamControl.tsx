/**
 * One parameter as the panel draws it: a knob for continuous and int params, a
 * switch for a toggle, a segmented control for a choice — each over its label
 * and formatted value. Every control reports through `onChange`: a knob drag
 * as `held` until `onRelease`, everything else (a click, a key, the wheel) as
 * a one-off. A knob also shows its MIDI learn state (#93): a badge with the
 * controller that moves it, a pulse while it waits for one, and a right-click
 * menu to learn or unlearn — on the Mac only: the control surface (#110) has no
 * learn UI at all. That menu also carries the knob's own items (#213): type a
 * value (a click on the value text does the same), reset, go back to the
 * preset's value, copy, and pick a modulation source (#215). A knob that has
 * moved off the loaded preset's value wears a dot; a click on the dot takes it
 * back.
 *
 * In the sliders view (`face="slider"`) the same control is one row: its
 * label, a flat slider, its value. A choice is a slider there too, stepping
 * through its options and reading the chosen one's name; a toggle stays a
 * switch.
 */
import type { ParamDef } from '@usyn/sc-core/engines'
import { quantize } from '@usyn/sc-core/engines'
import { type CSSProperties, type MouseEvent, useCallback, useId, useState } from 'react'
import { ccLabel, type KnobLearn, UNLEARNED } from '../lib/midi-learn-view.js'
import { cellsFor } from '../lib/panel-layout.js'
import { formatParamValue, parseParamValue } from '../lib/param-display.js'
import { isSurface } from '../lib/surface-mode.js'
import { useK2Touch } from '../state/k2-store.js'
import { type ControlFace, Knob } from './Knob.js'
import type { KnobFaceProps } from './KnobFace.js'
import { KnobMenu, type KnobMenuActions, type KnobModulation } from './KnobMenu.js'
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
  /** One line on what the control does (#223): its tooltip. */
  readonly help?: string
  /** The loaded preset's value for this param, where the window knows it (#213). */
  readonly presetValue?: number
  /** The knob as a modulation target (#215); a switch or a choice is none. */
  readonly modulation?: KnobModulation
  /** Default: the knob. */
  readonly face?: ControlFace
  /** The Xone:K2 slot (1-16) that holds this param in the K2's Engine mode. */
  readonly k2?: number
  /** What the Xone:K2 names this control by (`k2TargetKey`, `editKey`): it lights while that control is turned. */
  readonly k2Key?: string
}

export function ParamControl({
  param,
  value,
  onChange,
  onRelease,
  mod,
  learn: macLearn = UNLEARNED,
  learnActions: macActions,
  presetValue,
  modulation,
  help,
  face = 'knob',
  k2,
  k2Key,
}: ParamControlProps) {
  const surface = isSurface()
  const k2Touch = useK2Touch(k2Key)
  const learn = surface ? UNLEARNED : macLearn
  const learnActions = surface ? undefined : macActions
  const labelId = useId()
  const text = formatParamValue(param, value)
  const isKnob = param.kind === 'continuous' || param.kind === 'int'
  // A choice in the sliders view is drawn and moved as a knob, but stays a pick: no menu, no
  // typed value, no changed dot.
  const asSlider = face === 'slider' && (isKnob || param.kind === 'choice')
  const [menu, setMenu] = useState(false)
  const closeMenu = useCallback(() => setMenu(false), [])
  // A typed value: a text field in place of the value text, until Enter, Escape or a blur.
  const [typing, setTyping] = useState(false)
  const commitTyped = (input: string) => {
    setTyping(false)
    const typed = parseParamValue(param, input, value)
    if (typed !== null && typed !== value) onChange(typed, false)
  }
  const changed = isKnob && presetValue !== undefined && quantize(param, presetValue) !== value
  const atDefault = quantize(param, param.default) === value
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
      data-face={face === 'slider' ? 'slider' : undefined}
      data-midi={midi ?? undefined}
      data-learning={learn.learning || undefined}
      data-changed={changed || undefined}
      data-k2={k2}
      data-k2-touch={k2Touch}
      style={{ '--cells': cellsFor(param) } as CSSProperties}
      title={[help, hint, midi && `${midi} moves it`].filter(Boolean).join('. ') || undefined}
    >
      <div className="param-control">
        {isKnob || asSlider ? (
          <Knob
            face={face}
            param={param}
            value={value}
            valueText={text}
            labelledBy={labelId}
            onChange={onChange}
            onRelease={onRelease}
            mod={mod}
            onContextMenu={isKnob ? learnActions && onContextMenu : undefined}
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
        {changed && !surface && (
          <button
            type="button"
            className="param-changed"
            aria-label={`${param.label}: back to the preset's value, ${formatParamValue(param, presetValue)}`}
            title={`Changed from the preset (${formatParamValue(param, presetValue)}). Click to go back`}
            onClick={() => onChange(quantize(param, presetValue), false)}
          />
        )}
        {menu && learnActions && (
          <KnobMenu
            learn={learn}
            actions={learnActions}
            value={{
              typeValue: () => setTyping(true),
              reset: atDefault ? null : () => onChange(quantize(param, param.default), false),
              toPreset: changed ? () => onChange(quantize(param, presetValue), false) : null,
              copy: () => void navigator.clipboard?.writeText(text).catch(() => {}),
            }}
            modulation={modulation}
            onClose={closeMenu}
          />
        )}
      </div>
      <span className="param-label" id={labelId}>
        {param.label}
      </span>
      {/* A knob reads its value out itself (aria-valuetext), a switch its state. */}
      {typing ? (
        <input
          className="param-input"
          type="text"
          aria-label={`${param.label}, type a value`}
          defaultValue={text}
          // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to type
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onBlur={() => setTyping(false)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitTyped(event.currentTarget.value)
            else if (event.key === 'Escape') setTyping(false)
            else return
            event.preventDefault()
            event.stopPropagation()
          }}
        />
      ) : (
        (asSlider || param.kind !== 'choice') && (
          // A pointer shortcut: the knob's menu has "Type a value…" for the keyboard.
          <span
            className="param-value"
            aria-hidden={isKnob || asSlider || param.kind === 'toggle' || undefined}
            data-typeable={(isKnob && !surface) || undefined}
            onClick={isKnob && !surface ? () => setTyping(true) : undefined}
          >
            {text}
          </span>
        )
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
