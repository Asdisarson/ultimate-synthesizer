/**
 * The MIDI clock out picker as pure data (#134): Off, then the Web MIDI outputs
 * connected now, and the saved one when it is not among them (so the choice
 * stays visible, and the clock starts again when the device returns).
 */
import type { MidiDevice } from '../input/web-midi.js'

/** The picker's value for Off (the setting's null); an output id is never empty. */
export const CLOCK_OUT_OFF = ''

export interface ClockOutOption {
  readonly value: string
  readonly label: string
}

export function clockOutOptions(
  outputs: readonly MidiDevice[],
  saved: string | null,
): ClockOutOption[] {
  const options: ClockOutOption[] = [{ value: CLOCK_OUT_OFF, label: 'Off' }]
  for (const output of outputs) options.push({ value: output.id, label: output.name })
  if (saved !== null && !outputs.some((output) => output.id === saved)) {
    options.push({ value: saved, label: 'Saved output (not connected)' })
  }
  return options
}

/** The select's value for the setting. */
export function clockOutValue(saved: string | null): string {
  return saved ?? CLOCK_OUT_OFF
}

/** The setting for a picked value. */
export function pickedClockOut(value: string): string | null {
  return value === CLOCK_OUT_OFF ? null : value
}
