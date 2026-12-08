/**
 * The keyboard strip's MIDI indicator (#29): which input plays — all inputs,
 * or one, saved in settings — and an activity LED that blinks on every
 * message from a played input. The LED is driven straight in the DOM, so a
 * controller's message stream re-renders nothing; the indicator itself
 * re-renders only when the status, the inputs or the choice change.
 *
 * Beside it, the velocity curve its notes play through (#168): main's, in the
 * rack's state, the hardware setup's like the MIDI learn mappings.
 */
import {
  VELOCITY_CURVES,
  type VelocityCurve,
  type VelocityCurvePatch,
  type VelocityCurveSetting,
} from '@usyn/sc-core/engines'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { K2_PAGES } from '../input/k2-layout.js'
import { fixedVelocityFrom, VELOCITY_CURVE_LABELS } from '../lib/velocity-curve-view.js'
import {
  inputActions,
  k2Store,
  midiActivity,
  midiStore,
  useInput,
  useInstrument,
  velocityCurveActions,
} from '../state/app-stores.js'
import { selectMidiInput } from '../state/input.js'
import { useStore } from '../state/store.js'
import { useRenderCount } from '../use-render-count.js'
import { ChevronIcon } from './icons.js'

/** The select's value for "all inputs" (an input id is never empty). */
const ALL_INPUTS = ''
/** How long the LED stays lit after the last message. */
export const MIDI_LED_MS = 120

const itself = <T,>(value: T): T => value

export function MidiIndicator() {
  useRenderCount('midi-indicator')
  const { status, reason, devices } = useStore(midiStore, itself)
  const selected = useInput(selectMidiInput)
  const k2 = useStore(k2Store, itself)
  const led = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    let timer: number | undefined
    const unsubscribe = midiActivity.subscribe(() => {
      const dot = led.current
      if (!dot) return
      dot.dataset.active = 'true'
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        delete dot.dataset.active
      }, MIDI_LED_MS)
    })
    return () => {
      unsubscribe()
      window.clearTimeout(timer)
    }
  }, [])

  if (status === 'unavailable') {
    return (
      <span className="midi-status" data-status="unavailable" title={reason ?? undefined}>
        <span className="midi-dot" aria-hidden="true" />
        MIDI unavailable
      </span>
    )
  }

  const missing = typeof selected === 'string' && !devices.some((device) => device.id === selected)
  const live =
    status === 'ready' &&
    (selected === null ? devices.length > 0 : selected !== undefined && !missing)
  const title =
    status === 'pending'
      ? 'Asking for MIDI access…'
      : devices.length === 0
        ? 'No MIDI input connected'
        : `${devices.length} MIDI input${devices.length === 1 ? '' : 's'} connected${
            k2.active ? ` · Xone:K2 page ${k2.page + 1} of ${K2_PAGES}` : ''
          }`

  return (
    // One row: a second row under the input would make the keyboard strip taller and the panel shorter.
    <div className="midi-row">
      <label className="midi-status midi-picker" data-status={status} title={title}>
        <span ref={led} className="midi-dot" data-live={live || undefined} aria-hidden="true" />
        <span className="visually-hidden">MIDI input</span>
        <select
          value={selected ?? ALL_INPUTS}
          disabled={selected === undefined || status === 'pending'}
          // Lets go of focus after a pick, as the preset select does: the keys typed
          // next play notes, not the select's type-ahead.
          onChange={(event) => {
            const value = event.currentTarget.value
            event.currentTarget.blur()
            inputActions.setMidiInput(value === ALL_INPUTS ? null : value)
          }}
        >
          <option value={ALL_INPUTS}>All inputs</option>
          {devices.map((device) => (
            <option key={device.id} value={device.id}>
              {device.name}
            </option>
          ))}
          {missing && <option value={selected}>Saved input (not connected)</option>}
        </select>
        <ChevronIcon />
      </label>
      <MainVelocityCurve />
    </div>
  )
}

/** The pick as main has it: the rack's setting, sent through main. */
function MainVelocityCurve() {
  const setting = useInstrument((state) => state.rack?.velocityCurve)
  return <VelocityCurvePick setting={setting} actions={velocityCurveActions} />
}

export interface VelocityCurveActions {
  readonly set: (patch: VelocityCurvePatch) => Promise<unknown>
}

/** The curve a MIDI input's notes play through, and the fixed curve's velocity (#168). */
export function VelocityCurvePick({
  setting,
  actions,
}: {
  /** Main's setting; undefined until the rack's state arrives. */
  readonly setting: VelocityCurveSetting | undefined
  readonly actions: VelocityCurveActions
}) {
  const field = useRef<HTMLInputElement>(null)
  // The setting that holds now, for a send's answer that comes back after a render.
  const holds = useRef(setting)
  useLayoutEffect(() => {
    holds.current = setting
  })
  /** Show the fixed velocity that holds, unless the user is typing in the field again. */
  const putBack = () => {
    const input = field.current
    const fixed = holds.current?.fixed
    if (input && fixed !== undefined && document.activeElement !== input) {
      input.value = String(fixed)
    }
  }
  return (
    <div className="velocity-curve">
      <label
        className="midi-picker velocity-curve-picker"
        title="How hard MIDI notes play for how hard a key is struck"
      >
        <span className="visually-hidden">Velocity curve</span>
        <select
          value={setting?.curve ?? 'linear'}
          disabled={setting === undefined}
          // Lets go of focus after a pick, as the MIDI input select does.
          onChange={(event) => {
            const curve = event.currentTarget.value as VelocityCurve
            event.currentTarget.blur()
            void actions.set({ curve })
          }}
        >
          {VELOCITY_CURVES.map((curve) => (
            <option key={curve} value={curve}>
              {VELOCITY_CURVE_LABELS[curve]}
            </option>
          ))}
        </select>
        <ChevronIcon />
      </label>
      {setting?.curve === 'fixed' && (
        <label className="velocity-fixed" title="The velocity every MIDI note plays at">
          <span className="visually-hidden">Fixed velocity</span>
          <input
            // A text field to musical typing: digits go in, letters never play while it has focus.
            type="number"
            min={1}
            max={127}
            step={1}
            ref={field}
            // Keyed on the value: main's new state remounts the field with what holds. A send
            // main refuses (or that fails) changes nothing there, so its rejection puts it back.
            key={setting.fixed}
            defaultValue={setting.fixed}
            onBlur={(event) => {
              const fixed = fixedVelocityFrom(event.currentTarget.value)
              if (fixed === null || fixed === setting.fixed) {
                event.currentTarget.value = String(setting.fixed)
                return
              }
              actions.set({ curve: 'fixed', fixed }).catch(putBack)
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== 'Escape') return
              // Ours: the window's Escape listener (the Code drawer, MIDI learn) skips a key already handled.
              event.preventDefault()
              if (event.key === 'Escape') event.currentTarget.value = String(setting.fixed)
              event.currentTarget.blur()
            }}
          />
        </label>
      )}
    </div>
  )
}
