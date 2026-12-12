/**
 * One insert slot's editor (#96): the effect in it (a pick puts a new one in
 * at its defaults; Empty clears it), On / Bypassed, Delta (#174: hear only
 * what it adds or takes away; main's, one insert at a time, never stored, so
 * the button shows main's state and is the Mac's alone; closing the editor
 * ends it), its params as knobs (each learnable, each wearing its
 * assignment's ring; a pick, like the waveshaper's curve, is a select; the
 * dry/wet Mix last), Earlier / Later to move it through the chain without a
 * rebuild, and Clear. Inline under a mixer row, or floating over the engine
 * panel's effects row (then Escape and a press outside close it). Takes no
 * focus of its own.
 */
import {
  INSERT_SLOTS,
  INSERT_TYPES,
  type Insert,
  type InsertOwner,
  type InsertType,
} from '@usyn/sc-core/engines'
import { type CSSProperties, useEffect, useRef } from 'react'
import { insertTarget } from '../../lib/midi-learn-view.js'
import { INSERT_LABELS, insertParams } from '../../lib/mixer-params.js'
import { assignmentOn } from '../../lib/mixer-view.js'
import { isSurface } from '../../lib/surface-mode.js'
import { mirror, mixActions, useInstrument } from '../../state/app-stores.js'
import { selectApp, selectModulation } from '../../state/instrument.js'
import { CloseIcon } from '../icons.js'
import { useDismissLayer } from '../use-dismiss-layer.js'
import { MixerKnob } from './MixerKnob.js'
import { MixerSelect } from './MixerSelect.js'

const TYPE_OPTIONS = INSERT_TYPES.map((type) => ({ id: type, label: INSERT_LABELS[type] }))
const EMPTY = '' as const
type Pick = InsertType | typeof EMPTY

export interface InsertEditorProps {
  /** The chain's owner: an engine, or a return or the master (#190). */
  readonly engine: InsertOwner
  readonly slot: number
  readonly insert: Insert | null
  readonly onClose: () => void
  /** The insert was moved to another slot: the editor's host follows it there. */
  readonly onMoved?: (to: number) => void
  /** Over the engine panel's row, not in a mixer row: dismissed by Escape or a press outside. */
  readonly floating?: boolean
  readonly style?: CSSProperties
}

export function InsertEditor({
  engine,
  slot,
  insert,
  onClose,
  onMoved,
  floating = false,
  style,
}: InsertEditorProps) {
  const box = useRef<HTMLDivElement>(null)
  const mod = useInstrument(selectModulation)
  const booted = useInstrument((state) => selectApp(state).booted)
  const listening = useInstrument((state) => {
    const delta = selectApp(state).mix.delta
    return delta?.engine === engine && delta.slot === slot
  })
  // Delta is momentary and only this button shows it: closing the editor (or
  // leaving this slot) ends it, or it would play on unseen. Main's state is
  // read at cleanup, for the slot this effect was for.
  useEffect(
    () => () => {
      const delta = selectApp(mirror.instrument.getState()).mix.delta
      if (delta?.engine === engine && delta.slot === slot && !isSurface()) {
        mixActions.mix({ delta: null })
      }
    },
    [engine, slot],
  )
  useDismissLayer(true, onClose)
  useEffect(() => {
    if (!floating) return
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null
      // A chip's own click toggles the editor: closing it here would let that click reopen it.
      if (target?.closest?.('.slot-chip')) return
      if (!box.current?.contains(target as Node)) onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [floating, onClose])

  const clear = () => mixActions.mix({ inserts: { [engine]: [{ slot, clear: true }] } })
  const pick = (type: Pick) => {
    if (type === EMPTY) {
      if (insert) clear()
    } else if (type !== insert?.type) {
      mixActions.mix({ inserts: { [engine]: [{ slot, type }] } })
    }
  }
  const move = (to: number) => {
    mixActions.mix({ moves: { [engine]: [{ from: slot, to }] } })
    onMoved?.(to)
  }
  const title = insert ? INSERT_LABELS[insert.type] : `Slot ${slot + 1}`

  return (
    <div
      ref={box}
      className="insert-editor"
      data-floating={floating || undefined}
      data-engine={engine}
      data-slot={slot}
      style={style}
      // The popover's own presses never reach the chip (which would toggle it shut).
      onPointerDown={floating ? (event) => event.stopPropagation() : undefined}
    >
      <div className="insert-head">
        <h3 className="insert-title">{title}</h3>
        <MixerSelect<Pick>
          label={`Effect in slot ${slot + 1}`}
          value={insert?.type ?? EMPTY}
          options={TYPE_OPTIONS}
          onChange={pick}
        >
          <option value={EMPTY}>Empty</option>
        </MixerSelect>
        {insert && (
          <button
            type="button"
            className="button mixer-button"
            data-tone="on"
            aria-pressed={!insert.bypass}
            onClick={() =>
              mixActions.mix({ inserts: { [engine]: [{ slot, bypass: !insert.bypass }] } })
            }
          >
            {insert.bypass ? 'Bypassed' : 'On'}
          </button>
        )}
        {insert && !isSurface() && (
          <button
            type="button"
            className="button mixer-button"
            data-tone="delta"
            aria-pressed={listening}
            disabled={!booted}
            title="Hear only what this effect adds or takes away"
            onClick={() => mixActions.mix({ delta: listening ? null : { engine, slot } })}
          >
            Delta
          </button>
        )}
        <span className="insert-head-space" />
        {insert && (
          <>
            <button
              type="button"
              className="button mixer-button"
              disabled={slot === 0}
              onClick={() => move(slot - 1)}
            >
              ◀ Earlier
            </button>
            <button
              type="button"
              className="button mixer-button"
              disabled={slot === INSERT_SLOTS - 1}
              onClick={() => move(slot + 1)}
            >
              Later ▶
            </button>
            <button type="button" className="button mixer-button" onClick={clear}>
              Clear
            </button>
          </>
        )}
        <button
          type="button"
          className="button button-icon mixer-button"
          aria-label="Close"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>
      {insert ? (
        <div className="insert-knobs">
          {insertParams(insert.type).map((param) => {
            const id = param.def.id
            const target = { kind: 'insert', engine, slot, param: id } as const
            const choices = param.def.choices
            if (choices) {
              // A pick, not a knob: no MIDI learn and no assignment (the rack refuses both).
              const value = insert.params[id] ?? param.def.default
              return (
                <div key={id} className="insert-pick" data-param={id}>
                  <MixerSelect<string>
                    label={param.def.label}
                    value={String(value)}
                    options={choices.map((label, index) => ({ id: String(index), label }))}
                    onChange={(next) =>
                      mixActions.mix({
                        inserts: { [engine]: [{ slot, params: { [id]: Number(next) } }] },
                      })
                    }
                  />
                  <span className="insert-pick-label">{param.def.label}</span>
                </div>
              )
            }
            return (
              <MixerKnob
                key={id}
                param={param}
                value={insert.params[id] ?? param.def.default * param.scale}
                edit={target}
                learnTarget={insertTarget(engine, slot, id)}
                assignment={assignmentOn(mod, target)}
              />
            )
          })}
        </div>
      ) : (
        <p className="insert-empty">Pick an effect for this slot.</p>
      )}
    </div>
  )
}
