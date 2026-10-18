/**
 * The keyboard strip's MIDI indicator (#29): which input plays — all inputs,
 * or one, saved in settings — and an activity LED that blinks on every
 * message from a played input. The LED is driven straight in the DOM, so a
 * controller's message stream re-renders nothing; the indicator itself
 * re-renders only when the status, the inputs or the choice change.
 */
import { useEffect, useRef } from 'react'
import { inputActions, midiActivity, midiStore, useInput } from '../state/app-stores.js'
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
        : `${devices.length} MIDI input${devices.length === 1 ? '' : 's'} connected`

  return (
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
  )
}
