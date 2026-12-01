/**
 * A knob's right-click menu. What the knob itself can do (#213): type a value,
 * go back to its default or to the loaded preset's value, copy the value. What
 * moves it: a modulation source picked here (#215) — one per knob, so a pick
 * replaces the one it had — and MIDI learn (#93). Takes no focus of its own
 * (musical typing keeps the keyboard; the items are buttons, which take no
 * letters), closes on Escape (the topmost layer only), on a press outside it,
 * or once an item is picked.
 */
import type { ModSource } from '@usyn/sc-core/engines'
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ccLabel, type KnobLearn } from '../lib/midi-learn-view.js'
import { MOD_SOURCES, sameSource, sourceLabel, sourceShort } from '../lib/mixer-view.js'
import { isSurface } from '../lib/surface-mode.js'
import { useDismissLayer } from './use-dismiss-layer.js'

export interface KnobMenuActions {
  readonly learn: () => void
  readonly unlearn: () => void
  /** Stop waiting for a controller. */
  readonly cancel: () => void
}

/** The knob's own items; each is left out where it has nothing to do. */
export interface KnobValueActions {
  readonly typeValue?: () => void
  /** Null: the knob is at its default already. */
  readonly reset?: (() => void) | null
  /** Null: no loaded preset to go back to, or the knob is at its value. */
  readonly toPreset?: (() => void) | null
  readonly copy?: () => void
}

/** The knob as a modulation target: the source on it now, and how to change it. */
export interface KnobModulation {
  readonly source: ModSource | null
  readonly assign: (source: ModSource) => void
  readonly remove: () => void
}

export interface KnobMenuProps {
  readonly learn: KnobLearn
  readonly actions: KnobMenuActions
  readonly value?: KnobValueActions
  readonly modulation?: KnobModulation
  readonly onClose: () => void
}

/** The Mac's: the control surface (#110) has no menu on a knob, so it never opens one. */
export function KnobMenu(props: KnobMenuProps) {
  return isSurface() ? null : <Menu {...props} />
}

function Menu({ learn, actions, value, modulation, onClose }: KnobMenuProps) {
  const menu = useRef<HTMLDivElement>(null)
  useDismissLayer(true, onClose)

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [onClose])

  // Opens under the knob, or over it where the panel area has no room below (the macro bank's knobs).
  const [up, setUp] = useState(false)
  useLayoutEffect(() => {
    const box = menu.current?.getBoundingClientRect()
    // The panel area ends where the performance and keyboard strips begin: they would cover it.
    const floor =
      menu.current?.closest('.panel-area')?.getBoundingClientRect().bottom ?? window.innerHeight
    if (box && box.bottom > floor - 4) setUp(true)
  }, [])

  const pick = (action: () => void) => () => {
    onClose()
    action()
  }
  const item = (label: ReactNode, action: () => void, extra?: Record<string, unknown>) => (
    <button
      type="button"
      role="menuitem"
      className="knob-menu-item"
      onClick={pick(action)}
      {...extra}
    >
      {label}
    </button>
  )

  return (
    <div ref={menu} className="knob-menu" role="menu" aria-label="Knob" data-up={up || undefined}>
      {value?.typeValue && item('Type a value…', value.typeValue, { 'data-action': 'type' })}
      {value?.reset && item('Reset to default', value.reset, { 'data-action': 'reset' })}
      {value?.toPreset &&
        item('Back to the preset’s value', value.toPreset, { 'data-action': 'preset' })}
      {value?.copy && item('Copy value', value.copy, { 'data-action': 'copy' })}
      {modulation && (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset can't sit in a menu's column
        <div className="knob-menu-sources" role="group" aria-label="Modulate with">
          <span className="knob-menu-heading">Modulate with</span>
          <div className="knob-menu-chips">
            {MOD_SOURCES.map((source) => {
              const on = modulation.source !== null && sameSource(modulation.source, source)
              return (
                <button
                  key={sourceShort(source)}
                  type="button"
                  role="menuitemradio"
                  aria-checked={on}
                  className="knob-menu-chip"
                  data-on={on}
                  data-source={sourceShort(source)}
                  title={sourceLabel(source)}
                  onClick={pick(() => (on ? modulation.remove() : modulation.assign(source)))}
                >
                  {sourceShort(source)}
                </button>
              )
            })}
          </div>
        </div>
      )}
      {learn.learning
        ? item('Waiting for a controller… Cancel', actions.cancel, { 'data-action': 'cancel' })
        : item(learn.mapped ? 'Learn another' : 'Learn MIDI', actions.learn, {
            'data-action': 'learn',
          })}
      {learn.mapped &&
        item(`Unlearn ${ccLabel(learn.mapped)}`, actions.unlearn, { 'data-action': 'unlearn' })}
    </div>
  )
}
