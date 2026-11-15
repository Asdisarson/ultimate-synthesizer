/**
 * A knob's right-click menu (#93): Learn MIDI, and Unlearn while a controller
 * moves it. Takes no focus of its own (musical typing keeps the keyboard; the
 * items are buttons, which take no letters), closes on Escape (the topmost
 * layer only), on a press outside it, or once an item is picked.
 */
import { type ReactNode, useEffect, useRef } from 'react'
import { ccLabel, type KnobLearn } from '../lib/midi-learn-view.js'
import { isSurface } from '../lib/surface-mode.js'
import { useDismissLayer } from './use-dismiss-layer.js'

export interface KnobMenuActions {
  readonly learn: () => void
  readonly unlearn: () => void
  /** Stop waiting for a controller. */
  readonly cancel: () => void
}

export interface KnobMenuProps {
  readonly learn: KnobLearn
  readonly actions: KnobMenuActions
  readonly onClose: () => void
}

/** The Mac's: the control surface (#110) has no MIDI learn, so it never opens one. */
export function KnobMenu(props: KnobMenuProps) {
  return isSurface() ? null : <LearnMenu {...props} />
}

function LearnMenu({ learn, actions, onClose }: KnobMenuProps) {
  const menu = useRef<HTMLDivElement>(null)
  useDismissLayer(true, onClose)

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [onClose])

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
    <div ref={menu} className="knob-menu" role="menu" aria-label="MIDI">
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
